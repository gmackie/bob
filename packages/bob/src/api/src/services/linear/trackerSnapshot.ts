/**
 * Bulk reads for the tracker sync.
 *
 * The SDK resolves an issue's workflow state with its own request, so reading
 * issues through it costs one round trip per issue. At ~4,500 issues that took
 * longer than Cloudflare's 15-minute cron limit and the sync was killed before
 * it could record a result (BOB-164). These queries ask for everything the sync
 * needs inline, a page at a time.
 */

/** Kanbanger rejects `labelIds` on pages of 250; 100 is safe. */
export const TRACKER_PAGE = 100;

const MAX_ATTEMPTS = 3;

/** A request that hangs would otherwise outlive the sync's own time budget. */
const REQUEST_TIMEOUT_MS = 30_000;

class TrackerTimeoutError extends Error {}

export interface TrackerProject {
  id: string;
  name: string;
}

export interface TrackerIssue {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  priority: number | null;
  labelIds: string[] | null;
  state: { name: string; type: string } | null;
  project: { id: string } | null;
}

/** One issue read on its own, with the names a bulk page leaves out. */
export interface TrackerIssueDetail extends TrackerIssue {
  labels: { nodes: { id: string; name: string }[] };
  project: { id: string; name: string } | null;
}

export interface TrackerComment {
  id: string;
  body: string;
  createdAt: string;
}

/** The part of the SDK's `client.client` this module uses. */
export interface TrackerGraphQL {
  rawRequest(
    query: string,
    variables?: Record<string, unknown>,
  ): Promise<{ data?: unknown }>;
}

export interface TrackerReadOptions {
  /** Called before every request; throw to abandon the pass. */
  checkpoint?: () => void;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

interface Page<T> {
  nodes: T[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

const PROJECTS_QUERY = `query BobSyncProjects($first: Int!, $after: String) {
  projects(first: $first, after: $after) {
    nodes { id name }
    pageInfo { hasNextPage endCursor }
  }
}`;

const ISSUES_QUERY = `query BobSyncIssues($first: Int!, $after: String) {
  issues(first: $first, after: $after) {
    nodes {
      id identifier title description url priority labelIds
      state { name type }
      project { id }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

const ISSUE_QUERY = `query BobSyncIssue($id: String!) {
  issue(id: $id) {
    id identifier title description url priority labelIds
    labels { nodes { id name } }
    state { name type }
    project { id name }
  }
}`;

// Kanbanger returns the oldest comments first, so the newest one is on the last
// page: reading only the first would miss it on a long thread.
const COMMENTS_QUERY = `query BobSyncComments($id: String!, $first: Int!, $after: String) {
  issue(id: $id) {
    comments(first: $first, after: $after) {
      nodes { id body createdAt }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

/** Server-side failures (Cloudflare's 1101 arrives as a 500) and rate limits. */
function isTransient(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  // No status at all means the request never got an HTTP answer.
  if (typeof status !== "number") {
    return err instanceof TypeError || err instanceof TrackerTimeoutError;
  }
  return status === 429 || status >= 500;
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new TrackerTimeoutError(`Tracker did not answer within ${ms}ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function request(
  client: TrackerGraphQL,
  query: string,
  variables: Record<string, unknown>,
  opts: TrackerReadOptions,
): Promise<unknown> {
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    opts.checkpoint?.();
    try {
      const response = await withTimeout(
        client.rawRequest(query, variables),
        opts.timeoutMs ?? REQUEST_TIMEOUT_MS,
      );
      return response.data;
    } catch (err) {
      if (attempt >= MAX_ATTEMPTS || !isTransient(err)) throw err;
      await sleep(500 * 2 ** (attempt - 1));
    }
  }
}

async function readAll<T>(
  client: TrackerGraphQL,
  query: string,
  field: string,
  opts: TrackerReadOptions,
  variables: Record<string, unknown> = {},
  pageOf = (data: unknown) => (data as Record<string, Page<T> | undefined> | undefined)?.[field],
): Promise<T[]> {
  const nodes: T[] = [];
  let after: string | null = null;
  for (;;) {
    const page = pageOf(
      await request(client, query, { ...variables, first: TRACKER_PAGE, after }, opts),
    );
    if (!page) throw new Error(`Tracker returned no ${field}`);
    nodes.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) return nodes;
    const next = page.pageInfo.endCursor;
    // A cursor that does not move would loop until the cron is killed.
    if (!next || next === after) {
      throw new Error(`Tracker ${field} pagination did not advance`);
    }
    after = next;
  }
}

export function readTrackerProjects(
  client: TrackerGraphQL,
  opts: TrackerReadOptions = {},
): Promise<TrackerProject[]> {
  return readAll<TrackerProject>(client, PROJECTS_QUERY, "projects", opts);
}

export function readTrackerIssues(
  client: TrackerGraphQL,
  opts: TrackerReadOptions = {},
): Promise<TrackerIssue[]> {
  return readAll<TrackerIssue>(client, ISSUES_QUERY, "issues", opts);
}

export async function readTrackerIssue(
  client: TrackerGraphQL,
  issueId: string,
  opts: TrackerReadOptions = {},
): Promise<TrackerIssueDetail | null> {
  const data = (await request(client, ISSUE_QUERY, { id: issueId }, opts)) as
    | { issue?: TrackerIssueDetail | null }
    | undefined;
  return data?.issue ?? null;
}

export function readTrackerComments(
  client: TrackerGraphQL,
  issueId: string,
  opts: TrackerReadOptions = {},
): Promise<TrackerComment[]> {
  return readAll<TrackerComment>(
    client,
    COMMENTS_QUERY,
    "comments",
    opts,
    { id: issueId },
    (data) =>
      (data as { issue?: { comments: Page<TrackerComment> } | null } | undefined)?.issue?.comments,
  );
}
