import type { PriorityMode } from "./viewerPriority";

export type DesktopLayout = "side" | "native";

export interface DesktopViewSnapshot {
  monitor: string;
  layout: DesktopLayout;
  priorityMode: PriorityMode;
  pinIndex: number | null;
  pinMonitorId: string | null;
  viewOnly: boolean;
}

export function snapshotDesktopView(input: DesktopViewSnapshot): DesktopViewSnapshot {
  return {
    monitor: input.monitor || "all",
    layout: input.layout === "native" ? "native" : "side",
    priorityMode: input.priorityMode,
    pinIndex: input.pinIndex,
    pinMonitorId: input.pinMonitorId,
    viewOnly: input.viewOnly,
  };
}

export function miniPlayerDesktopView(primaryMonitorId: string): Pick<DesktopViewSnapshot, "monitor"> {
  return { monitor: primaryMonitorId || "all" };
}

export function restoreDesktopView(saved: DesktopViewSnapshot | null | undefined): DesktopViewSnapshot {
  if (!saved) {
    return snapshotDesktopView({
      monitor: "all",
      layout: "side",
      priorityMode: "follow",
      pinIndex: null,
      pinMonitorId: null,
      viewOnly: true,
    });
  }
  return snapshotDesktopView(saved);
}

export function displayDropdownValue(monitor: string, layout: DesktopLayout): string {
  if (monitor === "all") return layout === "native" ? "native" : "side";
  return monitor;
}

export function applyDisplayChoice(value: string): { monitor: string; layout?: DesktopLayout } {
  if (value === "side") return { monitor: "all", layout: "side" };
  if (value === "native") return { monitor: "all", layout: "native" };
  return { monitor: value };
}

export function viewerZoomShortcut(
  event: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean },
  controlMode: boolean,
): "in" | "out" | "reset" | null {
  if (controlMode) return null;
  if (!event.ctrlKey || event.metaKey || event.altKey) return null;
  if (event.key === "=" || event.key === "+" || event.key === "Add") return "in";
  if (event.key === "-" || event.key === "_" || event.key === "Subtract") return "out";
  if (event.key === "0") return "reset";
  return null;
}
