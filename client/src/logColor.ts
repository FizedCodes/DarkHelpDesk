export type LogTone = "banner" | "host" | "timestamp" | "command" | "success" | "warn" | "error" | "normal";

export interface LogSpan {
  text: string;
  tone: LogTone;
}

const LIVE_LINE = /^\[([^|\]]+)\s*\|\s*([^|\]]+)\s*\|\s*(\d{2}:\d{2}:\d{2})\]\s*(.*)$/;
const BANNER = /^=+\s+.+\s+=+$/;

export function classifyLogText(text: string): LogTone {
  const value = text.trim();
  if (!value) return "normal";
  if (BANNER.test(value) || /^(START|END)\b/i.test(value) || /===/.test(value)) return "banner";
  if (/\b(error|failed|failure|exception|denied|unreachable|timed out|fatal)\b/i.test(value)) return "error";
  if (/\b(warn|warning|caution|deprecated)\b/i.test(value)) return "warn";
  if (/\b(success|succeeded|completed|ready|captured|online|ok)\b/i.test(value)) return "success";
  if (/^(>|PS\s|[A-Z]:\\|.+>)/.test(value) || /\b(Get-|Set-|Write-|Invoke-|Start-|Stop-)/.test(value)) return "command";
  if (/^(===|---|##|\*\*)/.test(value) || /:$/.test(value)) return "command";
  return "normal";
}

export function parseLogLine(line: string): { raw: string; spans: LogSpan[]; tone: LogTone } {
  const raw = line.replace(/\r/g, "");
  if (BANNER.test(raw.trim())) {
    return { raw, spans: [{ text: raw, tone: "banner" }], tone: "banner" };
  }
  const match = raw.match(LIVE_LINE);
  if (match) {
    const [, name, hostname, stamp, rest] = match;
    const bodyTone = classifyLogText(rest);
    return {
      raw,
      tone: bodyTone,
      spans: [
        { text: "[", tone: "normal" },
        { text: name.trim(), tone: "host" },
        { text: " | ", tone: "normal" },
        { text: hostname.trim(), tone: "host" },
        { text: " | ", tone: "normal" },
        { text: stamp, tone: "timestamp" },
        { text: "] ", tone: "normal" },
        { text: rest, tone: bodyTone },
      ],
    };
  }
  const tone = classifyLogText(raw);
  return { raw, spans: [{ text: raw, tone }], tone };
}

export const LOG_TONE_CLASS: Record<LogTone, string> = {
  banner: "log-banner",
  host: "log-host",
  timestamp: "log-time",
  command: "log-command",
  success: "log-success",
  warn: "log-warn",
  error: "log-error",
  normal: "log-normal",
};
