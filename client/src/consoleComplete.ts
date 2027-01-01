export const COMMON_WINDOWS_COMMANDS = [
  "arp",
  "cd",
  "chdir",
  "chkdsk",
  "cls",
  "cmd",
  "copy",
  "del",
  "dir",
  "diskpart",
  "driverquery",
  "echo",
  "exit",
  "find",
  "findstr",
  "getmac",
  "gpresult",
  "help",
  "hostname",
  "ipconfig",
  "md",
  "mkdir",
  "more",
  "move",
  "net",
  "netstat",
  "netsh",
  "nslookup",
  "path",
  "ping",
  "powershell",
  "pwsh",
  "rd",
  "reg",
  "ren",
  "rename",
  "robocopy",
  "route",
  "sc",
  "schtasks",
  "set",
  "sfc",
  "shutdown",
  "systeminfo",
  "taskkill",
  "tasklist",
  "tracert",
  "tree",
  "type",
  "ver",
  "whoami",
  "wmic",
];

export const TASKKILL_FLAGS = ["/F", "/IM", "/PID", "/T"];

export interface ProcessCompletionRow {
  pid: number;
  name: string;
}

export interface ConsoleCompleteState {
  line: string;
  history: string[];
  ghost: string;
  cycleKey: string;
  cycleIndex: number;
  cyclePrefix: string;
  hint: string;
  processes: ProcessCompletionRow[];
}

export interface ConsoleKeyResult {
  send: string;
  state: ConsoleCompleteState;
  preventRemote: boolean;
  needProcesses: boolean;
  replaceFrom: number;
  replaceWith: string;
}

export function emptyConsoleCompleteState(history: string[] = []): ConsoleCompleteState {
  return { line: "", history: [...history], ghost: "", cycleKey: "", cycleIndex: -1, cyclePrefix: "", hint: "", processes: [] };
}

export function uniqueImageNames(processes: ProcessCompletionRow[]): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const row of processes) {
    const name = row.name.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return names.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

export function pidCompletionLabels(processes: ProcessCompletionRow[]): Array<{ pid: string; label: string }> {
  const seen = new Set<number>();
  const rows: Array<{ pid: string; label: string }> = [];
  for (const row of processes) {
    if (!Number.isFinite(row.pid) || seen.has(row.pid)) continue;
    seen.add(row.pid);
    const name = row.name.trim() || "unknown";
    rows.push({ pid: String(row.pid), label: `${row.pid} ${name}` });
  }
  return rows.sort((a, b) => Number(a.pid) - Number(b.pid));
}

function lastToken(line: string): { token: string; start: number } {
  const match = line.match(/(\S*)$/);
  const token = match?.[1] ?? "";
  return { token, start: line.length - token.length };
}

function commandName(line: string): string {
  return (line.trimStart().split(/\s+/)[0] ?? "").toLowerCase();
}

function previousToken(line: string): string {
  const parts = line.trimEnd().split(/\s+/);
  if (/\s$/.test(line)) return (parts.at(-1) ?? "").toUpperCase();
  return (parts.at(-2) ?? "").toUpperCase();
}

export function ghostSuffix(line: string, history: string[], commands: string[] = COMMON_WINDOWS_COMMANDS): string {
  if (!line || /\s$/.test(line)) return "";
  const needle = line.toLowerCase();
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const item = history[i] ?? "";
    if (item.length > line.length && item.toLowerCase().startsWith(needle)) return item.slice(line.length);
  }
  const token = lastToken(line);
  if (token.start > 0) return "";
  for (const command of commands) {
    if (command.length > line.length && command.toLowerCase().startsWith(needle)) return command.slice(line.length);
  }
  return "";
}

export function taskkillTabCandidates(line: string, processes: ProcessCompletionRow[]): { kind: "flag" | "im" | "pid" | ""; values: string[]; labels: string[] } {
  if (commandName(line) !== "taskkill") return { kind: "", values: [], labels: [] };
  const prev = previousToken(line);
  const { token } = lastToken(line);
  const prefix = token.toLowerCase();
  if (prev === "/IM") {
    const names = uniqueImageNames(processes).filter((name) => name.toLowerCase().startsWith(prefix));
    return { kind: "im", values: names, labels: names };
  }
  if (prev === "/PID") {
    const rows = pidCompletionLabels(processes).filter((row) => row.pid.startsWith(token));
    return { kind: "pid", values: rows.map((row) => row.pid), labels: rows.map((row) => row.label) };
  }
  if (token.startsWith("/") || token === "") {
    const flags = TASKKILL_FLAGS.filter((flag) => flag.toLowerCase().startsWith(prefix || "/"));
    return { kind: "flag", values: flags, labels: flags };
  }
  return { kind: "", values: [], labels: [] };
}

function withGhost(state: ConsoleCompleteState): ConsoleCompleteState {
  return { ...state, ghost: ghostSuffix(state.line, state.history), cycleKey: "", cycleIndex: -1, cyclePrefix: "", hint: "" };
}

function applyText(state: ConsoleCompleteState, text: string): ConsoleCompleteState {
  let line = state.line;
  let history = state.history;
  for (const char of text) {
    if (char === "\r" || char === "\n") {
      const command = line.trim();
      if (command) history = [...history.filter((item) => item !== command), command].slice(-80);
      line = "";
      continue;
    }
    if (char === "\u007f" || char === "\b") {
      line = line.slice(0, -1);
      continue;
    }
    if (char === "\u0003" || char === "\u0015") {
      line = "";
      continue;
    }
    if (char >= " ") line += char;
  }
  return withGhost({ ...state, line, history });
}

export function noteRemoteData(state: ConsoleCompleteState, data: string): ConsoleCompleteState {
  if (data.includes("\r") || data.includes("\n")) {
    return withGhost({ ...state, line: "" });
  }
  return state;
}

export function handleConsoleKey(state: ConsoleCompleteState, data: string): ConsoleKeyResult {
  const accept = data === "\t" || data === "\x1b[C";
  if (accept && state.ghost && data === "\x1b[C") {
    const next = withGhost({ ...state, line: state.line + state.ghost });
    return { send: state.ghost, state: next, preventRemote: true, needProcesses: false, replaceFrom: 0, replaceWith: "" };
  }
  if (data === "\t") {
    if (state.ghost && commandName(state.line) !== "taskkill") {
      const next = withGhost({ ...state, line: state.line + state.ghost });
      return { send: state.ghost, state: next, preventRemote: true, needProcesses: false, replaceFrom: 0, replaceWith: "" };
    }
    const cycling = state.cycleKey !== "" && state.cycleIndex >= 0;
    const lookupLine = cycling ? state.line.slice(0, lastToken(state.line).start) + state.cyclePrefix : state.line;
    const candidates = taskkillTabCandidates(lookupLine, state.processes);
    if (candidates.kind === "im" || candidates.kind === "pid") {
      if (state.processes.length === 0) {
        return { send: "", state, preventRemote: true, needProcesses: true, replaceFrom: 0, replaceWith: "" };
      }
    }
    if (candidates.values.length > 0) {
      const prefix = cycling ? state.cyclePrefix : lastToken(state.line).token;
      const key = `${candidates.kind}:${lastToken(lookupLine).start}:${candidates.values.join("|")}`;
      const index = state.cycleKey === key ? (state.cycleIndex + 1) % candidates.values.length : 0;
      const value = candidates.values[index] ?? "";
      const token = lastToken(state.line);
      const nextLine = state.line.slice(0, token.start) + value;
      const hint = candidates.kind === "pid" ? (candidates.labels[index] ?? "").slice(value.length).trim() : "";
      const next = { ...state, line: nextLine, ghost: "", hint, cycleKey: key, cycleIndex: index, cyclePrefix: prefix };
      return {
        send: "",
        state: next,
        preventRemote: true,
        needProcesses: false,
        replaceFrom: token.token.length,
        replaceWith: value,
      };
    }
    if (state.ghost) {
      const next = withGhost({ ...state, line: state.line + state.ghost });
      return { send: state.ghost, state: next, preventRemote: true, needProcesses: false, replaceFrom: 0, replaceWith: "" };
    }
  }
  if (data === "\x1b[C" && !state.ghost) {
    return { send: data, state, preventRemote: false, needProcesses: false, replaceFrom: 0, replaceWith: "" };
  }
  if (data.length === 1 || data === "\x7f" || data === "\b" || data === "\r" || data === "\n" || data === "\x03" || data === "\x15") {
    return { send: data, state: applyText(state, data), preventRemote: false, needProcesses: false, replaceFrom: 0, replaceWith: "" };
  }
  return { send: data, state, preventRemote: false, needProcesses: false, replaceFrom: 0, replaceWith: "" };
}

export function applyProcessSnapshot(state: ConsoleCompleteState, processes: ProcessCompletionRow[]): ConsoleCompleteState {
  return { ...state, processes };
}

export function ghostPaint(ghost: string): string {
  if (!ghost) return "";
  return `\x1b[90m${ghost}\x1b[0m\x1b[${ghost.length}D`;
}

export function ghostErase(ghost: string): string {
  if (!ghost) return "";
  return `\x1b[${ghost.length}C${" ".repeat(ghost.length)}\x1b[${ghost.length}D`;
}

export function visibleGhost(state: ConsoleCompleteState): string {
  if (state.ghost) return state.ghost;
  if (state.hint) return ` ${state.hint}`;
  return "";
}

export function completionReplaceSequence(eraseCount: number, value: string): string {
  return `${"\x7f".repeat(Math.max(0, eraseCount))}${value}`;
}
