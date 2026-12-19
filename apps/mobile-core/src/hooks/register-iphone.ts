const endpoint =
  "https://preflight.forgegraf.com/api/preflight/v1/apps/pfapp_gmacko_core_mobile/push/devices";

export async function registerIPhone(
  key: string,
  token: unknown,
  signal: AbortSignal,
  send: typeof fetch = fetch,
): Promise<void> {
  if (!key.startsWith("pfpr_") || typeof token !== "string" || !/^[a-f0-9]+$/i.test(token)) {
    throw new Error("Invalid iOS registration settings");
  }
  const result = await send(endpoint, {
    method: "POST",
    signal,
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify({
      token, tokenType: "apns", platform: "ios", apnsEnvironment: "sandbox",
      bundleId: "io.gmac.gmacko.dev",
    }),
  });
  if (!result.ok || !(await result.json()).data?.device?.active) {
    throw new Error("iOS registration failed");
  }
}
