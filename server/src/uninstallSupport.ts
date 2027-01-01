import { powershellCommand, type RemoteCommand } from "./ssh/client.js";
import { PUBLIC_KEY_MARKER, sshKeyBlob } from "./setupScript.js";

export const UNINSTALL_STEP_NAMES = [
  "Remove DarkTech SSH public key lines from administrators_authorized_keys and user authorized_keys",
  "Remove DarkTech-SSH-* firewall rules",
  "Unregister DarkTech-LAN-Expiry and delete C:\\ProgramData\\DarkTech",
  "Remove %TEMP%\\DarkHelpDesk-* temporary directories",
] as const;

export interface UninstallStepResult {
  step: string;
  ok: boolean;
  detail: string;
}

export interface UninstallResult {
  ok: boolean;
  mode: "remote-and-remove" | "remove-only";
  removed: boolean;
  steps: UninstallStepResult[];
  error: string | null;
  canRemoveOnly: boolean;
}

export function buildUninstallScript(publicKey: string): string {
  const key = publicKey.replace(/'/g, "''");
  const blob = sshKeyBlob(publicKey).replace(/'/g, "''");
  return [
    "$ErrorActionPreference = 'Continue'",
    `$exact = '${key}'`,
    `$marker = '${PUBLIC_KEY_MARKER}'`,
    `$blob = '${blob}'`,
    "function Remove-DarkTechKey([string]$Path) {",
    "  if (-not (Test-Path -LiteralPath $Path)) { Write-Output \"STEP key skip $Path\"; return }",
    "  $lines = @(Get-Content -LiteralPath $Path -ErrorAction SilentlyContinue)",
    "  $kept = @($lines | Where-Object { $_ -and ($_ -notmatch [regex]::Escape($marker)) -and ($_ -ne $exact) -and ((-not $blob) -or ($_ -notlike ('*' + $blob + '*'))) })",
    "  Set-Content -LiteralPath $Path -Value $kept -Encoding ascii",
    "  Write-Output \"STEP key ok $Path\"",
    "}",
    "Remove-DarkTechKey 'C:\\ProgramData\\ssh\\administrators_authorized_keys'",
    "$profiles = @()",
    "if ($env:USERPROFILE) { $profiles += (Join-Path $env:USERPROFILE '.ssh\\authorized_keys') }",
    "Get-ChildItem -Path 'C:\\Users' -Directory -ErrorAction SilentlyContinue | ForEach-Object {",
    "  $profiles += (Join-Path $_.FullName '.ssh\\authorized_keys')",
    "}",
    "$profiles | Select-Object -Unique | ForEach-Object { Remove-DarkTechKey $_ }",
    "Write-Output 'STEP key done'",
    "Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'DarkTech-SSH-*' -or $_.Name -like 'DarkTech-SSH-*' } | ForEach-Object {",
    "  Remove-NetFirewallRule -Name $_.Name -ErrorAction SilentlyContinue",
    "}",
    "foreach ($rule in @('DarkTech-SSH-LAN','DarkTech-SSH-ZT','DarkTech-SSH-TS','DarkTech-SSH-ZT-BlockPeers')) {",
    "  & netsh advfirewall firewall delete rule name=\"$rule\" | Out-Null",
    "}",
    "Write-Output 'STEP firewall ok'",
    "Unregister-ScheduledTask -TaskName 'DarkTech-LAN-Expiry' -Confirm:$false -ErrorAction SilentlyContinue",
    "& schtasks.exe /Delete /TN 'DarkTech-LAN-Expiry' /F | Out-Null",
    "if (Test-Path -LiteralPath 'C:\\ProgramData\\DarkTech') {",
    "  Remove-Item -LiteralPath 'C:\\ProgramData\\DarkTech' -Recurse -Force -ErrorAction SilentlyContinue",
    "}",
    "Write-Output 'STEP task ok'",
    "$temp = $env:TEMP",
    "if ($temp) {",
    "  Get-ChildItem -Path $temp -Directory -Filter 'DarkHelpDesk-*' -ErrorAction SilentlyContinue | ForEach-Object {",
    "    Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue",
    "  }",
    "}",
    "Write-Output 'STEP temp ok'",
    "Write-Output 'DarkTech support cleanup complete'",
  ].join("\n");
}

export function silentUninstallCommand(script: string): RemoteCommand {
  return powershellCommand(script);
}

export function parseUninstallOutput(stdout: string): UninstallStepResult[] {
  const markers = ["STEP key done", "STEP firewall ok", "STEP task ok", "STEP temp ok"] as const;
  return UNINSTALL_STEP_NAMES.map((step, index) => {
    const token = markers[index] ?? "";
    const ok = stdout.includes(token);
    return { step, ok, detail: ok ? "completed" : "not confirmed" };
  });
}

function failedSteps(detail: string): UninstallStepResult[] {
  return UNINSTALL_STEP_NAMES.map((step) => ({ step, ok: false, detail }));
}

export async function runUninstallSupport(input: {
  mode: "remote-and-remove" | "remove-only";
  host: { id: string; name: string };
  publicKey: string;
  runRemote?: (script: string) => Promise<{ stdout: string }>;
  removeHost: (id: string) => Promise<void>;
}): Promise<UninstallResult> {
  if (input.mode === "remove-only") {
    await input.removeHost(input.host.id);
    return {
      ok: true,
      mode: input.mode,
      removed: true,
      steps: UNINSTALL_STEP_NAMES.map((step) => ({ step, ok: true, detail: "removed from fleet only" })),
      error: null,
      canRemoveOnly: false,
    };
  }
  const script = buildUninstallScript(input.publicKey);
  try {
    if (!input.runRemote) throw new Error(`SSH unreachable for ${input.host.name}`);
    const result = await input.runRemote(script);
    const steps = parseUninstallOutput(result.stdout ?? "");
    await input.removeHost(input.host.id);
    return { ok: true, mode: input.mode, removed: true, steps, error: null, canRemoveOnly: false };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      mode: input.mode,
      removed: false,
      steps: failedSteps("not run"),
      error: `SSH unreachable for ${input.host.name}: ${message}`,
      canRemoveOnly: true,
    };
  }
}
