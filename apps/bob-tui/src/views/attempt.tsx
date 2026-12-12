import { Box, Text } from "ink";
import { activitySections, type CiMessage, type ItemSnapshot } from "@bob/sdlc-view";

import { currentQuestion, optionValue, tailLines, tailView, type AnswerFlow, type AttemptState } from "../model/attempt";
import { clean, cleanBlock } from "../ui/sanitize";

const CI_MARK: Record<string, { mark: string; color: string }> = {
  queued: { mark: "○", color: "gray" }, running: { mark: "◐", color: "yellow" }, passed: { mark: "✓", color: "green" },
  failed: { mark: "✗", color: "red" }, skipped: { mark: "–", color: "gray" }, unknown: { mark: "?", color: "gray" },
};

/**
 * The attempt level (L5) under an item: T3 thread ids, the live tail (the last `maxTail`
 * lines), CI phases, and "live detail unavailable" when the relay or ForgeGraph is silent.
 */
export function AttemptPane({ item, attempt, maxTail }: { item: ItemSnapshot; attempt: AttemptState; maxTail: number }) {
  const execution = item.execution;
  if (!execution) return <Text dimColor>No execution admitted yet.</Text>;
  const { thread } = execution;
  const tail = tailView(attempt, item);
  const frame = tail.kind === "waiting" ? null : tail.frame;
  // Release SHAs and evidence already have dedicated rows in the item pane.
  const activity = activitySections(item, attempt.pipelines?.[item.itemId]).filter(s => s.title !== "Commits");
  const activityHeight = activity.reduce((n, s) => n + 1 + Math.min(3, s.rows[0]?.lines?.length ?? 0), 0);
  const lines = tailLines(frame, Math.max(1, maxTail - activityHeight));
  const ci = attempt.ci[item.itemId];
  return (
    <Box flexDirection="column">
      <Text wrap="truncate-end">Attempt <Text color="cyan">{clean(execution.attemptId)}</Text>{frame ? <Text dimColor> · thread {clean(frame.threadStatus)}</Text> : null}</Text>
      <Text wrap="truncate-end">
        Thread <Text color="cyan">t3:{clean(thread.threadId)}</Text>
        <Text dimColor> (env {clean(thread.environmentId)}, project {clean(thread.projectId)}{thread.turnId ? `, turn ${clean(thread.turnId)}` : ""})</Text>
      </Text>
      {item.state === "waiting-input" && item.pendingInput ? (
        <Text color="yellow" wrap="truncate-end">? Waiting for your answer ({item.pendingInput.questions.length} question{item.pendingInput.questions.length === 1 ? "" : "s"}) · press a</Text>
      ) : null}
      <Box flexDirection="column" marginTop={1}>
        <Text>
          <Text bold>Live tail</Text>
          {tail.kind === "live" ? <Text color="green"> ● live</Text> : null}
        </Text>
        {tail.kind === "unavailable" ? <Text color="yellow" wrap="truncate-end">live detail unavailable: {clean(tail.reason)}</Text> : null}
        {tail.kind === "waiting" ? <Text dimColor>waiting for live detail…</Text> : null}
        {lines.map((line, i) => <Text key={i} dimColor={tail.kind === "unavailable"} wrap="truncate-end">  {clean(line)}</Text>)}
      </Box>
      <CiLines ci={ci} />
      {activity.map(({title, rows}) => (
        <Box key={title} flexDirection="column">
          <Text wrap="truncate-end">{title} · {clean(rows[0]!.label)} · {clean(rows[0]!.detail)}{rows.length > 1 ? " +" + (rows.length - 1) : ""}</Text>
          {rows[0]!.lines?.slice(-3).map((line, i) => <Text key={i} dimColor wrap="truncate-end">{clean(line)}</Text>)}
        </Box>
      ))}
    </Box>
  );
}

function CiLines({ ci }: { ci: CiMessage | undefined }) {
  if (!ci) return <Text dimColor>CI · no detail yet</Text>;
  if (!ci.available) return <Text color="yellow" wrap="truncate-end">CI · unavailable: {clean(ci.reason)}</Text>;
  return (
    <Box flexDirection="column">
      <Text wrap="truncate-end">CI · {clean(ci.summary)} <Text dimColor>{clean(ci.sha.slice(0, 10))}</Text></Text>
      <Text wrap="truncate-end">
        {ci.phases.map((p, i) => {
          const m = CI_MARK[p.status] ?? CI_MARK.unknown!;
          return <Text key={i}><Text color={m.color}>{m.mark}</Text> {clean(p.name)}  </Text>;
        })}
      </Text>
    </Box>
  );
}

/** The answer flow's prompt in the footer: one question at a time. */
export function AnswerPrompt({ flow }: { flow: AnswerFlow }) {
  const q = currentQuestion(flow);
  const d = flow.draft[q.id] ?? { selected: [], text: "" };
  const total = flow.pending.questions.length;
  const last = flow.step === total - 1;
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1}>
      <Text bold color="yellow" wrap="truncate-end">Answer {clean(flow.target)} · question {flow.step + 1}/{total}{q.header ? ` · ${clean(q.header)}` : ""}</Text>
      <Text wrap="wrap">{cleanBlock(q.question)}</Text>
      {q.options.length > 0 ? (
        q.options.map((o, i) => {
          const value = optionValue(o);
          const on = d.selected.includes(value);
          const mark = q.multiSelect ? (on ? "[x]" : "[ ]") : on ? "(•)" : "( )";
          return (
            <Text key={value} inverse={i === flow.cursor} wrap="truncate-end">
              {i + 1}. {mark} {clean(o.label)}{o.description ? <Text dimColor> · {clean(o.description)}</Text> : null}
            </Text>
          );
        })
      ) : (
        <Text>&gt; {clean(d.text)}<Text inverse> </Text></Text>
      )}
      {flow.error ? <Text color="red" wrap="truncate-end">{clean(flow.error)}</Text> : null}
      <Text dimColor wrap="truncate-end">
        {q.options.length > 0
          ? `↑↓ move · ${q.multiSelect ? "space toggles · " : "space picks · "}enter ${last ? "sends" : "next"}`
          : `type · enter ${last ? "sends" : "next"}`}
        {flow.step > 0 ? " · shift-tab back" : ""} · esc cancel
      </Text>
    </Box>
  );
}
