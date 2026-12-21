/**
 * How a provider screen treats a failed query. A refetch that fails while the
 * screen still holds data keeps the screen (and anything half-typed on it)
 * and shows a note; only a first load that fails replaces it. "Owners only"
 * is said only when the server refused access, not for a network blip.
 */
export interface LoadFailure {
  /** Nothing to show: replace the screen with the message. */
  blocking: boolean;
  text: string;
}

const REFUSED = /forbidden|not authori[sz]ed|owners? only|unauthori[sz]ed|permission/i;

function messageOf(error: unknown): string {
  if (error && typeof error === "object" && "message" in error && typeof (error as { message: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return "";
}

export function loadFailure(error: unknown, hasData: boolean): LoadFailure | null {
  if (!error) return null;
  const message = messageOf(error).slice(0, 200);
  const refused = REFUSED.test(message) || (typeof error === "object" && error !== null && "code" in error && /FORBIDDEN|UNAUTHORIZED/.test(String((error as { code: unknown }).code)));
  const text = refused
    ? "Provider accounts are visible to workspace owners only, and only once the runner has reported them."
    : hasData
      ? `Could not refresh${message ? `: ${message}` : ""}. Showing what was loaded last.`
      : `Could not load${message ? `: ${message}` : ""}. Pull to try again.`;
  return { blocking: !hasData, text };
}
