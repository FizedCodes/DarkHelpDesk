const HOST_KEY = "dhd.selectedHost";

export function readStoredHostId(): string {
  try {
    return localStorage.getItem(HOST_KEY) ?? "";
  } catch {
    return "";
  }
}

export function writeStoredHostId(id: string): void {
  try {
    if (id) localStorage.setItem(HOST_KEY, id);
    else localStorage.removeItem(HOST_KEY);
  } catch {
    // Ignore private-mode storage failures.
  }
}

export function withHostParam(path: string, hostId: string | undefined, extra?: Record<string, string>): string {
  const url = new URL(path, "http://local.invalid");
  if (hostId) url.searchParams.set("host", hostId);
  if (extra) {
    for (const [key, value] of Object.entries(extra)) url.searchParams.set(key, value);
  }
  return `${url.pathname}${url.search}`;
}
