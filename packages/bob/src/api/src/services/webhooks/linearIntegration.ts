import { and, eq } from "@bob/db";
import type { Db } from "@bob/db/client";
import { workspaceIntegrations } from "@bob/db/schema";

import { verifyLinearSignature } from "./verify";

/**
 * The enabled integration whose signing secret verifies this delivery, or null.
 *
 * The signature decides, not the team in the payload: one subscription covers
 * every team in the tracker workspace, and comment events carry no team at all.
 * An integration without a secret accepts nothing.
 */
export async function findIntegrationBySignature(
  db: Db,
  rawBody: string,
  signature: string | null,
): Promise<{ workspaceId: string } | null> {
  if (!signature) return null;
  const integrations = await db
    .select({
      workspaceId: workspaceIntegrations.workspaceId,
      secret: workspaceIntegrations.webhookSigningSecret,
    })
    .from(workspaceIntegrations)
    .where(
      and(eq(workspaceIntegrations.provider, "linear"), eq(workspaceIntegrations.enabled, true)),
    );
  const match = integrations.find(
    ({ secret }) => secret && verifyLinearSignature(rawBody, signature, secret),
  );
  return match ? { workspaceId: match.workspaceId } : null;
}
