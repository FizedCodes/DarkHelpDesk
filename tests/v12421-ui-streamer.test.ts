import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion.js";
import {
  applyProcessSnapshot,
  emptyConsoleCompleteState,
  ghostSuffix,
  handleConsoleKey,
  pidCompletionLabels,
  taskkillTabCandidates,
  uniqueImageNames,
} from "../client/src/consoleComplete.js";
import {
  applyDisplayChoice,
  displayDropdownValue,
  miniPlayerDesktopView,
  restoreDesktopView,
  snapshotDesktopView,
  viewerZoomShortcut,
} from "../client/src/desktopViewRestore.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("v1.24.25 view restore, console completion, and toolbar", () => {
  it("bumps the app and streamer to 1.24.25", async () => {
    expect(APP_VERSION).toBe("1.24.25");
    const version = await readFile(path.join(root, "streamer/internal/version/version.go"), "utf8");
    expect(version).toContain('Number = "1.24.25"');
  });

  it("saves Dual, layout, and pin, shows Single on the primary monitor, then restores that view", () => {
    const saved = snapshotDesktopView({
      monitor: "all",
      layout: "side",
      priorityMode: "pin",
      pinIndex: 1,
      pinMonitorId: "monitor-2",
      viewOnly: false,
    });
    expect(miniPlayerDesktopView("monitor-1")).toEqual({ monitor: "monitor-1" });
    expect(restoreDesktopView(saved)).toEqual(saved);
    expect(restoreDesktopView(saved).monitor).toBe("all");
    expect(restoreDesktopView(saved).layout).toBe("side");
    expect(restoreDesktopView(saved).pinMonitorId).toBe("monitor-2");
  });

  it("lets the display dropdown select each monitor, Side-by-side, and Native layout", () => {
    expect(displayDropdownValue("all", "side")).toBe("side");
    expect(displayDropdownValue("all", "native")).toBe("native");
    expect(displayDropdownValue("monitor-2", "side")).toBe("monitor-2");
    expect(applyDisplayChoice("side")).toEqual({ monitor: "all", layout: "side" });
    expect(applyDisplayChoice("native")).toEqual({ monitor: "all", layout: "native" });
    expect(applyDisplayChoice("monitor-2")).toEqual({ monitor: "monitor-2" });
  });

  it("zooms with Ctrl shortcuts only while control mode is off", () => {
    expect(viewerZoomShortcut({ key: "=", ctrlKey: true, metaKey: false, altKey: false }, false)).toBe("in");
    expect(viewerZoomShortcut({ key: "-", ctrlKey: true, metaKey: false, altKey: false }, false)).toBe("out");
    expect(viewerZoomShortcut({ key: "0", ctrlKey: true, metaKey: false, altKey: false }, false)).toBe("reset");
    expect(viewerZoomShortcut({ key: "=", ctrlKey: true, metaKey: false, altKey: false }, true)).toBeNull();
  });

  it("predicts tasklist from a typed prefix and accepts the ghost suffix", () => {
    expect(ghostSuffix("tasklis", [])).toBe("t");
    expect(ghostSuffix("tasklist /v", ["tasklist /v /fo csv"])).toBe(" /fo csv");
    let state = emptyConsoleCompleteState();
    for (const char of "tasklis") state = handleConsoleKey(state, char).state;
    expect(state.ghost).toBe("t");
    const accepted = handleConsoleKey(state, "\t");
    expect(accepted.send).toBe("t");
    expect(accepted.state.line).toBe("tasklist");
  });

  it("cycles taskkill flags, deduplicated image names, and PIDs with image names", () => {
    const processes = [
      { pid: 40, name: "chrome.exe" },
      { pid: 41, name: "chrome.exe" },
      { pid: 88, name: "notepad.exe" },
    ];
    expect(uniqueImageNames(processes)).toEqual(["chrome.exe", "notepad.exe"]);
    expect(pidCompletionLabels(processes).map((row) => row.label)).toEqual(["40 chrome.exe", "41 chrome.exe", "88 notepad.exe"]);
    expect(taskkillTabCandidates("taskkill ", processes).values).toEqual(["/F", "/IM", "/PID", "/T"]);

    let state = applyProcessSnapshot(emptyConsoleCompleteState(), processes);
    for (const char of "taskkill /IM ") state = handleConsoleKey(state, char).state;
    const first = handleConsoleKey(state, "\t");
    expect(first.replaceWith).toBe("chrome.exe");
    const second = handleConsoleKey(first.state, "\t");
    expect(second.replaceWith).toBe("notepad.exe");
    const again = handleConsoleKey(second.state, "\t");
    expect(again.replaceWith).toBe("chrome.exe");

    let pidState = applyProcessSnapshot(emptyConsoleCompleteState(), processes);
    for (const char of "taskkill /PID ") pidState = handleConsoleKey(pidState, char).state;
    const pid = handleConsoleKey(pidState, "\t");
    expect(pid.replaceWith).toBe("40");
    expect(pid.state.hint).toBe("chrome.exe");
    expect(taskkillTabCandidates("taskkill /PID ", processes).labels[0]).toBe("40 chrome.exe");
  });

  it("asks for a fresh process list when taskkill /IM has no cached tasklist", () => {
    let state = emptyConsoleCompleteState();
    for (const char of "taskkill /IM ") state = handleConsoleKey(state, char).state;
    const tab = handleConsoleKey(state, "\t");
    expect(tab.needProcesses).toBe(true);
    expect(tab.preventRemote).toBe(true);
  });

  it("wires restore, dropdown modes, desktop audio, and zoom keys on the desktop page", async () => {
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    expect(page).toContain("restoreDesktopView(savedViewRef.current)");
    expect(page).toContain('option value="native">Native layout');
    expect(page).toContain('label="Desktop audio"');
    expect(page).toContain("pressed={!localMuted && !mixer.muted}");
    expect(page).toContain("viewerZoomShortcut(event, !viewOnlyRef.current)");
    expect(page).not.toContain('label="Speaker mute"');
    expect(page).not.toContain('label="Zoom in"');
    expect(page).not.toContain('label="Single"');
  });
});
