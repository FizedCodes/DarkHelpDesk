import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { clampSplitRatio } from "../client/src/desktopView.js";
import {
  clampDockHeight,
  clampDockSplit,
  dockModeFromPath,
  isToolsDockMode,
  readToolsDockHeight,
  readToolsDockMode,
  defaultDockHeight,
  TOOLS_DOCK_HEIGHT_DEFAULT,
  TOOLS_DOCK_HEIGHT_DEFAULT_MOBILE,
  TOOLS_DOCK_HEIGHT_MAX,
  TOOLS_DOCK_HEIGHT_MIN,
  TOOLS_DOCK_MODES,
  toolsDockShowsConsole,
  toolsDockShowsLogs,
  writeToolsDockHeight,
  writeToolsDockMode,
  consumePendingToolsDock,
  peekPendingToolsDock,
  writePendingToolsDock,
} from "../client/src/toolsDock.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("Console and Live Logs dock", () => {
  it("removes Console and Live Logs from the sidebar and keeps the remaining nav items", async () => {
    const layout = await readFile(path.join(root, "client/src/components/Layout.tsx"), "utf8");
    expect(layout).toContain('{ to: "/", label: "Fleet" }');
    expect(layout).toContain('{ to: "/desktop", label: "Remote Desktop" }');
    expect(layout).toContain('{ to: "/files", label: "Files" }');
    expect(layout).toContain('{ to: "/processes", label: "Processes" }');
    expect(layout).toContain('{ to: "/network", label: "Network" }');
    expect(layout).toContain('{ to: "/tunnel", label: "LAN Tunnel" }');
    expect(layout).toContain('{ to: "/archives", label: "Archives" }');
    expect(layout).toContain('{ to: "/settings", label: "Settings" }');
    expect(layout).not.toContain('{ to: "/console", label: "Console" }');
    expect(layout).not.toContain('{ to: "/logs", label: "Live Logs" }');
    expect(layout).toContain("sidebar-collapsed");
    expect(layout).not.toContain("friend PC");
  });

  it("switches dock modes and maps Console versus Live Logs visibility", () => {
    expect(TOOLS_DOCK_MODES.map((item) => item.label)).toEqual(["Live Logs", "Console", "Both"]);
    expect(isToolsDockMode("logs")).toBe(true);
    expect(isToolsDockMode("console")).toBe(true);
    expect(isToolsDockMode("both")).toBe(true);
    expect(isToolsDockMode("page")).toBe(false);

    expect(toolsDockShowsLogs("logs")).toBe(true);
    expect(toolsDockShowsConsole("logs")).toBe(false);
    expect(toolsDockShowsLogs("console")).toBe(false);
    expect(toolsDockShowsConsole("console")).toBe(true);
    expect(toolsDockShowsLogs("both")).toBe(true);
    expect(toolsDockShowsConsole("both")).toBe(true);

    expect(dockModeFromPath("/console")).toBe("console");
    expect(dockModeFromPath("/logs")).toBe("logs");
    expect(dockModeFromPath("/")).toBeNull();
  });

  it("clamps the Both split to 20%–80% and the dock height to a usable range", () => {
    expect(clampDockSplit(0.05)).toBe(0.2);
    expect(clampDockSplit(0.95)).toBe(0.8);
    expect(clampDockSplit(0.5)).toBe(0.5);
    expect(clampSplitRatio(0.05)).toBe(0.2);
    expect(clampSplitRatio(0.95)).toBe(0.8);

    expect(clampDockHeight(0.01)).toBe(TOOLS_DOCK_HEIGHT_MIN);
    expect(clampDockHeight(0.99)).toBe(TOOLS_DOCK_HEIGHT_MAX);
    expect(clampDockHeight(Number.NaN)).toBe(TOOLS_DOCK_HEIGHT_DEFAULT);
    expect(defaultDockHeight(1280)).toBe(TOOLS_DOCK_HEIGHT_DEFAULT);
    expect(defaultDockHeight(390)).toBe(TOOLS_DOCK_HEIGHT_DEFAULT_MOBILE);
  });

  it("persists the last dock mode and height", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };
    expect(readToolsDockMode(storage)).toBe("logs");
    writeToolsDockMode("both", storage);
    expect(readToolsDockMode(storage)).toBe("both");
    writeToolsDockHeight(0.9, storage);
    expect(readToolsDockHeight(storage)).toBe(TOOLS_DOCK_HEIGHT_MAX);

    const session = {
      store: new Map<string, string>(),
      getItem(key: string) {
        return this.store.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        this.store.set(key, value);
      },
      removeItem(key: string) {
        this.store.delete(key);
      },
    };
    writePendingToolsDock("console", session);
    expect(peekPendingToolsDock(session)).toBe("console");
    expect(consumePendingToolsDock(session)).toBe("console");
    expect(peekPendingToolsDock(session)).toBeNull();
  });

  it("opens the dock from Fleet Console, redirects old routes, and exposes the split drawer UI", async () => {
    const drawer = await readFile(path.join(root, "client/src/components/LogDrawer.tsx"), "utf8");
    const fleet = await readFile(path.join(root, "client/src/pages/FleetPage.tsx"), "utf8");
    const app = await readFile(path.join(root, "client/src/App.tsx"), "utf8");
    const redirect = await readFile(path.join(root, "client/src/components/ToolsDockRedirect.tsx"), "utf8");

    expect(drawer).toContain('aria-label="Toggle Console & Live Logs"');
    expect(drawer).toContain('title="Toggle Console & Live Logs"');
    expect(drawer).toContain("TOOLS_DOCK_MODES");
    expect(drawer).toContain("item.label");
    expect(drawer).toContain("Close");
    expect(drawer).not.toContain("Open page");
    expect(drawer).toContain("side-split-handle");
    expect(drawer).toContain("TOOLS_DOCK_SPLIT_DEFAULT");
    expect(drawer).toContain("tools-dock-resize");
    expect(drawer).toContain("<TerminalPane host={selected} fill />");
    expect(drawer).not.toContain("friend PC");

    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(css).toContain(".sidebar-collapsed .log-drawer");
    expect(css).toContain("left: 16px");

    expect(fleet).toContain('openDock("console")');
    expect(fleet).not.toContain('to={withHostParam("/console"');

    expect(app).toContain('<ToolsDockRedirect mode="console" />');
    expect(app).toContain('<ToolsDockRedirect mode="logs" />');
    expect(redirect).toContain('pathname: "/"');
    expect(redirect).toContain("openDock(mode)");
  });
});
