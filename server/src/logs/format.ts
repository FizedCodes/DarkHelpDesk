import type { FriendHost } from "../types.js";

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function clockStamp(date = new Date()): string {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function dateTimeStamp(date = new Date()): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clockStamp(date)}`;
}

export function sanitizeLogLabel(value: string): string {
  return value.replace(/[|\r\n\]]/g, " ").replace(/\s+/g, " ").trim() || "unknown";
}

export function formatLiveLine(host: Pick<FriendHost, "name" | "hostname">, message: string, date = new Date()): string {
  const name = sanitizeLogLabel(host.name);
  const hostname = sanitizeLogLabel(host.hostname);
  const text = message.replace(/\r/g, "").replace(/\n+$/g, "");
  return `[${name} | ${hostname} | ${clockStamp(date)}] ${text}`;
}

export function formatBanner(
  kind: "START" | "END",
  action: string,
  host: Pick<FriendHost, "name" | "hostname">,
  date = new Date(),
): string {
  const name = sanitizeLogLabel(host.name);
  const hostname = sanitizeLogLabel(host.hostname);
  return `========== ${action} ${kind} | ${name} | ${hostname} | ${dateTimeStamp(date)} ==========`;
}

export function stripAnsi(input: string): string {
  return input.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\u001b\][^\u0007]*\u0007/g, "");
}
