import { NextResponse } from "next/server";
import { db } from "@bob/db/client";
import { findIntegrationBySignature } from "@bob/api/services/webhooks/linearIntegration";
import {
  recordWebhookDelivery,
} from "@bob/api/services/webhooks/processWebhook";
import { processLinearWebhook } from "@bob/api/services/webhooks/processLinearWebhook";

export async function POST(request: Request) {
  const signature = request.headers.get("linear-signature");
  const deliveryId = request.headers.get("linear-delivery") ?? crypto.randomUUID();
  const rawBody = await request.text();

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const action = (payload.action as string) ?? null;
  const eventType = (payload.type as string) ?? "unknown";

  const integration = await findIntegrationBySignature(db, rawBody, signature);
  if (!integration) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key] = value;
  });

  const recordId = await recordWebhookDelivery({
    provider: "linear",
    deliveryId,
    eventType,
    action,
    signatureValid: true,
    headers,
    payload,
  });

  if (!recordId) {
    return NextResponse.json({ ok: true, deduplicated: true });
  }

  try {
    await processLinearWebhook(eventType, payload, recordId, integration.workspaceId);
  } catch (error) {
    console.error("[webhook:linear] Processing failed:", error);
  }

  return NextResponse.json({ ok: true });
}
