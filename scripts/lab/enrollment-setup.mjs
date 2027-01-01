import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const ENROLL_BEGIN = "# BEGIN DHD-ENROLL";
export const ENROLL_END = "# END DHD-ENROLL";

export function stripEnrollBlock(config) {
  const start = config.indexOf(ENROLL_BEGIN);
  const end = config.indexOf(ENROLL_END);
  if (start < 0 || end < 0 || end < start) return config;
  return `${config.slice(0, start).replace(/\s*$/, "\n")}${config.slice(end + ENROLL_END.length).replace(/^\s*/, "")}`;
}

/** Keep the existing 47822 Match for dhd-dc2 only, then add a separate dhd-enroll Match. */
export function planEnrollmentSshd(config, opts) {
  let next = stripEnrollBlock(config);
  const lines = next.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (/^Match\s+LocalPort\s+47822\s*$/i.test(line) || /^Match\s+LocalPort\s+47822\s+User\s+dhd-dc2\s*$/i.test(line)) {
      lines[i] = "Match LocalPort 47822 User dhd-dc2";
    }
  }
  next = lines.join("\n").replace(/\s*$/, "\n");
  const block = [
    ENROLL_BEGIN,
    "Match LocalPort 47822 User dhd-enroll",
    "    AllowUsers dhd-enroll",
    "    PubkeyAuthentication yes",
    "    PasswordAuthentication no",
    "    KbdInteractiveAuthentication no",
    "    PermitTTY no",
    "    AllowTcpForwarding no",
    "    X11Forwarding no",
    "    PermitTunnel no",
    "    GatewayPorts no",
    `    AuthorizedKeysFile ${opts.authorizedKeysPath}`,
    `    ForceCommand ${opts.forceCommand}`,
    ENROLL_END,
    "",
  ].join("\n");
  return `${next}${block}`;
}

export function applySshdWithRollback(opts) {
  const original = fs.readFileSync(opts.configPath, "utf8");
  const planned = planEnrollmentSshd(original, opts);
  if (opts.dryRun) return { ok: true, dryRun: true, planned, restored: false };
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = `${opts.configPath}.dhd-enroll-${stamp}.bak`;
  fs.writeFileSync(backupPath, original);
  fs.writeFileSync(opts.configPath, planned);
  const valid = opts.validate(opts.configPath);
  if (!valid) {
    fs.writeFileSync(opts.configPath, original);
    return { ok: false, dryRun: false, planned, restored: true, backupPath };
  }
  return { ok: true, dryRun: false, planned, restored: false, backupPath };
}

export function sshdValidate(configPath) {
  const result = spawnSync("sshd", ["-t", "-f", configPath], { encoding: "utf8" });
  return result.status === 0;
}

export function removeEnrollmentSshd(config) {
  return stripEnrollBlock(config);
}

export function patchConnectivityFile(filePath, enabled) {
  if (!enabled && !fs.existsSync(filePath)) return {};
  let current = {};
  if (fs.existsSync(filePath)) current = JSON.parse(fs.readFileSync(filePath, "utf8"));
  current.enrollListenerEnabled = Boolean(enabled);
  if (enabled) {
    current.enrollListenerPort = 3845;
    current.enrollLanAddress = "192.168.5.110";
    current.enrollZeroTierAddress = "10.241.72.0";
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(current, null, 2)}\n`);
  return current;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("enrollment-setup.mjs")) {
  const args = new Set(process.argv.slice(2));
  const configPath = process.env.DHD_SSHD_CONFIG || "C:/ProgramData/ssh/sshd_config";
  const authorizedKeysPath = process.env.DHD_ENROLL_AUTHORIZED_KEYS || "C:/ProgramData/ssh/dhd-enroll_authorized_keys";
  const forceCommand = process.env.DHD_ENROLL_FORCE_COMMAND || "powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:/ProgramData/ssh/dhd-enroll.ps1";
  if (args.has("--print-plan")) {
    const current = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
    process.stdout.write(planEnrollmentSshd(current, { authorizedKeysPath, forceCommand }));
  }
  const connectivityPath = process.env.DHD_CONNECTIVITY_PATH;
  if (connectivityPath && args.has("--enable-listener")) patchConnectivityFile(connectivityPath, true);
  if (connectivityPath && args.has("--disable-listener")) patchConnectivityFile(connectivityPath, false);
}
