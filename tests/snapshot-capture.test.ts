import request from "supertest";
import { describe, expect, it } from "vitest";
import { deriveCaptureStatus, jpegDimensions } from "../server/src/capture/logic.js";
import { makeTempEnv, sampleHost } from "./helpers.js";

function jpeg(width: number, height: number): Buffer {
  const buf = Buffer.alloc(32);
  buf[0] = 0xff; buf[1] = 0xd8;
  buf[2] = 0xff; buf[3] = 0xc0;
  buf.writeUInt16BE(17, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[30] = 0xff; buf[31] = 0xd9;
  return buf;
}

async function enrolled(app: Awaited<ReturnType<typeof makeTempEnv>>["app"]) {
  const created = await request(app).post("/api/hosts").send(sampleHost);
  const id = created.body.host.id as string;
  const tokenRes = await request(app).post(`/api/hosts/${id}/capture/agent-token`).send({});
  expect(tokenRes.status).toBe(201);
  return { id, token: tokenRes.body.agentToken as string };
}

describe("Periodic Snapshot Capture", () => {
  it("parses JPEG dimensions and derives stale/offline states", () => {
    expect(jpegDimensions(jpeg(1280, 720))).toEqual({ width: 1280, height: 720 });
    expect(jpegDimensions(Buffer.from("not-a-jpeg"))).toBeNull();
    const job = { id: "j", device_id: "d", desired_state: "running" as const, interval_seconds: 5, requested_by: "admin", created_at: "", updated_at: "" };
    const now = Date.parse("2027-01-01T00:01:00Z");
    expect(deriveCaptureStatus({ job, lastHeartbeatAt: "2027-01-01T00:00:55Z", probeOnline: true, now })).toBe("Running");
    expect(deriveCaptureStatus({ job, lastHeartbeatAt: "2027-01-01T00:00:00Z", probeOnline: true, now })).toBe("Stale/Unknown");
    expect(deriveCaptureStatus({ job, lastHeartbeatAt: "2027-01-01T00:00:00Z", probeOnline: false, now })).toBe("Offline");
    expect(deriveCaptureStatus({ job: { ...job, desired_state: "stopped" }, lastHeartbeatAt: null, probeOnline: false, now })).toBe("Stopped");
  });

  it("runs the full start -> upload -> paginate -> stop -> ack flow with device auth", async () => {
    const { app } = await makeTempEnv();
    const { id, token } = await enrolled(app);

    const denied = await request(app).get(`/api/agent/devices/${id}/capture-state`);
    expect(denied.status).toBe(401);
    const wrong = await request(app).get(`/api/agent/devices/${id}/capture-state`).set("Authorization", "Bearer nope");
    expect(wrong.status).toBe(401);

    const tooFast = await request(app).post(`/api/hosts/${id}/capture/start`).send({ interval_seconds: 2 });
    expect(tooFast.status).toBe(400);

    const started = await request(app).post(`/api/hosts/${id}/capture/start`).send({ interval_seconds: 5 });
    expect(started.status).toBe(201);
    expect(started.body.job.desired_state).toBe("running");
    const jobId = started.body.job.id as string;

    const state = await request(app).get(`/api/agent/devices/${id}/capture-state`).set("Authorization", `Bearer ${token}`);
    expect(state.body).toMatchObject({ capture_job_id: jobId, desired_state: "running", interval_seconds: 5 });

    const upload = (seq: number, body: Buffer) =>
      request(app)
        .post(`/api/agent/devices/${id}/snapshots`)
        .set("Authorization", `Bearer ${token}`)
        .set("Content-Type", "image/jpeg")
        .set("x-capture-job-id", jobId)
        .set("x-captured-at", new Date().toISOString())
        .set("x-sequence", String(seq))
        .send(body);

    expect((await upload(1, jpeg(1280, 720))).status).toBe(201);
    expect((await upload(1, jpeg(800, 600))).status).toBe(409); // duplicate sequence
    expect((await upload(2, jpeg(1920, 1080))).status).toBe(400); // over max width
    expect((await upload(2, Buffer.from("png?"))).status).toBe(400); // not JPEG
    expect((await upload(2, jpeg(800, 600))).status).toBe(201);

    const view = await request(app).get(`/api/hosts/${id}/capture`);
    expect(view.body.status).toBe("Running");
    expect(view.body.latest.sequence).toBe(2);

    const page1 = await request(app).get(`/api/hosts/${id}/capture/snapshots?page=1&pageSize=1`);
    expect(page1.body.total).toBe(2);
    expect(page1.body.items).toHaveLength(1);
    const image = await request(app).get(`/api/hosts/${id}/capture/snapshots/${page1.body.items[0].id}/image`);
    expect(image.status).toBe(200);
    expect(image.headers["content-type"]).toContain("image/jpeg");

    const stopped = await request(app).post(`/api/hosts/${id}/capture/stop`).send({});
    expect(stopped.body.job.desired_state).toBe("stopped");
    const stateAfter = await request(app).get(`/api/agent/devices/${id}/capture-state`).set("Authorization", `Bearer ${token}`);
    expect(stateAfter.body.desired_state).toBe("stopped");
    expect((await upload(3, jpeg(800, 600))).status).toBe(409); // uploads rejected after stop

    const ack = await request(app)
      .post(`/api/agent/devices/${id}/capture-state/ack`)
      .set("Authorization", `Bearer ${token}`)
      .send({ capture_job_id: jobId, applied_state: "stopped" });
    expect(ack.status).toBe(200);
    const afterAck = await request(app).get(`/api/hosts/${id}/capture`);
    expect(afterAck.body).toMatchObject({ status: "Stopped", ackedState: "stopped" });

    const audit = await request(app).get(`/api/hosts/${id}/capture/audit`);
    expect(audit.body.audit.map((e: { action: string }) => e.action)).toEqual(
      expect.arrayContaining(["capture.start", "capture.stop", "capture.ack", "capture.token"]),
    );
  });

  it("keeps desired state while offline and applies it on reconnect", async () => {
    const { app } = await makeTempEnv();
    const { id, token } = await enrolled(app);
    await request(app).post(`/api/hosts/${id}/capture/start`).send({ interval_seconds: 10 });
    // No agent contact at all: desired state is still stored server-side.
    const view = await request(app).get(`/api/hosts/${id}/capture`);
    expect(view.body.job.desired_state).toBe("running");
    expect(view.body.status).not.toBe("Running");
    const state = await request(app).get(`/api/agent/devices/${id}/capture-state`).set("Authorization", `Bearer ${token}`);
    expect(state.body).toMatchObject({ desired_state: "running", interval_seconds: 10 });
  });

  it("enforces viewer read-only role and prunes by retention", async () => {
    const { app, ctx } = await makeTempEnv({ dashboardPin: "2468", dashboardViewerPin: "1357" });
    const { id } = await enrolledAsAdmin(app);
    const viewerLogin = await request(app).post("/api/auth/login").send({ pin: "1357" });
    expect(viewerLogin.body.role).toBe("viewer");
    const cookie = String((viewerLogin.headers["set-cookie"] as unknown as string[])?.[0] ?? "");
    const canRead = await request(app).get(`/api/hosts/${id}/capture`).set("Cookie", cookie);
    expect(canRead.status).toBe(200);
    const cannotStart = await request(app).post(`/api/hosts/${id}/capture/start`).set("Cookie", cookie).send({ interval_seconds: 5 });
    expect(cannotStart.status).toBe(403);

    await ctx.capture.start(id, 5, "admin");
    const old = await ctx.capture.addSnapshot(id, { captureJobId: "", capturedAt: "2020-01-01T00:00:00Z", sequence: 1, body: jpeg(640, 480) });
    // Age the record, then prune with a 7-day retention.
    const store = ctx.capture as unknown as { data: { snapshots: { received_at: string }[] } };
    void old;
    store.data.snapshots[0].received_at = "2020-01-01T00:00:00Z";
    expect(await ctx.capture.prune(7, Date.parse("2027-01-01T00:00:00Z"))).toBe(1);
  });
});

async function enrolledAsAdmin(app: Awaited<ReturnType<typeof makeTempEnv>>["app"]) {
  const login = await request(app).post("/api/auth/login").send({ pin: "2468" });
  const cookie = String((login.headers["set-cookie"] as unknown as string[])?.[0] ?? "");
  const created = await request(app).post("/api/hosts").set("Cookie", cookie).send(sampleHost);
  const id = created.body.host.id as string;
  await request(app).post(`/api/hosts/${id}/capture/agent-token`).set("Cookie", cookie).send({});
  return { id, cookie };
}
