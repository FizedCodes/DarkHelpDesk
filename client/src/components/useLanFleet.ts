import { useState } from "react";
import { api } from "../api";
import { lanHostInput, type LanDevice } from "../lanHost";
import type { FriendHost } from "../types";

export function useLanFleet(hosts: FriendHost[], reloadHosts: () => Promise<void>) {
  const [scanning, setScanning] = useState(false);
  const [devices, setDevices] = useState<LanDevice[] | null>(null);
  const [timedOut, setTimedOut] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const [revokeHost, setRevokeHost] = useState<FriendHost | null>(null);
  const [sshUser, setSshUser] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [onboardOpen, setOnboardOpen] = useState(false);
  const [onboardTarget, setOnboardTarget] = useState("");
  const [onboardUsername, setOnboardUsername] = useState("");

  const scanLan = async () => {
    setScanning(true);
    setError(null);
    setDevices(null);
    setTimedOut(false);
    try {
      const data = await api<{ devices: LanDevice[]; timedOut?: boolean }>("/api/hosts/discover-lan", { method: "POST" });
      setDevices(data.devices);
      setTimedOut(data.timedOut === true);
      if (!sshUser) setSshUser(hosts[0]?.sshUsername || "Administrator");
    } catch (err) {
      setDevices(null);
      setTimedOut(false);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  };

  const addLanHost = async (device: LanDevice) => {
    setError(null);
    try {
      const input = lanHostInput(device, sshUser || hosts[0]?.sshUsername || "Administrator", hosts[0]?.sshKeyPath ?? "");
      await api("/api/hosts", { method: "POST", body: JSON.stringify(input) });
      setDevices((current) => current?.map((item) => (item.ip === device.ip ? { ...item, alreadyInFleet: true, sshOpen: item.sshOpen } : item)) ?? current);
      await reloadHosts();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return {
    scanning,
    devices,
    timedOut,
    setupOpen,
    setSetupOpen,
    revokeHost,
    setRevokeHost,
    sshUser,
    setSshUser,
    error,
    setError,
    scanLan,
    addLanHost,
    closeDevices: () => {
      setDevices(null);
      setTimedOut(false);
    },
    onboardOpen,
    onboardTarget,
    onboardUsername,
    openOnboard: (target = "", username = "") => {
      setOnboardTarget(target);
      setOnboardUsername(username || sshUser || hosts[0]?.sshUsername || "Administrator");
      setOnboardOpen(true);
    },
    closeOnboard: () => setOnboardOpen(false),
    sshKeyPath: hosts[0]?.sshKeyPath ?? "",
  };
}
