/**
 * A link artifact (BOB-129): where the run's work is for, such as the
 * LevelForge turn a visual review belongs to. Only https links render.
 */
export function linkArtifactOf(
  artifact: { metadata?: Record<string, unknown> | null } | null | undefined,
): { label: string; url: string } | null {
  const metadata = artifact?.metadata;
  if (metadata?.kind !== "link") return null;
  const { label, url } = metadata;
  if (typeof url !== "string" || typeof label !== "string") return null;
  try {
    return new URL(url).protocol === "https:" ? { label, url } : null;
  } catch {
    return null;
  }
}
