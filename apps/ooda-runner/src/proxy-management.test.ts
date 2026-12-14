import { describe, expect, it } from "vitest";

import { describeManagementStatus, managementFetch, managementUrl, MANAGEMENT_PATHS } from "./proxy-management";

// CLIProxyAPI retires its v0 management API on 2027-01-01. Every management
// call Bob makes is built here, on v8, so these pin the exact routes.

describe("managementUrl", () => {
  it("builds v8 routes under the proxy origin, whatever the trailing slashes", () => {
    expect(managementUrl("http://proxy.internal:8317/", MANAGEMENT_PATHS.credentials)).toBe(
      "http://proxy.internal:8317/v8/management/credentials",
    );
    expect(managementUrl("http://proxy.internal:8317", MANAGEMENT_PATHS.credentialsRefresh)).toBe(
      "http://proxy.internal:8317/v8/management/credentials/refresh",
    );
    expect(managementUrl("http://proxy.internal:8317", MANAGEMENT_PATHS.credentialsStatus)).toBe(
      "http://proxy.internal:8317/v8/management/credentials/status",
    );
  });

  it("encodes query values and drops undefined ones", () => {
    expect(managementUrl("http://p", MANAGEMENT_PATHS.usageQueue, { count: 500, skip: undefined })).toBe(
      "http://p/v8/management/observability/usage/queue?count=500",
    );
    expect(managementUrl("http://p", "/oauth/status", { state: "a b&c" })).toBe(
      "http://p/v8/management/oauth/status?state=a+b%26c",
    );
  });
});

describe("managementFetch", () => {
  it("sends the management key as a bearer token and JSON bodies with a content type", async () => {
    const seen: Request[] = [];
    await managementFetch({
      baseUrl: "http://p",
      managementKey: "mgmt",
      method: "PATCH",
      path: MANAGEMENT_PATHS.credentialsStatus,
      body: { name: "a.json", disabled: true },
      fetch: async (target, init) => {
        seen.push(new Request(target, init));
        return new Response("{}");
      },
    });
    expect(seen[0]!.method).toBe("PATCH");
    expect(seen[0]!.url).toBe("http://p/v8/management/credentials/status");
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer mgmt");
    expect(seen[0]!.headers.get("content-type")).toBe("application/json");
    expect(await seen[0]!.json()).toEqual({ name: "a.json", disabled: true });
  });

  it("sends no body or content type on a GET", async () => {
    const seen: Request[] = [];
    await managementFetch({
      baseUrl: "http://p",
      managementKey: "mgmt",
      path: MANAGEMENT_PATHS.credentials,
      fetch: async (target, init) => {
        seen.push(new Request(target, init));
        return new Response("{}");
      },
    });
    expect(seen[0]!.method).toBe("GET");
    expect(seen[0]!.headers.get("content-type")).toBeNull();
  });
});

describe("describeManagementStatus", () => {
  it("names a proxy without the v8 API as too old", () => {
    expect(describeManagementStatus(404)).toMatch(/predates the v8 management API/);
  });

  it("names a rejected key without echoing it", () => {
    expect(describeManagementStatus(401)).toBe("the proxy rejected the management key (HTTP 401)");
  });

  it("falls back to the status for anything else", () => {
    expect(describeManagementStatus(500)).toBe("management API answered HTTP 500");
  });
});
