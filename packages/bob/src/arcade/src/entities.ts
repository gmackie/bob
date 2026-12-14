import type { RunwayFlight } from "@bob/sdlc-view";

export type Role = "Agent" | "Build" | "CI" | "Deploy" | "Review" | "Publish";

interface Identity {
  issueId?: string;
  itemId: string;
  label: string;
  project: string;
  projectKey: string;
  runtime: string;
  driver?: string | undefined;
  profile?: string | undefined;
  upstream: string[];
  since: number | null;
}

export interface Pilot extends Identity {
  id: string;
  number?: number;
  color?: string;
  role: Role;
  status: string;
  waiting: boolean;
}

export function agentType(p: Pick<Identity, "profile" | "runtime" | "driver">) {
  if (p.driver) return p.driver;

  const profile = p.profile ?? "";

  if (/(?:^|[-_.:/])codex(?:$|[-_.:/])/i.test(profile)) return "Codex";

  if (/(?:^|[-_.:/])claude(?:agent)?(?:$|[-_.:/])/i.test(profile)) return "Claude";

  if (/(?:^|[-_.:/])cursor(?:$|[-_.:/])/i.test(profile)) return "Cursor";

  if (/(?:^|[-_.:/])gemini(?:$|[-_.:/])/i.test(profile)) return "Gemini";

  return p.runtime;
}

export function activeLegs(flights?: RunwayFlight[] | null) {
  return (flights ?? []).flatMap(f => f.status === "running"
    ? f.legs.filter(l => l.status === "running").map(l => l.kind)
    : []);
}

// One entity per item and role. Parallel build legs on one candidate share a machine.
export function entities(base: Identity, state: string, stage?: string, legs: (string | undefined)[] = []) {
  if (state === "completed" || state === "cancelled" || state === "cancelling") return [];

  const work = new Map<Role, Pilot>();

  const add = (role: Role, status: string, since = base.since) => {
    if (work.has(role)) return;

    work.set(role, {
      ...base, id: role === "Agent" ? base.itemId : JSON.stringify([base.itemId, role]),
      role, status, since, waiting: status === "Needs input",
    });
  };

  if (state === "running" || state === "waiting-input") {
    add("Agent", state === "waiting-input" ? "Needs input" : "Running");
  } else if (stage === "checks-failed") add("CI", "Failed");
  else if (stage === "blocked") add("Publish", "Blocked");
  else if (stage === "awaiting-publish") add("Publish", "Waiting");
  else if (stage === "merged" && state === "deploying") add("Deploy", "Queued");
  else if (state === "deploying" || stage === "deploying") add("Deploy", "Running");
  else if (stage === "checks-running") add("CI", "Running");
  else if (state === "review" || stage === "review-ready") add("Review", "Pending");
  else if (state === "validating") add("CI", "Validating");

  for (const kind of legs) {
    if (kind === "build") add("Build", "Running", null);
    else if (kind === "verify" || kind === "test" || kind === "ci") add("CI", "Running", null);
    else if (kind === "deploy") add("Deploy", "Running", null);
  }

  return [...work.values()];
}

export function identity(p: Pilot) {
  const type = agentType(p);

  return p.role === "Agent" ? type : p.role;
}

export function caption(p: Pilot) {
  const type = agentType(p);
  const source = type === p.runtime ? type : type + " · " + p.runtime;

  return [p.project, source, p.profile?.toLowerCase() === type.toLowerCase() ? null : p.profile].filter(Boolean).join(" · ");
}

export function totals(rows: Pilot[]) {
  const agents = rows.filter(p => p.role === "Agent");
  const waiting = agents.filter(p => p.waiting).length;
  const jobs = rows.length - agents.length;
  const projects = new Set(rows.map(p => p.projectKey)).size;

  return { running: agents.length - waiting, waiting, jobs, projects };
}
