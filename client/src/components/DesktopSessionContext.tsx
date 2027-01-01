import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { MixerState } from "./AudioMixer";
import { DEFAULT_MIXER } from "./AudioMixer";

export interface DesktopMonitorOption {
  id: string;
  name: string;
  width: number;
  height: number;
  primary: boolean;
  x?: number;
  y?: number;
}

export interface DesktopSessionSnapshot {
  live: boolean;
  hostId: string | null;
  hostName: string;
  canvas: HTMLCanvasElement | null;
  monitors: DesktopMonitorOption[];
  monitor: string;
  mixer: MixerState;
  localMuted: boolean;
  viewOnly: boolean;
  engine: "webrtc" | "vnc";
  status: string;
  layout: "native" | "side";
  streamerHash?: string | null;
  streamerVersion?: string | null;
  sessionId?: string | null;
}

export interface DesktopSessionActions {
  setMonitor: (id: string) => void;
  applyMixer: (next: MixerState) => void;
  refreshMixer: () => void;
  disconnect: () => void;
  setLocalMuted: (muted: boolean) => void;
  setViewOnly: (viewOnly: boolean) => void;
  sendRemote: (payload: unknown) => void;
}

interface DesktopSessionContextValue {
  snapshot: DesktopSessionSnapshot;
  actions: DesktopSessionActions | null;
  theaterMode: boolean;
  setTheaterMode: (next: boolean) => void;
  publish: (snapshot: DesktopSessionSnapshot, actions: DesktopSessionActions) => void;
  clear: () => void;
}

const emptySnapshot: DesktopSessionSnapshot = {
  live: false,
  hostId: null,
  hostName: "",
  canvas: null,
  monitors: [],
  monitor: "all",
  mixer: DEFAULT_MIXER,
  localMuted: false,
  viewOnly: true,
  engine: "webrtc",
  status: "Idle",
  layout: "native",
  streamerHash: null,
  streamerVersion: null,
  sessionId: null,
};

const DesktopSessionContext = createContext<DesktopSessionContextValue | null>(null);

export function DesktopSessionProvider({ children }: { children: ReactNode }) {
  const [snapshot, setSnapshot] = useState<DesktopSessionSnapshot>(emptySnapshot);
  const [actions, setActions] = useState<DesktopSessionActions | null>(null);
  const [theaterMode, setTheaterMode] = useState(false);

  const publish = useCallback((next: DesktopSessionSnapshot, nextActions: DesktopSessionActions) => {
    setSnapshot(next);
    setActions(nextActions);
  }, []);

  const clear = useCallback(() => {
    setSnapshot(emptySnapshot);
    setActions(null);
  }, []);

  const value = useMemo(
    () => ({ snapshot, actions, theaterMode, setTheaterMode, publish, clear }),
    [snapshot, actions, theaterMode, publish, clear],
  );

  return <DesktopSessionContext.Provider value={value}>{children}</DesktopSessionContext.Provider>;
}

export function useDesktopSession(): DesktopSessionContextValue {
  const value = useContext(DesktopSessionContext);
  if (!value) throw new Error("DesktopSessionProvider missing");
  return value;
}
