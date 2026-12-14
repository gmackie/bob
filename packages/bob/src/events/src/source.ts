import { z } from "zod";

// The SDK permits opaque cursors and references. Public observation identifiers
// are narrower so a URL, email address or query string cannot cross as an ID.
export const opaque = z.string().min(1).max(256).regex(/^[^\s\p{Cc}]+$/u);
export const nativeEventId = z.string().min(1).max(515).regex(/^(?!.*\/\/)[a-zA-Z0-9._:+\/-]+$/);
export const ref = nativeEventId.max(256);

export class SourceResyncError extends Error {}

export const ms = z.int().min(0).max(253402300799999);

export const isoTime = z.iso.datetime({ offset: true }).refine(
  (s) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(s) && ms.safeParse(Date.parse(s)).success,
);

export const sourceSchema = z.enum(["dataflare", "kvwn", "bob", "runway", "verify", "stable"]);

export type Source = z.infer<typeof sourceSchema>;

export const bindingSchema = z.strictObject({
  tenantId: ref,
  productId: ref,
  appIds: z.array(ref.regex(/^(mono|app):.+$/)).min(1).max(64),
  source: sourceSchema,
  project: ref.optional(),
  environment: ref.optional(),
  workspaceId: ref.optional(),
  repositoryId: ref.optional(),
  scopeId: ref.optional(),
}).refine((b) => {
  if (new Set(b.appIds).size !== b.appIds.length) return false;

  if (b.appIds.some(id => id.startsWith("mono:") && id !== `mono:${b.productId}`)) return false;

  switch (b.source) {
    case "dataflare":
    case "kvwn": return !!(b.project && b.environment);
    case "runway": return !!b.workspaceId;
    case "verify": return !!(b.repositoryId && b.scopeId);
    default: return true;
  }
}, "Invalid product or missing provider scope");

export type Binding = z.infer<typeof bindingSchema>;

// Only contiguous, producer-owned sequences can populate resource. Other
// records are immutable observations, each with a separate subject.
export interface Observation<S extends z.ZodType> {
  id: string;
  detail: z.output<S>;
  occurredAt?: number;
  resource?: { id: string; revision: number };
  correlationId?: string;
}
