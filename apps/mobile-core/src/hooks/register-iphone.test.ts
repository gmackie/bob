import { expect, it, vi } from "vitest";
import { registerIPhone } from "./register-iphone";

const signal = new AbortController().signal;

it("registers an Apple sandbox token for Gmacko Dev without assigning an account", async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({ data: { device: { active: true } } }),
  );
  await registerIPhone("pfpr_fixture", "abcd", signal, send);
  const [url, options] = send.mock.calls[0]!;
  expect(url).toBe("https://preflight.forgegraf.com/api/preflight/v1/apps/pfapp_gmacko_core_mobile/push/devices");
  expect(JSON.parse(String(options?.body))).toEqual({
    token: "abcd", tokenType: "apns", platform: "ios",
    bundleId: "io.gmac.gmacko.dev", apnsEnvironment: "sandbox",
  });
});

it("rejects send keys and inactive registrations", async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({data:{device:{active:false}}}));
  await expect(registerIPhone("pfps_fixture", "abcd", signal, send)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  await expect(registerIPhone("pfpr_fixture", "abcd", signal, send)).rejects.toThrow();
});

it("registers TestFlight devices with the production app and APNs environment", async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({ data: { device: { active: true } } }),
  );
  await registerIPhone("pfpr_fixture", "abcd", signal, send, "io.gmac.gmacko");
  const [url, options] = send.mock.calls[0]!;
  expect(url).toBe("https://preflight.forgegraf.com/api/preflight/v1/apps/pfapp_gmacko/push/devices");
  expect(JSON.parse(String(options?.body))).toMatchObject({
    bundleId: "io.gmac.gmacko", apnsEnvironment: "production",
  });
});
