export type PushBundle = "io.gmac.gmacko.dev" | "io.gmac.gmacko";

export async function registerIPhone(
  key: string,
  token: unknown,
  signal: AbortSignal,
  send: typeof fetch = fetch,
  bundleId: PushBundle = "io.gmac.gmacko.dev",
): Promise<void> {
  if (!key.startsWith("pfpr_") || typeof token !== "string" || !/^[a-f0-9]+$/i.test(token)) {
    throw new Error("Invalid iOS registration settings");
  }
  const production = bundleId === "io.gmac.gmacko";
  const app = production ? "pfapp_gmacko" : "pfapp_gmacko_core_mobile";
  const endpoint = `https://preflight.forgegraf.com/api/preflight/v1/apps/${app}/push/devices`;
  const result = await send(endpoint, {
    method: "POST",
    signal,
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify({
      token, tokenType: "apns", platform: "ios", apnsEnvironment: production ? "production" : "sandbox",
      bundleId,
    }),
  });
  if (!result.ok || !(await result.json()).data?.device?.active) {
    throw new Error("iOS registration failed");
  }
}
