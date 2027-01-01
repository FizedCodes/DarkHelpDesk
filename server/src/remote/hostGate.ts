/** Deduplicate in-flight async work per host so later callers share the first result. */
export function createHostPromiseGate<T>() {
  const inflight = new Map<string, Promise<T>>();
  return {
    run(hostId: string, work: () => Promise<T>): Promise<T> {
      const existing = inflight.get(hostId);
      if (existing) return existing;
      const pending = work().finally(() => {
        if (inflight.get(hostId) === pending) inflight.delete(hostId);
      });
      inflight.set(hostId, pending);
      return pending;
    },
    pending(hostId: string): Promise<T> | undefined {
      return inflight.get(hostId);
    },
  };
}
