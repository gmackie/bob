import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { BobGatewayConnector } from "../bob-gateway";
import { spawnSupervised } from "../supervisor";
import { RunnerConfigSchema } from "../config";

vi.mock("../supervisor", () => ({ spawnSupervised: vi.fn() }));

it("requires credentials before enabling T3 execution", () => {
  expect(RunnerConfigSchema.safeParse({ t3codeServerUrl: "http://localhost:3773" }).success).toBe(false);
});

it("runs the bridge under the restart-safe supervisor and retains remote controls", async () => {
  const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { write: vi.fn() } });
  vi.mocked(spawnSupervised).mockReturnValue(proc as never);
  // Test the real handoff seam without opening an unrelated gateway connection.
  const connector = Object.create(BobGatewayConnector.prototype);
  Object.assign(connector, {
    config: { t3: { serverUrl: "http://localhost:3773", authToken: "test-token" } },
    supervisedSessions: new Set(), sessionHandles: new Map(),
    superviseDir: () => "/tmp/bob-t3-test-session", forwardAdapterEvent: vi.fn(),
    permissionModeFor: () => "prompt", buildSystemPrompt: () => "Project instructions",
  });
  const worktree = { path: "/work/BOB-40", repoPath: "/repos/bob", branch: "BOB-40", baseBranch: "master" };
  const collect = vi.fn();
  const result = connector.runWithT3({ sessionId: "s1", agentType: "codex", title: "BOB-40" }, worktree.path, "Task text", collect, worktree);
  const [, meta, , args, options] = vi.mocked(spawnSupervised).mock.calls[0]!;
  expect(meta).toMatchObject({ runtime: "t3", sessionId: "s1", worktree });
  expect(args.at(-1)).toMatch(/t3-bridge.ts$/);
  expect(JSON.parse(options.env.BOB_T3_TASK!)).toMatchObject({ repoPath: "/repos/bob", worktreePath: "/work/BOB-40", providerInstanceId: "codex", runtimeMode: "approval-required", prompt: "Project instructions\n\nTask text" });
  proc.stdout.emit("data", Buffer.from('{"type":"control_request","request_id":"a1","request":{"subtype":"can_use_tool","tool_name":"command"}}\n'));
  const handle = connector.sessionHandles.get("s1");
  expect(handle.respondPermission("a1", "deny", "No")).toBe(true);
  handle.kill();
  expect(proc.stdin.write).toHaveBeenLastCalledWith('{"type":"stop"}\n');
  proc.emit("close", 0);
  await result;
  expect(collect).toHaveBeenCalled();
  expect(connector.canRunAgent("codex")).toBe(true);
});

it("sends the bridge's errors as error events, which the web and mobile transcripts show", () => {
  const connector = Object.create(BobGatewayConnector.prototype);
  const sendEvent = vi.fn();
  Object.assign(connector, { sendEvent, captureOutput: vi.fn() });
  const pump = connector.makeAdoptionPump("s1");
  const error = "Your message was not delivered: Target run is stopping. Send it again to retry.";
  const line = `${JSON.stringify({ type: "error", error })}\n`;

  pump.feed(line.slice(0, 20), "stdout", false);
  pump.feed(line.slice(20), "stdout", false);
  pump.feed(`${JSON.stringify({ type: "error", error, refusedText: "Use the blue one" })}\n`, "stdout", false);
  // These already show as output, so an error event would repeat them.
  pump.feed('{"type":"error","message":"Tool failed"}\n{"type":"assistant","message":"{\\"type\\":\\"error\\"}"}\n', "stdout", false);

  expect(sendEvent.mock.calls.filter(([, eventType]) => eventType === "error")).toEqual([
    ["s1", "error", "system", { message: error }],
    ["s1", "error", "system", { message: error, refusedText: "Use the blue one" }],
  ]);
});

it.each(["error", "result", "control_resolved"])("shows an approval request whose input contains \"type\":\"%s\"", (type) => {
  const connector = Object.create(BobGatewayConnector.prototype);
  const forwardAdapterEvent = vi.fn();
  const sendEvent = vi.fn();
  Object.assign(connector, { forwardAdapterEvent, sendEvent });
  const pump = connector.makeAdoptionPump("s1");
  const ask = (id: string, input: unknown) => `${JSON.stringify({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_name: "command", input } })}\n`;

  pump.feed(ask("a1", { command: "ls" }) + ask("a2", { body: { type, error: "text from the agent", request_id: "a1" } }), "stdout", false);

  const shown = forwardAdapterEvent.mock.calls.map(([, event]) => event).filter((event) => event.type === "permission_request");
  expect(shown.map((event) => event.permission.requestId)).toEqual(["a1", "a2"]);
  expect(sendEvent).not.toHaveBeenCalled();
  // Both must still be open, so the user can answer them.
  expect(pump.respond("a1", "allow", undefined, vi.fn())).toBe(true);
  expect(pump.respond("a2", "allow", undefined, vi.fn())).toBe(true);
});
