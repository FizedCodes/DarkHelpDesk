export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function parse(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { error: text };
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(path, { ...init, headers, credentials: "include" });
  const data = (await parse(res)) as { error?: string } & T;
  if (!res.ok) {
    throw new ApiError(res.status, data.error || `Request failed (${res.status})`);
  }
  return data;
}

export function archiveRawUrl(relPath: string): string {
  return `/api/archives/raw?path=${encodeURIComponent(relPath)}`;
}

export async function downloadPost(path: string, fallbackName: string): Promise<void> {
  const res = await fetch(path, { method: "POST", credentials: "include" });
  if (!res.ok) {
    const data = (await parse(res)) as { error?: string };
    throw new ApiError(res.status, data.error || `Request failed (${res.status})`);
  }
  const blob = await res.blob();
  const header = res.headers.get("Content-Disposition") ?? "";
  const match = header.match(/filename="([^"]+)"/);
  const filename = match?.[1] ?? fallbackName;
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export function openEventSource(path: string, onLine: (line: string) => void, onJob?: (job: unknown) => void): EventSource {
  const source = new EventSource(path);
  source.onmessage = (event) => {
    try {
      const payload = JSON.parse(event.data) as { type?: string; line?: string; job?: unknown };
      if (payload.type === "line" && payload.line) onLine(payload.line);
      if (payload.type === "job" && payload.job && onJob) onJob(payload.job);
    } catch {
      // Ignore malformed SSE payloads.
    }
  };
  return source;
}
