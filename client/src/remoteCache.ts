import { api } from "./api";

export async function clearRemoteWebrtcCache(hostId: string): Promise<void> {
  await api(`/api/hosts/${hostId}/webrtc/cache/clear`, { method: "POST" });
}

export async function clearRemoteVncCache(hostId: string): Promise<void> {
  await api(`/api/hosts/${hostId}/vnc/cache/clear`, { method: "POST" });
}
