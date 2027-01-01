export const AGENT_DATA_DIR = "C:\\ProgramData\\DarkHelpDesk\\ConnectivityAgent";

export interface ReconnectRequest {
  id: string;
  services: string[];
}

export interface ReconnectResult {
  id: string;
  ok: boolean;
  restarted: string[];
  error?: string;
  at?: string;
}

export function reconnectRequestJson(id: string, services: string[] = ["zerotier", "tailscale"]): string {
  const request: ReconnectRequest = { id, services };
  return `${JSON.stringify(request)}\n`;
}

export function reconnectWriteCommand(requestJson: string): string {
  const encoded = Buffer.from(requestJson, "utf8").toString("base64");
  return [
    "$dir = 'C:\\ProgramData\\DarkHelpDesk\\ConnectivityAgent'",
    "New-Item -ItemType Directory -Force -Path $dir | Out-Null",
    `$bytes = [Convert]::FromBase64String('${encoded}')`,
    "[IO.File]::WriteAllBytes((Join-Path $dir 'reconnect.request'), $bytes)",
    "Write-Output 'queued'",
  ].join("; ");
}

export function reconnectReadCommand(): string {
  return [
    "$path = 'C:\\ProgramData\\DarkHelpDesk\\ConnectivityAgent\\reconnect.result'",
    "if (Test-Path -LiteralPath $path) { Get-Content -LiteralPath $path -Raw } else { Write-Output '' }",
  ].join("; ");
}

export function parseReconnectResult(raw: string, id: string): ReconnectResult | null {
  const text = raw.trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as ReconnectResult;
    if (parsed.id && parsed.id !== id) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function statusReadCommand(): string {
  return [
    "$path = 'C:\\ProgramData\\DarkHelpDesk\\ConnectivityAgent\\status.json'",
    "if (Test-Path -LiteralPath $path) { Get-Content -LiteralPath $path -Raw } else { Write-Output '' }",
  ].join("; ");
}
