// Command-line parsing for bob-tui, separate from cli.tsx so tests can import it without running main().
import type { DeliveryPin } from "./client/watch-delivery";

export type ParsedArgs =
  | { command: "run" | "login" | "logout" | "demo" | "help"; url?: string }
  | ({ command: "watch"; url?: string } & DeliveryPin);

export function parseArgs(argv: string[]): ParsedArgs {
  if (argv[0] === "watch") {
    const [, itemId, attemptId, sha, ...options] = argv;
    if (!itemId || !attemptId || !sha || !/^[a-f0-9]{40}$/.test(sha) ||
        [itemId, attemptId].some(id => id.startsWith("-") || /\s/.test(id)))
      throw new Error("watch needs an item ID, attempt ID and full lowercase commit SHA");
    let seconds = 35;
    let url: string | undefined;
    for (let i = 0; i < options.length; i += 2) {
      const value = options[i+1];
      if (options[i] === "--url" && value) url = value;
      else if (options[i] === "--seconds" && value && /^\d+$/.test(value) && +value >= 1 && +value <= 600)
        seconds = +value;
      else throw new Error("Expected --seconds 1..600 or --url <origin>");
    }
    return { command: "watch", itemId, attemptId, sha, seconds, ...(url ? {url} : {}) };
  }
  let command: ParsedArgs["command"] = "run";
  let url: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h" || arg === "help") return { command: "help" };
    if (arg === "--url") { url = argv[++i]; if (!url) throw new Error("--url needs a value"); continue; }
    if (arg.startsWith("--url=")) { url = arg.slice(6); continue; }
    if (arg === "login" || arg === "logout" || arg === "demo") { command = arg; continue; }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return { command, ...(url ? { url } : {}) };
}
