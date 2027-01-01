import { AsyncLocalStorage } from "node:async_hooks";

export type SshLane = "normal" | "priority" | "quick" | "recovery" | "long";

/** Quick commands: stats, process list, file listing. */
export const SSH_QUICK_SLOTS = 2;
/** Always reserved for recovery, reaper, and remote process-tree kill. */
export const SSH_RECOVERY_SLOTS = 1;
/** Long-lived sessions: WebRTC/VNC forwards, console shell, tunnels, file transfers. */
export const SSH_LONG_SLOTS = 5;
export const SSH_MAX_CONN_CHANNELS = SSH_QUICK_SLOTS + SSH_RECOVERY_SLOTS + SSH_LONG_SLOTS;
/** Stay under OpenSSH MaxSessions 10. */
export const SSH_MAX_HOST_CHANNELS = SSH_MAX_CONN_CHANNELS;

/** @deprecated Use SSH_QUICK_SLOTS. Kept so older imports still type-check. */
export const SSH_NORMAL_SLOTS = SSH_QUICK_SLOTS;
/** @deprecated Priority work now uses long-lived or recovery slots. */
export const SSH_PRIORITY_SLOTS = SSH_LONG_SLOTS;

export const SSH_QUICK_WAIT_MS = 15_000;
export const SSH_LONG_WAIT_MS = 20_000;
export const SSH_RECOVERY_WAIT_MS = 15_000;

export interface SshChannelContext {
  hostId: string;
  connKey: string;
  lane: SshLane;
  pool: HostChannelPool;
  held?: number;
}

export const sshChannelContext = new AsyncLocalStorage<SshChannelContext>();

interface ConnBinding {
  hostId: string;
  connKey: string;
  lane: SshLane;
  pool: HostChannelPool;
}

interface Waiter {
  lane: "quick" | "recovery" | "long";
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

interface ConnSlots {
  quick: number;
  recovery: number;
  long: number;
  waiters: Waiter[];
}

const connBindings = new WeakMap<object, ConnBinding>();
let nextConnKey = 1;

export function nextSshConnKey(): string {
  const key = `ssh-${nextConnKey}`;
  nextConnKey += 1;
  return key;
}

export function bindSshConnection(conn: object, binding: Omit<ConnBinding, "connKey"> & { connKey?: string }): string {
  const connKey = binding.connKey ?? nextSshConnKey();
  connBindings.set(conn, { ...binding, connKey });
  return connKey;
}

export function unbindSshConnection(conn: object): void {
  connBindings.delete(conn);
}

export function sshConnectionBinding(conn: object): ConnBinding | undefined {
  return connBindings.get(conn);
}

export function normalizeLane(lane: SshLane | undefined): "quick" | "recovery" | "long" {
  if (lane === "recovery") return "recovery";
  if (lane === "long" || lane === "priority") return "long";
  return "quick";
}

export function waiterTimeoutMs(lane: SshLane | undefined): number {
  const normalized = normalizeLane(lane);
  if (normalized === "long") return SSH_LONG_WAIT_MS;
  if (normalized === "recovery") return SSH_RECOVERY_WAIT_MS;
  return SSH_QUICK_WAIT_MS;
}

export class ChannelWaitTimeoutError extends Error {
  constructor(lane: string, timeoutMs: number) {
    super(`Timed out after ${timeoutMs} ms waiting for a ${lane} SSH channel`);
    this.name = "ChannelWaitTimeoutError";
  }
}

/**
 * Per-SSH-connection channel limiter. Each connection gets 8 slots:
 * 2 quick, 1 recovery, 5 long-lived. Waiters time out instead of hanging.
 */
export class HostChannelPool {
  private readonly conns = new Map<string, ConnSlots>();
  private closed = false;

  snapshot(connKey: string): { normal: number; priority: number; quick: number; recovery: number; long: number; waiting: number; total: number } {
    const slots = this.conns.get(connKey);
    const quick = slots?.quick ?? 0;
    const recovery = slots?.recovery ?? 0;
    const long = slots?.long ?? 0;
    return {
      normal: quick,
      priority: long + recovery,
      quick,
      recovery,
      long,
      waiting: slots?.waiters.length ?? 0,
      total: quick + recovery + long,
    };
  }

  acquire(connKey: string, lane: SshLane, timeoutMs = waiterTimeoutMs(lane)): Promise<() => void> {
    if (this.closed) {
      return Promise.reject(new Error("SSH channel pool is closed"));
    }
    const normalized = normalizeLane(lane);
    const slots = this.slots(connKey);
    if (this.tryTake(slots, normalized)) {
      return Promise.resolve(this.releaser(connKey, normalized));
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { lane: normalized, resolve, reject };
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          slots.waiters = slots.waiters.filter((item) => item !== waiter);
          reject(new ChannelWaitTimeoutError(normalized, timeoutMs));
        }, timeoutMs);
        waiter.timer.unref?.();
      }
      slots.waiters.push(waiter);
    });
  }

  hasCapacity(connKey: string, lane: SshLane): boolean {
    const slots = this.conns.get(connKey);
    if (!slots) return true;
    const normalized = normalizeLane(lane);
    if (normalized === "recovery") return slots.recovery < SSH_RECOVERY_SLOTS;
    if (normalized === "long") return slots.long < SSH_LONG_SLOTS;
    return slots.quick < SSH_QUICK_SLOTS;
  }

  used(connKey: string): number {
    return this.snapshot(connKey).total;
  }

  close(): void {
    this.closed = true;
    for (const slots of this.conns.values()) {
      for (const waiter of slots.waiters) {
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.reject(new Error("SSH channel pool is closed"));
      }
      slots.waiters = [];
    }
    this.conns.clear();
  }

  private slots(connKey: string): ConnSlots {
    let slots = this.conns.get(connKey);
    if (!slots) {
      slots = { quick: 0, recovery: 0, long: 0, waiters: [] };
      this.conns.set(connKey, slots);
    }
    return slots;
  }

  private tryTake(slots: ConnSlots, lane: "quick" | "recovery" | "long"): boolean {
    if (slots.quick + slots.recovery + slots.long >= SSH_MAX_CONN_CHANNELS) return false;
    if (lane === "recovery") {
      if (slots.recovery >= SSH_RECOVERY_SLOTS) return false;
      slots.recovery += 1;
      return true;
    }
    if (lane === "long") {
      if (slots.long >= SSH_LONG_SLOTS) return false;
      slots.long += 1;
      return true;
    }
    if (slots.quick >= SSH_QUICK_SLOTS) return false;
    slots.quick += 1;
    return true;
  }

  private releaser(connKey: string, lane: "quick" | "recovery" | "long"): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const slots = this.conns.get(connKey);
      if (!slots) return;
      if (lane === "recovery") slots.recovery = Math.max(0, slots.recovery - 1);
      else if (lane === "long") slots.long = Math.max(0, slots.long - 1);
      else slots.quick = Math.max(0, slots.quick - 1);
      this.drain(connKey, slots);
    };
  }

  private drain(connKey: string, slots: ConnSlots): void {
    const remaining: Waiter[] = [];
    for (const waiter of slots.waiters) {
      if (this.tryTake(slots, waiter.lane)) {
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.resolve(this.releaser(connKey, waiter.lane));
      } else {
        remaining.push(waiter);
      }
    }
    slots.waiters = remaining;
    if (slots.quick === 0 && slots.recovery === 0 && slots.long === 0 && slots.waiters.length === 0) {
      this.conns.delete(connKey);
    }
  }
}

export async function withChannelSlot<T>(
  conn: object,
  laneOverride: SshLane | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const ctx = sshChannelContext.getStore();
  const binding = connBindings.get(conn);
  const pool = ctx?.pool ?? binding?.pool;
  const connKey = ctx?.connKey ?? binding?.connKey;
  if (!pool || !connKey) return fn();
  if ((ctx?.held ?? 0) > 0 && normalizeLane(laneOverride ?? ctx?.lane) === normalizeLane(ctx?.lane)) {
    return fn();
  }
  const lane = laneOverride ?? ctx?.lane ?? binding?.lane ?? "quick";
  const release = await pool.acquire(connKey, lane);
  const nested: SshChannelContext | undefined = ctx
    ? { ...ctx, held: (ctx.held ?? 0) + 1, lane }
    : binding
      ? { hostId: binding.hostId, connKey, lane, pool, held: 1 }
      : undefined;
  try {
    if (nested) return await sshChannelContext.run(nested, fn);
    return await fn();
  } finally {
    release();
  }
}
