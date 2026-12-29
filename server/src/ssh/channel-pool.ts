import { AsyncLocalStorage } from "node:async_hooks";

export type SshLane = "normal" | "priority";

export const SSH_NORMAL_SLOTS = 2;
export const SSH_PRIORITY_SLOTS = 2;
export const SSH_MAX_HOST_CHANNELS = SSH_NORMAL_SLOTS + SSH_PRIORITY_SLOTS;

export interface SshChannelContext {
  hostId: string;
  lane: SshLane;
  pool: HostChannelPool;
}

export const sshChannelContext = new AsyncLocalStorage<SshChannelContext>();

interface ConnBinding {
  hostId: string;
  lane: SshLane;
  pool: HostChannelPool;
}

interface Waiter {
  lane: SshLane;
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
}

interface HostSlots {
  normal: number;
  priority: number;
  waiters: Waiter[];
}

const connBindings = new WeakMap<object, ConnBinding>();

export function bindSshConnection(conn: object, binding: ConnBinding): void {
  connBindings.set(conn, binding);
}

export function unbindSshConnection(conn: object): void {
  connBindings.delete(conn);
}

export function sshConnectionBinding(conn: object): ConnBinding | undefined {
  return connBindings.get(conn);
}

/**
 * Per-host SSH channel limiter. Routine polls share 2 normal slots; WebRTC,
 * Console, user actions, and the orphan reaper use 2 reserved priority slots.
 * Total concurrent channels stay at 4, well under OpenSSH MaxSessions 10.
 */
export class HostChannelPool {
  private readonly hosts = new Map<string, HostSlots>();
  private closed = false;

  snapshot(hostId: string): { normal: number; priority: number; waiting: number } {
    const slots = this.hosts.get(hostId);
    return {
      normal: slots?.normal ?? 0,
      priority: slots?.priority ?? 0,
      waiting: slots?.waiters.length ?? 0,
    };
  }

  acquire(hostId: string, lane: SshLane): Promise<() => void> {
    if (this.closed) {
      return Promise.reject(new Error("SSH channel pool is closed"));
    }
    const slots = this.slots(hostId);
    if (this.tryTake(slots, lane)) {
      return Promise.resolve(this.releaser(hostId, lane));
    }
    return new Promise((resolve, reject) => {
      slots.waiters.push({ lane, resolve, reject });
    });
  }

  close(): void {
    this.closed = true;
    for (const slots of this.hosts.values()) {
      for (const waiter of slots.waiters) {
        waiter.reject(new Error("SSH channel pool is closed"));
      }
      slots.waiters = [];
    }
    this.hosts.clear();
  }

  private slots(hostId: string): HostSlots {
    let slots = this.hosts.get(hostId);
    if (!slots) {
      slots = { normal: 0, priority: 0, waiters: [] };
      this.hosts.set(hostId, slots);
    }
    return slots;
  }

  private tryTake(slots: HostSlots, lane: SshLane): boolean {
    if (lane === "priority") {
      if (slots.priority >= SSH_PRIORITY_SLOTS) return false;
      slots.priority += 1;
      return true;
    }
    if (slots.normal >= SSH_NORMAL_SLOTS) return false;
    slots.normal += 1;
    return true;
  }

  private releaser(hostId: string, lane: SshLane): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const slots = this.hosts.get(hostId);
      if (!slots) return;
      if (lane === "priority") slots.priority = Math.max(0, slots.priority - 1);
      else slots.normal = Math.max(0, slots.normal - 1);
      this.drain(hostId, slots);
    };
  }

  private drain(hostId: string, slots: HostSlots): void {
    const remaining: Waiter[] = [];
    for (const waiter of slots.waiters) {
      if (this.tryTake(slots, waiter.lane)) {
        waiter.resolve(this.releaser(hostId, waiter.lane));
      } else {
        remaining.push(waiter);
      }
    }
    slots.waiters = remaining;
    if (slots.normal === 0 && slots.priority === 0 && slots.waiters.length === 0) {
      this.hosts.delete(hostId);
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
  const hostId = ctx?.hostId ?? binding?.hostId;
  if (!pool || !hostId) return fn();
  const lane = laneOverride ?? ctx?.lane ?? binding?.lane ?? "normal";
  const release = await pool.acquire(hostId, lane);
  try {
    return await fn();
  } finally {
    release();
  }
}
