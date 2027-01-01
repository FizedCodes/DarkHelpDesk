import http from "node:http";
import type { AddressInfo } from "node:net";
import { ENROLL_BODY_LIMIT, parseEnrollmentBody, type EnrollmentRequest, type EnrollmentResult } from "./enroll.js";

export interface EnrollListener {
  close: () => Promise<void>;
  port: number;
  address: string;
}

/** Enroll-only HTTP server. Every route except POST enroll and GET health is rejected. */
export function createEnrollListener(enroll: (body: EnrollmentRequest, ip: string) => Promise<EnrollmentResult>): http.Server {
  return http.createServer((req, res) => {
    const url = req.url ?? "";
    const path = url.split("?")[0];
    if (req.method === "GET" && (path === "/health" || path === "/api/connectivity/enroll/health")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, enroll: true }));
      return;
    }
    if (req.method !== "POST" || path !== "/api/connectivity/enroll") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > ENROLL_BODY_LIMIT) {
        rejected = true;
        res.writeHead(413, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Enrollment body is too large" }));
        req.destroy();
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    req.on("end", () => {
      if (rejected) return;
      void (async () => {
        try {
          const parsed = parseEnrollmentBody(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
          const result = await enroll(parsed, req.socket.remoteAddress ?? "");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(result));
        } catch (err) {
          const status = typeof err === "object" && err && "status" in err ? Number((err as { status: number }).status) : 400;
          const message = err instanceof Error ? err.message : String(err);
          res.writeHead(status >= 400 && status < 600 ? status : 400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: message }));
        }
      })();
    });
  });
}

export function listenEnrollOnly(opts: {
  address: string;
  port: number;
  enroll: (body: EnrollmentRequest, ip: string) => Promise<EnrollmentResult>;
}): Promise<EnrollListener> {
  const server = createEnrollListener(opts.enroll);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.address, () => {
      const addr = server.address() as AddressInfo;
      resolve({
        address: opts.address,
        port: addr.port,
        close: () =>
          new Promise((done, fail) => {
            server.close((err) => (err ? fail(err) : done()));
          }),
      });
    });
  });
}
