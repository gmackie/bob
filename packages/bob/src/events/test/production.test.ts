import { describe, expect, it } from "vitest";
import { dataflare, dataflareDetail, kvwn, kvwnDetail } from "../src/production.js";
import type { Binding } from "../src/source.js";

const destination: Binding = {
  tenantId: "gmackie",
  productId: "checkout",
  appIds: ["mono:checkout", "app:checkout-worker"],
  source: "dataflare",
  project: "checkout-web",
  environment: "production",
};

const timestamp = "2026-12-13T12:00:00.123Z";
const occurredAt = Date.parse(timestamp);

describe("Dataflare production observations", () => {
  const webhook = {
    id: "0193ab78-70c0-7baa-9472-32eb09f53a21",
    timestamp,
    event: "$pageview",
    url: "https://example.test/?user=private",
    user_id: "private",
    properties: { email: "private@example.test" },
    person: { name: "private" },
    flags: { private: "variant" },
  };

  it("takes the project and environment from the destination and drops personal fields", () => {
    expect(dataflare(destination, webhook)).toStrictEqual([{
      id: webhook.id,
      occurredAt,
      detail: { kind: "dataflare.activity", event: "$pageview" },
    }]);
  });

  it("preserves only structured fields on an issue alert", () => {
    const id = "alert-3ace9fc7b2df840d-spike-1797163200123";

    const properties = {
      alert: "spike", issue_id: "3ace9fc7b2df840d", release: "1.2.3", count: 7, minutes: 10,
      message: "private", link: "https://private", $alert_text: "private",
    };

    expect(dataflare(destination, { ...webhook, id, event: "$issue_alert", properties })).toStrictEqual([{
      id,
      occurredAt,
      detail: {
        kind: "dataflare.activity",
        event: "$issue_alert",
        alert: { type: "spike", issueId: properties.issue_id, count: 7, minutes: 10, release: "1.2.3" },
      },
    }]);

    const sanitized = dataflare(destination, {
      ...webhook, id, event: "$issue_alert", properties: { ...properties, release: "private@example.test" },
    })[0]!;

    expect(sanitized.detail.alert).toStrictEqual({
      type: "spike", issueId: properties.issue_id, count: 7, minutes: 10,
    });
  });

  it("preserves event IDs and client times in wire batches without forwarding arbitrary names or props", () => {
    const batch = {
      project: destination.project,
      sent_at: occurredAt + 5000,
      events: [
        { id: "a", event: "signup for private@example.test", ts: occurredAt, props: { token: "private" } },
        { id: "b", event: "$exception", ts: occurredAt + 1, props: { message: "private", stack: "private" } },
      ],
    };

    expect(dataflare(destination, batch)).toStrictEqual([
      { id: "a", occurredAt, detail: { kind: "dataflare.activity", event: "custom" } },
      { id: "b", occurredAt: occurredAt + 1, detail: { kind: "dataflare.activity", event: "$exception" } },
    ]);
  });

  it("rejects conflicting declarations even on one row of a batch", () => {
    const row = { id: "a", event: "$click", ts: occurredAt };
    const batch = { project: destination.project, events: [row] };
    expect(() => dataflare(destination, { ...webhook, tenantId: "other" })).toThrow();
    expect(() => dataflare(destination, { ...webhook, project: "other" })).toThrow();
    expect(() => dataflare(destination, { ...webhook, environment: "staging" })).toThrow();
    expect(() => dataflare(destination, { ...batch, project: "other" })).toThrow();
    expect(() => dataflare(destination, { ...batch, events: [row, { ...row, project: "other" }] })).toThrow();
  });

  it("rejects missing scope and invalid source data", () => {
    expect(() => dataflare({ ...destination, source: "kvwn" }, webhook)).toThrow();
    expect(() => dataflare({ ...destination, project: undefined }, webhook)).toThrow();
    expect(() => dataflare({ ...destination, environment: undefined }, webhook)).toThrow();
    expect(() => dataflare(destination, { ...webhook, timestamp: "2026-02-30T00:00:00Z" })).toThrow();
    expect(() => dataflare(destination, { ...webhook, id: "private@example.test" })).toThrow();
    expect(() => dataflare(destination, { ...webhook, id: "https://private" })).toThrow();
    expect(() => dataflare(destination, { ...webhook, event: "$issue_alert" })).toThrow();
    expect(() => dataflare(destination, { project: destination.project, events: [{ ...webhook, ts: -1 }] })).toThrow();
  });
});

describe("KVWN Station production observations", () => {
  const station: Binding = { ...destination, source: "kvwn" };

  const row = {
    project: station.project,
    projectId: 7,
    eventId: "1234567890abcdef1234567890abcdef",
    issueId: "2fda8654cae953ee",
    timestamp: occurredAt,
    environment: "production",
    level: "error",
    title: "Exception for private@example.test",
    release: "checkout@1.2.3",
  };

  it("uses the event ID, keeping repeated occurrences of one issue distinct", () => {
    const next = { ...row, eventId: "a".repeat(32), release: null };
    const page = { events: [row, next], next: "1797163200123:" + next.eventId + ":7" };
    const detail = { kind: "kvwn.issue", issueId: row.issueId, level: "error" };
    expect(kvwn(station, page)).toStrictEqual([
      { id: row.eventId, occurredAt, detail: { ...detail, release: row.release } },
      { id: next.eventId, occurredAt, detail },
    ]);
    expect(kvwn(station, row)).toStrictEqual(kvwn(station, { events: [row] }));
    expect(kvwn(station, { events: [] })).toStrictEqual([]);
  });

  it("requires an exact numeric binding for detail responses without a project slug", () => {
    const detail = { ...row, project: undefined, receivedAt: occurredAt + 1000, event: { raw: "private" } };
    expect(() => kvwn(station, detail)).toThrow();
    expect(kvwn({ ...station, project: "7" }, detail)).toStrictEqual(kvwn(station, row));
  });

  it("omits unsafe release metadata without losing a Station page", () => {
    const events = [
      row, { ...row, eventId: "a".repeat(32), release: "checkout@deadbeef" },
      { ...row, eventId: "b".repeat(32), release: "private@example.test" },
    ];

    expect(kvwn(station, { events })).toStrictEqual(kvwn(station, {
      events: [row, { ...events[1], release: null }, { ...events[2], release: null }],
    }));
  });

  it("rejects a whole page if a row cannot be attributed to the same project and stage", () => {
    for (const mismatch of [
      { tenantId: "other" }, { project: "other" }, { projectId: 8 }, { environment: "staging" }, { environment: null },
    ]) {
      expect(() => kvwn(station, { events: [row, { ...row, ...mismatch }] })).toThrow();
    }

    expect(() => kvwn({ ...station, project: undefined }, { events: [] })).toThrow();
    expect(() => kvwn(destination, row)).toThrow();
    expect(() => kvwn({ ...station, environment: undefined }, row)).toThrow();
    expect(() => kvwn(station, { ...row, eventId: "missing" })).toThrow();
    expect(() => kvwn(station, { ...row, level: "unknown" })).toThrow();
  });
});

it("rejects free text and extra fields on normalized details", () => {
  const page = { kind: "dataflare.activity", event: "$pageview" };
  expect(dataflareDetail.safeParse({ ...page, url: "private" }).success).toBe(false);
  expect(dataflareDetail.safeParse({ ...page, event: "private" }).success).toBe(false);
  expect(dataflareDetail.safeParse({ ...page, event: "$issue_alert" }).success).toBe(false);
  const issue = { kind: "kvwn.issue", issueId: "1a", level: "warning" };
  expect(kvwnDetail.safeParse({ ...issue, title: "private" }).success).toBe(false);
  expect(kvwnDetail.safeParse({ ...issue, release: "private@example.test" }).success).toBe(false);
});
