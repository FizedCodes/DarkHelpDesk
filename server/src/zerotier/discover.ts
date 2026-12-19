import { ZEROTIER_IP_RE } from "../hosts/schema.js";

export interface ZeroTierMember {
  nodeId: string;
  name: string;
  authorized: boolean;
  ipAssignments: string[];
  zerotierIp: string | null;
  online: boolean;
}

export interface ZeroTierDiscovery {
  networkId: string;
  members: ZeroTierMember[];
}

const DEFAULT_API = "https://api.zerotier.com/api/v1";

export async function fetchZeroTierMembers(
  networkId: string,
  apiToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ZeroTierDiscovery> {
  const id = networkId.trim();
  const token = apiToken.trim();
  if (!id) {
    throw Object.assign(new Error("ZeroTier network ID is required"), { status: 400 });
  }
  if (!token) {
    throw Object.assign(new Error("ZeroTier API token is required"), { status: 400 });
  }

  const url = `${DEFAULT_API}/network/${encodeURIComponent(id)}/member`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: {
        Authorization: `bearer ${token}`,
        Accept: "application/json",
      },
    });
  } catch (err) {
    throw Object.assign(new Error(`ZeroTier API request failed: ${err instanceof Error ? err.message : String(err)}`), {
      status: 502,
    });
  }

  if (response.status === 401 || response.status === 403) {
    throw Object.assign(new Error("ZeroTier API token was rejected"), { status: 401 });
  }
  if (!response.ok) {
    throw Object.assign(new Error(`ZeroTier API returned HTTP ${response.status}`), { status: 502 });
  }

  const payload = (await response.json()) as unknown;
  const rows = Array.isArray(payload) ? payload : [];
  return {
    networkId: id,
    members: rows.map(parseMember).filter((member) => member.authorized),
  };
}

function parseMember(raw: unknown): ZeroTierMember {
  const row = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const config = row.config && typeof row.config === "object" ? (row.config as Record<string, unknown>) : {};
  const assignments = Array.isArray(config.ipAssignments)
    ? config.ipAssignments.filter((value): value is string => typeof value === "string")
    : [];
  const zerotierIp = assignments.find((ip) => ZEROTIER_IP_RE.test(ip)) ?? null;
  const nodeId = typeof row.nodeId === "string" ? row.nodeId : typeof row.address === "string" ? row.address : "";
  const name =
    (typeof row.name === "string" && row.name.trim()) ||
    (typeof row.description === "string" && row.description.trim()) ||
    nodeId ||
    "ZeroTier member";
  return {
    nodeId,
    name,
    authorized: config.authorized === true,
    ipAssignments: assignments,
    zerotierIp,
    online: row.online === true || (typeof row.lastOnline === "number" && Date.now() - row.lastOnline < 120_000),
  };
}
