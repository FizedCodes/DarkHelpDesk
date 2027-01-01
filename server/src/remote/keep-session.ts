import type { Client } from "ssh2";

export function streamerQueryConn(options: {
  keepSession: boolean;
  sessionConn?: Client | null;
  pooledConn: Client;
}): Client {
  if (options.keepSession && options.sessionConn) return options.sessionConn;
  return options.pooledConn;
}

export function isStreamerProcessName(name: string | null | undefined): boolean {
  if (!name) return false;
  const trimmed = name.trim().toLowerCase();
  return trimmed === "dhd-webrtc" || trimmed === "dhd-webrtc.exe";
}

export function shouldBlockStreamerKill(options: {
  keepSession: boolean;
  liveSession: boolean;
  name: string;
}): boolean {
  return options.keepSession && options.liveSession && isStreamerProcessName(options.name);
}

export function moduleScriptTouchesStreamer(script: string): boolean {
  return /dhd-webrtc|DHDWebRTC|5910/i.test(script);
}
