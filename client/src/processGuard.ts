// Mirror of server/src/processes/guard.ts; tests fail if the two lists drift.
export const PROTECTED_PROCESS_NAMES = [
  "system",
  "idle",
  "system idle process",
  "smss",
  "csrss",
  "wininit",
  "services",
  "lsass",
  "winlogon",
  "sshd",
  "zerotier-one_x64",
  "zerotier-one",
  "tailscaled",
] as const;

export const PROTECTED_PIDS = [0, 4] as const;

export function normalizeProcessName(name: string): string {
  const trimmed = name.trim().toLowerCase();
  return trimmed.endsWith(".exe") ? trimmed.slice(0, -4) : trimmed;
}

export function isProtectedProcess(name: string | null | undefined, pid?: number): boolean {
  if (pid !== undefined && (PROTECTED_PIDS as readonly number[]).includes(pid)) return true;
  if (!name) return false;
  return (PROTECTED_PROCESS_NAMES as readonly string[]).includes(normalizeProcessName(name));
}
