import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  isMobileHubTab,
  isMobileShellWidth,
  isMobileToolPath,
  jobStatusLabel,
  mobileConsoleModeFromLocation,
  mobileDrillHref,
  mobileFleetHref,
  mobileHubHref,
  mobileHubTabFromLocation,
  mobileScreenFromLocation,
  readMobileHubTab,
  shouldAutoWriteHostQuery,
  writeMobileHubTab,
} from "../client/src/mobileShell.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function memoryStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe("Concept C mobile fleet drill-down shell", () => {
  it("treats viewports under 768px as the mobile shell", () => {
    expect(isMobileShellWidth(390)).toBe(true);
    expect(isMobileShellWidth(767)).toBe(true);
    expect(isMobileShellWidth(768)).toBe(false);
    expect(isMobileShellWidth(1280)).toBe(false);
  });

  it("lands on the fleet list at / until a PC is drilled in with ?host=", () => {
    expect(mobileScreenFromLocation("/", "")).toBe("fleet");
    expect(mobileScreenFromLocation("/", "?tab=fixes")).toBe("hub");
    expect(mobileScreenFromLocation("/", "?host=ivan")).toBe("hub");
    expect(mobileScreenFromLocation("/desktop", "?host=ivan")).toBe("hub");
    expect(mobileScreenFromLocation("/files", "?host=ivan")).toBe("hub");
    expect(mobileFleetHref()).toBe("/");
  });

  it("does not auto-write ?host= on the mobile fleet list, and keeps desktop host sync", () => {
    expect(shouldAutoWriteHostQuery({ mobile: true, pathname: "/", queryHost: "" })).toBe(false);
    expect(shouldAutoWriteHostQuery({ mobile: true, pathname: "/", queryHost: "", queryTab: "console" })).toBe(true);
    expect(shouldAutoWriteHostQuery({ mobile: true, pathname: "/", queryHost: "ivan" })).toBe(true);
    expect(shouldAutoWriteHostQuery({ mobile: true, pathname: "/files", queryHost: "" })).toBe(true);
    expect(shouldAutoWriteHostQuery({ mobile: false, pathname: "/", queryHost: "" })).toBe(true);
  });

  it("defaults drill-down to Fixes and remembers the last mobile tab", () => {
    const storage = memoryStorage();
    expect(readMobileHubTab(storage)).toBe("fixes");
    writeMobileHubTab("console", storage);
    expect(readMobileHubTab(storage)).toBe("console");
    expect(isMobileHubTab("fixes")).toBe(true);
    expect(isMobileHubTab("desktop")).toBe(true);
    expect(mobileDrillHref("ivan", "fixes")).toBe("/?host=ivan&tab=fixes");
    expect(mobileHubHref("ivan", "desktop")).toBe("/desktop?host=ivan");
    expect(mobileHubHref("ivan", "console")).toBe("/?host=ivan&tab=console");
    expect(mobileHubTabFromLocation("/", "?host=ivan", "fixes")).toBe("fixes");
    expect(mobileHubTabFromLocation("/", "?host=ivan&tab=tools", "fixes")).toBe("tools");
    expect(mobileHubTabFromLocation("/desktop", "?host=ivan", "fixes")).toBe("desktop");
    expect(mobileHubTabFromLocation("/console", "?host=ivan", "fixes")).toBe("console");
    expect(mobileHubTabFromLocation("/files", "?host=ivan", "fixes")).toBe("tools");
    expect(isMobileToolPath("/settings")).toBe(true);
    expect(mobileConsoleModeFromLocation("/logs", "", "console")).toBe("logs");
    expect(mobileConsoleModeFromLocation("/", "?tab=console&consoleMode=both", "console")).toBe("both");
    expect(jobStatusLabel("running")).toBe("Running");
    expect(jobStatusLabel("succeeded")).toBe("Succeeded");
    expect(jobStatusLabel("failed")).toBe("Failed");
  });

  it("keeps desktop chrome in Layout and mounts a dedicated mobile shell under 768px", async () => {
    const layout = await readFile(path.join(root, "client/src/components/Layout.tsx"), "utf8");
    const fleet = await readFile(path.join(root, "client/src/pages/FleetPage.tsx"), "utf8");
    const shell = await readFile(path.join(root, "client/src/components/mobile/MobileShell.tsx"), "utf8");
    const hub = await readFile(path.join(root, "client/src/components/mobile/MobileHubScreen.tsx"), "utf8");
    const mobileFleet = await readFile(path.join(root, "client/src/components/mobile/MobileFleetScreen.tsx"), "utf8");
    const fixes = await readFile(path.join(root, "client/src/components/mobile/MobileFixesTab.tsx"), "utf8");
    const desktop = await readFile(path.join(root, "client/src/components/mobile/MobileDesktopTab.tsx"), "utf8");
    const tools = await readFile(path.join(root, "client/src/components/mobile/MobileToolsTab.tsx"), "utf8");
    const archives = await readFile(path.join(root, "client/src/pages/ArchivesPage.tsx"), "utf8");
    const processes = await readFile(path.join(root, "client/src/pages/ProcessesPage.tsx"), "utf8");
    const files = await readFile(path.join(root, "client/src/pages/FilesPage.tsx"), "utf8");
    const settings = await readFile(path.join(root, "client/src/pages/SettingsPage.tsx"), "utf8");
    const consoleTab = await readFile(path.join(root, "client/src/components/mobile/MobileConsoleTab.tsx"), "utf8");
    const terminal = await readFile(path.join(root, "client/src/components/TerminalPane.tsx"), "utf8");
    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");

    expect(layout).toContain("useMobileShell");
    expect(layout).toContain("<MobileShell");
    expect(layout).toContain("Hide Sidebar");
    expect(layout).toContain("<DesktopPage persist />");
    expect(layout).toContain("DesktopMiniPlayer");
    expect(layout).toContain("theater-exit");
    expect(fleet).toContain("Selected PC Action Bar");
    expect(fleet).toContain("Grab Screenshot");
    expect(fleet).toContain("Last Capture / Compare");

    expect(shell).toContain("MobileFleetScreen");
    expect(shell).toContain("MobileHubScreen");
    expect(mobileFleet).toContain("DarkHelpDesk");
    expect(mobileFleet).toContain("online");
    expect(mobileFleet).toContain("Add PC");
    expect(mobileFleet).toContain("via Direct");
    expect(hub).toContain("< Fleet");
    expect(hub).toContain("Fixes");
    expect(hub).toContain("Desktop");
    expect(hub).toContain("Console");
    expect(hub).toContain("Tools");
    expect(hub).toContain("< Tools");
    expect(hub).toContain("desktopKept");
    expect(hub).toContain("tab === \"desktop\" && !toolPage");
    expect(fixes).toContain("Silent Scan");
    expect(fixes).toContain("Silent Fix");
    expect(fixes).toContain("Visible Fix");
    expect(fixes).toContain("Custom PowerShell");
    expect(fixes.indexOf("<MobileOutputBox")).toBeLessThan(fixes.indexOf('id="mobile-fix-presets"'));
    expect(desktop).toContain("persist");
    expect(desktop).toContain("mobile");
    expect(desktop).toContain("<DesktopPage");
    expect(desktop).toContain("<MobileTrackpadDeck");
    expect(desktop).toContain('style={{ display: active ? undefined : "none" }}');
    expect(desktop).not.toContain("Grab Screenshot");
    expect(archives).toContain("Grab Screenshot");
    expect(archives).toContain("Last Capture / Compare");
    expect(archives).toContain("md:hidden");
    expect(tools).toContain("PC Tools");
    expect(tools).toContain("Low-Data ON");
    expect(tools).toContain("Files (SFTP)");
    expect(tools).toContain("Clear Cache");
    expect(tools).toContain("col-span-2");
    expect(tools).toContain("WebRTC cache cleared.");
    expect(mobileFleet).toContain("mobile-sheet");
    expect(mobileFleet).toContain("ZeroTier members");
    expect(processes).toContain("md:hidden");
    expect(processes).toContain("md:min-h-[calc(100vh-8rem)]");
    expect(files).toContain("Upload");
    expect(files).toContain('type="file"');
    expect(files).toContain("min-w-0 truncate");
    expect(consoleTab).toContain("hideRunThisButton");
    expect(terminal).toContain("hideRunThisButton");
    expect(terminal).toContain("window.innerWidth < 768 ? 11 : 13");
    expect(terminal).toContain("w-full max-w-full");
    expect(settings).toContain("hidden p-4 md:block");
    expect(css).toContain(".mobile-bottom-nav");
    expect(css).toContain("env(safe-area-inset-bottom)");
    expect(css).toContain(".log-fab");
    expect(css).toContain("@layer components");
    expect(css).toContain(".mobile-desktop-tab.hidden");
    expect(css).toContain("font-size: 16px");
    expect(css).toContain("overscroll-behavior: none");
    expect(css).toContain("grid-template-columns: repeat(4, minmax(0, 1fr))");
    expect(css).toContain("width: fit-content");
    expect(css).toContain("85dvh");
    expect(css).not.toContain(".mobile-desktop-embed {\n  flex: 0 0 auto;\n  max-height: 46vh;");

    for (const source of [layout, fleet, shell, hub, mobileFleet, fixes, desktop, tools, archives]) {
      expect(source).not.toContain("friend PC");
    }
  });
});
