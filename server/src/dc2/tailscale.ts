export interface TailscaleKeyResult {
  key: string;
  expiresAt: string | null;
}

/** Mint a one-time, pre-authorized, short-expiry Tailscale auth key. Never reusable. */
export async function mintTailscaleAuthKey(
  apiToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<TailscaleKeyResult> {
  const token = apiToken.trim();
  if (!token) {
    throw Object.assign(new Error("Tailscale API token is not configured"), { status: 400 });
  }
  const response = await fetchImpl("https://api.tailscale.com/api/v2/tailnet/-/keys", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      capabilities: {
        devices: {
          create: {
            reusable: false,
            ephemeral: false,
            preauthorized: true,
          },
        },
      },
      expirySeconds: 3600,
      description: "DHD Connectivity Agent one-time join",
    }),
  });
  if (!response.ok) {
    throw Object.assign(new Error("Unable to mint a one-time Tailscale auth key"), { status: 502 });
  }
  const body = (await response.json()) as { key?: string; expires?: string };
  if (!body.key) {
    throw Object.assign(new Error("Tailscale API did not return an auth key"), { status: 502 });
  }
  return { key: body.key, expiresAt: body.expires ?? null };
}

export async function authorizeZeroTierMember(
  networkId: string,
  nodeId: string,
  apiToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const response = await fetchImpl(
    `https://api.zerotier.com/api/v1/network/${encodeURIComponent(networkId)}/member/${encodeURIComponent(nodeId)}`,
    {
      method: "POST",
      headers: {
        Authorization: `bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ config: { authorized: true } }),
    },
  );
  if (!response.ok) {
    throw Object.assign(new Error("Unable to authorize the ZeroTier member"), { status: 502 });
  }
}
