import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { LAB_FORWARD_PREFIX, protocolsOf, type PortForwardRule } from "./schema.js";

const execFileAsync = promisify(execFile);

export interface LabForwardApplyResult {
  applied: boolean;
  container: string;
  detail: string;
}

export interface LabForwardApplier {
  apply(forwards: PortForwardRule[]): Promise<LabForwardApplyResult>;
}

export function labForwardCommands(forwards: PortForwardRule[]): string[] {
  const enabled = forwards.filter((item) => item.enabled);
  const commands = [
    `iptables -t nat -S | awk '/${LAB_FORWARD_PREFIX}/ {print}' | sed 's/^-A/-D/' | while read -r rule; do iptables -t nat $rule; done`,
    `iptables -S | awk '/${LAB_FORWARD_PREFIX}/ {print}' | sed 's/^-A/-D/' | while read -r rule; do iptables $rule; done`,
  ];
  for (const rule of enabled) {
    for (const proto of protocolsOf(rule.protocol)) {
      const comment = `${LAB_FORWARD_PREFIX}${rule.id}-${proto}-${rule.port}`;
      const p = proto.toLowerCase();
      commands.push(
        `iptables -t nat -A PREROUTING -p ${p} --dport ${rule.port} -m comment --comment ${comment} -j DNAT --to-destination ${rule.targetHost}:${rule.targetPort}`,
      );
      commands.push(`iptables -A FORWARD -p ${p} --dport ${rule.targetPort} -m comment --comment ${comment} -j ACCEPT`);
    }
  }
  return commands;
}

export class MemoryForwardApplier implements LabForwardApplier {
  last: PortForwardRule[] = [];
  failNext = false;

  async apply(forwards: PortForwardRule[]): Promise<LabForwardApplyResult> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("Simulated Lab forward apply failure");
    }
    this.last = forwards.map((item) => ({ ...item }));
    return { applied: true, container: "memory", detail: `Applied ${forwards.filter((item) => item.enabled).length} forward(s)` };
  }
}

export class DockerForwardApplier implements LabForwardApplier {
  constructor(private readonly container: string) {}

  async apply(forwards: PortForwardRule[]): Promise<LabForwardApplyResult> {
    const commands = labForwardCommands(forwards);
    try {
      await execFileAsync("docker", ["inspect", this.container], { timeout: 8000 });
    } catch {
      throw new Error(`Lab ZeroTier container ${this.container} is not available`);
    }
    for (const command of commands) {
      await execFileAsync("docker", ["exec", this.container, "sh", "-c", command], { timeout: 15000 });
    }
    return {
      applied: true,
      container: this.container,
      detail: `Updated ${forwards.filter((item) => item.enabled).length} Lab port forward(s) on ${this.container}`,
    };
  }
}

export class LabForwardManager {
  constructor(
    private readonly applier: LabForwardApplier,
    private readonly container: string,
  ) {}

  async apply(forwards: PortForwardRule[]): Promise<LabForwardApplyResult> {
    return this.applier.apply(forwards);
  }

  containerName(): string {
    return this.container;
  }
}
