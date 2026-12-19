export type RemoteDesktopReady = "Smooth" | "Low-Quality Only" | "CLI Only";

export interface VerdictInput {
  sshLatencyMs: number | null;
  sshJitterMs: number | null;
  sshMbps: number | null;
  adapterType: "Wi-Fi" | "Ethernet" | "Unknown";
  signalPercent: number | null;
  gatewayReachable: boolean | null;
  internetReachable: boolean | null;
  dnsOk: boolean | null;
}

export interface VerdictResult {
  readiness: RemoteDesktopReady;
  verdict: string;
}

export function classifyReadiness(input: Pick<VerdictInput, "sshLatencyMs" | "sshJitterMs" | "sshMbps">): RemoteDesktopReady {
  const latency = input.sshLatencyMs ?? 9999;
  const jitter = input.sshJitterMs ?? 9999;
  const mbps = input.sshMbps ?? 0;
  if (latency <= 80 && jitter <= 30 && mbps >= 8) return "Smooth";
  if (latency <= 200 && mbps >= 2) return "Low-Quality Only";
  return "CLI Only";
}

export function buildNetworkVerdict(input: VerdictInput): VerdictResult {
  const readiness = classifyReadiness(input);
  if (input.adapterType === "Wi-Fi" && input.signalPercent !== null && input.signalPercent < 40) {
    return { readiness, verdict: "Weak Wi-Fi signal — too far from router" };
  }
  if (input.gatewayReachable && input.internetReachable === false) {
    return { readiness, verdict: "Local link healthy — router/ISP has no internet" };
  }
  if (input.internetReachable && input.dnsOk === false) {
    return { readiness, verdict: "Internet OK — DNS is failing" };
  }
  if (input.gatewayReachable && input.internetReachable && input.dnsOk && readiness === "Smooth") {
    return { readiness, verdict: "Healthy link — ready for Remote Desktop" };
  }
  if (readiness === "CLI Only") {
    return { readiness, verdict: "SSH path is too slow or unstable for Remote Desktop — CLI only" };
  }
  if (readiness === "Low-Quality Only") {
    return { readiness, verdict: "Link is usable for low-quality Remote Desktop only" };
  }
  return { readiness, verdict: "Link checks completed — review adapter and hop details" };
}

export function parseWifiSignal(output: string): {
  ssid: string | null;
  signalPercent: number | null;
  band: "2.4 GHz" | "5/6 GHz" | null;
  radio: string | null;
} {
  const ssid = output.match(/^\s*SSID\s*:\s*(.+)$/im)?.[1]?.trim() ?? null;
  const signalRaw = output.match(/^\s*Signal\s*:\s*(\d+)\s*%/im)?.[1];
  const radio = output.match(/^\s*Radio type\s*:\s*(.+)$/im)?.[1]?.trim() ?? null;
  const channelRaw = output.match(/^\s*Channel\s*:\s*(\d+)/im)?.[1];
  const channel = channelRaw ? Number(channelRaw) : null;
  let band: "2.4 GHz" | "5/6 GHz" | null = null;
  if (channel !== null) band = channel <= 14 ? "2.4 GHz" : "5/6 GHz";
  else if (radio && /802\.11a|802\.11ac|802\.11ax/i.test(radio) && !/802\.11b|802\.11g|802\.11n/i.test(radio)) {
    band = "5/6 GHz";
  }
  return {
    ssid: ssid && ssid !== "" ? ssid : null,
    signalPercent: signalRaw ? Number(signalRaw) : null,
    band,
    radio,
  };
}
