import { buildZip, type ZipEntry } from "./zip.js";

export const PAYLOAD_BEGIN = "::DHD-PAYLOAD-BEGIN";
export const PAYLOAD_END = "::DHD-PAYLOAD-END";

export function embedPayload(zip: Buffer): string {
  const b64 = zip.toString("base64").replace(/(.{76})/g, "$1\r\n");
  return `${PAYLOAD_BEGIN}\r\n${b64}\r\n${PAYLOAD_END}\r\n`;
}

export function extractPayload(bat: string): Buffer {
  const start = bat.lastIndexOf(PAYLOAD_BEGIN);
  const end = bat.lastIndexOf(PAYLOAD_END);
  if (start < 0 || end < 0 || end <= start) {
    throw new Error("Installer bat is missing the embedded payload");
  }
  const body = bat.slice(start + PAYLOAD_BEGIN.length, end).replace(/\s+/g, "");
  return Buffer.from(body, "base64");
}

export function buildSelfContainedBat(entries: ZipEntry[]): string {
  const zip = buildZip(entries);
  const extract = [
    "$bat = $env:DHD_BAT",
    "$text = Get-Content -LiteralPath $bat -Raw",
    "$start = $text.LastIndexOf('::DHD-PAYLOAD-BEGIN')",
    "$end = $text.LastIndexOf('::DHD-PAYLOAD-END')",
    "if ($start -lt 0 -or $end -lt 0) { throw 'Installer payload missing' }",
    "$b64 = ($text.Substring($start + 19, $end - $start - 19) -replace '\\s','')",
    "$zip = Join-Path $env:TEMP ('dhd-agent-' + [guid]::NewGuid().ToString() + '.zip')",
    "[IO.File]::WriteAllBytes($zip, [Convert]::FromBase64String($b64))",
    "$dest = Join-Path $env:TEMP ('dhd-agent-' + [guid]::NewGuid().ToString())",
    "New-Item -ItemType Directory -Force -Path $dest | Out-Null",
    "Expand-Archive -LiteralPath $zip -DestinationPath $dest -Force",
    "Remove-Item -LiteralPath $zip -Force",
    "$logDir = Join-Path $env:ProgramData 'DHD'",
    "New-Item -ItemType Directory -Force -Path $logDir | Out-Null",
    "$log = Join-Path $logDir 'install.log'",
    "try { & (Join-Path $dest 'Install-Agent.ps1') -PayloadDir $dest; $code = $LASTEXITCODE; if ($null -eq $code) { $code = 0 } } catch { Add-Content -LiteralPath $log -Value 'install failed'; $code = 1 }",
    "Remove-Item -LiteralPath $dest -Recurse -Force -ErrorAction SilentlyContinue",
    "exit $code",
  ].join("; ");
  return [
    "@echo off",
    "setlocal EnableExtensions",
    "title DHD Connectivity Agent Setup",
    "echo DHD Connectivity Agent",
    "echo This installs OpenSSH Server and the DHD Connectivity Agent service.",
    "echo.",
    "net session >nul 2>&1",
    "if errorlevel 1 (",
    "  echo Requesting Administrator permission...",
    "  powershell -NoProfile -Command \"Start-Process -FilePath '%~f0' -Verb RunAs\"",
    "  exit /b",
    ")",
    "set \"DHD_BAT=%~f0\"",
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "${extract.replace(/"/g, '\\"')}"`,
    "set \"ERR=%ERRORLEVEL%\"",
    "echo.",
    "if not \"%ERR%\"==\"0\" (",
    "  echo Install failed with code %ERR%. See %ProgramData%\\DHD\\install.log",
    "  pause",
    "  exit /b %ERR%",
    ")",
    "echo Install finished. Service DHD Connectivity Agent starts at boot.",
    "echo Log: %ProgramData%\\DHD\\install.log",
    "pause",
    "exit /b 0",
    "",
    embedPayload(zip),
  ].join("\r\n");
}

export function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    const value = secret.trim();
    if (value.length >= 6) out = out.split(value).join("[redacted]");
  }
  return out;
}
