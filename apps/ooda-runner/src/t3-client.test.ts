import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { afterEach, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { T3Client } from "./t3-client";
import { isAutolabTask, launchT3Task } from "./t3-bridge";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });
/** T3 refuses a message.dispatch that does not say who created it (OrchestrationV2CreationFields). */
const missingCreationField = (payload: any) =>
  payload.type === "message.dispatch" ? ["createdBy", "creationSource"].find(field => payload[field] === undefined) : undefined;
async function server(options: { reject?: boolean; unauthorized?: boolean; bridge?: boolean; failure?: unknown; stopRefusals?: number } = {}) {
  let answered = false;
  let interrupted = false;
  let stopRefusals = options.stopRefusals ?? 0;
  const calls: { tag: string; payload: any }[] = [];
  const httpCalls: { path: string; auth?: string; protocol?: string; body: any }[] = [];
  const http: Server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    httpCalls.push({ path: req.url!, auth: req.headers.authorization, protocol: req.headers["x-t3-orchestration-protocol"] as string, body: body ? JSON.parse(body) : undefined });
    res.setHeader("content-type", "application/json");
    if (options.unauthorized) { res.writeHead(401); res.end('{}'); return; }
    res.end(JSON.stringify(req.url === "/api/projects" ? { projects: [{ id: "wrong", workspaceRoot: "/other-repo" }, { id: "right", workspaceRoot: "/repo" }] } : { ticket: "one-use-ticket" }));
  });
  const ws = new WebSocketServer({ server: http });
  ws.on("connection", (socket, req) => {
    expect(req.url).toBe("/ws?orchestrationProtocol=2&wsTicket=one-use-ticket");
    socket.on("message", data => {
      const request = JSON.parse(data.toString()); calls.push(request);
      if (request.payload.type === "runtime-request.respond") answered = true;
      const refuseStop = request.payload.type === "run.interrupt" && stopRefusals-- > 0;
      if (request.payload.type === "run.interrupt" && !refuseStop) interrupted = true;
      const projection = { thread: { id: "t", projectId: "right", worktreePath: task.worktreePath },
        runs: [{ id: "run-1", ordinal: 1, status: interrupted ? "interrupted" : "running" }],
        turnItems: [{ id: "output", type: "assistant_message", text: "SERVER_OUTPUT", status: "completed" }],
        runtimeRequests: [{ id: "approval-1", kind: "command", status: answered ? "resolved" : "pending" }] };
      const value = request.tag === "server.getConfig" ? { providers: [{ instanceId: "codex", status: "ready", models: [{ slug: "server-default", isDefault: true }] }] } : request.tag === "orchestration.getThreadProjection" ? projection : { threadId: request.payload.threadId, projection: options.bridge ? projection : { runs: [] } };
      const missing = missingCreationField(request.payload);
      if (missing || (options.failure && request.payload.type === "message.dispatch")) {
        const cause = missing ? [{ _tag: "Die", defect: `Missing key at ["${missing}"]` }] : options.failure;
        socket.send(JSON.stringify([{ _tag: "Exit", requestId: request.id, exit: { _tag: "Failure", cause } }]));
        return;
      }
      socket.send(JSON.stringify([{ _tag: "Exit", requestId: request.id, exit: options.reject || refuseStop ? { _tag: "Failure", cause: "private details" } : { _tag: "Success", value } }]));
    });
  });
  http.listen(0, "127.0.0.1"); await once(http, "listening");
  const address = http.address() as { port: number };
  cleanup.push(async () => { for (const client of ws.clients) client.terminate(); ws.close(); await new Promise<void>(resolve => http.close(() => resolve())); });
  const config = { serverUrl: `http://127.0.0.1:${address.port}`, authToken: "private-token" };
  return { config, client: new T3Client(config), calls, httpCalls };
}
const task = { sessionId: "session-one", title: "BOB-40 smoke", repoPath: "/repo", worktreePath: "/work/repo/BOB-40", branch: "BOB-40", prompt: "Check the task", runtimeMode: "approval-required" as const };

it("launches in the matching repo/worktree using protocol 2 and stable retry identities", async () => {
  const fixture = await server();
  await launchT3Task(fixture.client, fixture.config, task);
  await launchT3Task(fixture.client, fixture.config, task);
  const launches = fixture.calls.filter(c => c.tag === "orchestration.launchThread");
  expect(launches).toHaveLength(2);
  expect(launches[0]!.payload).toEqual(launches[1]!.payload);
  expect(launches[0]!.payload).toMatchObject({ projectId: "right", modelSelection: { instanceId: "codex", model: "server-default" }, runtimeMode: "approval-required", workspaceStrategy: { type: "existing_worktree", worktreePath: task.worktreePath, branch: "BOB-40" }, initialMessage: { text: task.prompt } });
  expect(launches[0]!.payload).not.toHaveProperty("reuseExistingThread");
  expect(launches[0]!.payload.completionPolicy).toBe("autolab");
  expect(fixture.httpCalls.every(c => c.auth === "Bearer private-token" && c.protocol === "2")).toBe(true);
  expect(fixture.httpCalls.some(c => c.path === "/api/orchestration/dispatch")).toBe(false);
});
it("surfaces an authorization failure without starting a thread", async () => {
  const fixture = await server({ unauthorized: true });
  await expect(launchT3Task(fixture.client, fixture.config, task)).rejects.toThrow("HTTP 401");
  expect(fixture.calls).toHaveLength(0);
});
it("surfaces RPC rejection without exposing server configuration", async () => {
  const fixture = await server({ reject: true });
  await expect(fixture.client.rpc("server.getConfig", {})).rejects.toThrow("request rejected");
});

/** Runs the bridge, answers its permission request, sends a follow-up, then stops it. */
async function followUp(fixture: Awaited<ReturnType<typeof server>>) {
  const child = spawn(process.execPath, ["--import", createRequire(import.meta.url).resolve("tsx"), fileURLToPath(new URL("./t3-bridge.ts", import.meta.url))], {
    env: { ...process.env, BOB_T3_CONFIG: JSON.stringify(fixture.config), BOB_T3_TASK: JSON.stringify(task) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  cleanup.push(async () => { if (child.exitCode === null) child.kill("SIGKILL"); });
  let output = "";
  let sent = false;
  child.stdout.on("data", data => {
    output += String(data);
    if (!sent && output.includes("control_request")) {
      sent = true;
      child.stdin.write(JSON.stringify({ type: "control_response", response: { request_id: "approval-1", response: { behavior: "allow" } } }) + "\n");
      child.stdin.write(JSON.stringify({ type: "user", message: { content: "Follow-up from mobile" } }) + "\n");
      child.stdin.write(JSON.stringify({ type: "stop" }) + "\n");
    }
  });
  const [code] = await once(child, "exit");
  expect(code).toBe(0);
  return output;
}
const dispatchError = (fields: Record<string, unknown>) => [{ _tag: "Fail", error: { _tag: "OrchestrationV2DispatchCommandError", commandId: "c", commandType: "message.dispatch", message: "Failed to dispatch", cause: { message: "private details" }, ...fields } }];

it("reports T3's own reason for rejecting a command, redacted, and never the raw cause", async () => {
  const fixture = await server({ failure: dispatchError({ detail: "Target run is stopping and cannot be steered. api_key=sk-abcdefghijklmnopqrstuvwxyz123456" }) });
  const rejection = fixture.client.rpc("orchestration.dispatchCommand", { type: "message.dispatch", createdBy: "user", creationSource: "web" });
  const error = await rejection.then(() => undefined, (e: Error) => e);
  expect(error?.message).toContain("Target run is stopping and cannot be steered.");
  expect(error?.message).not.toContain("sk-abcdefghijklmnopqrstuvwxyz123456");
  expect(error?.message).not.toContain("private details");
});
it("keeps the generic message when T3 gives no reason, such as for a command it cannot read", async () => {
  const fixture = await server();
  await expect(fixture.client.rpc("orchestration.dispatchCommand", { type: "message.dispatch" })).rejects.toThrow("T3 orchestration.dispatchCommand: request rejected");
});

it("tells the user a rejected follow-up was not delivered and why", async () => {
  const fixture = await server({ bridge: true, failure: dispatchError({ detail: "Target run is stopping and cannot be steered." }) });
  const output = await followUp(fixture);
  const errors = output.split("\n").filter(line => line.includes('"type":"error"')).map(line => JSON.parse(line));
  expect(errors).toEqual([{
    type: "error", error: "Your message was not delivered: Target run is stopping and cannot be steered. Send it again to retry.",
    refusedText: "Follow-up from mobile",
  }]);
}, 15_000);

it("says once that T3 has not acknowledged a stop, however often it retries", async () => {
  const fixture = await server({ bridge: true, stopRefusals: 4 });
  const output = await followUp(fixture);
  expect(output.split("T3 stop not yet acknowledged").length - 1).toBe(1);
  expect(output).toContain("T3 run interrupted");
}, 15_000);

it("streams output, responds to permission/input, and confirms remote interruption before exiting", async () => {
  const fixture = await server({ bridge: true });
  const output = await followUp(fixture);
  expect(output).not.toContain("not delivered");
  expect(output).toContain("SERVER_OUTPUT");
  expect(output).toContain('"type":"control_resolved"');
  expect(output).toContain("T3 run interrupted");
  const commands = fixture.calls.filter(c => c.tag === "orchestration.dispatchCommand").map(c => c.payload);
  expect(commands).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "runtime-request.respond", requestId: "approval-1", decision: "accept" }),
    expect.objectContaining({ type: "message.dispatch", createdBy: "user", creationSource: "web", text: "Follow-up from mobile", dispatchMode: { type: "steer_active", targetRunId: "run-1" } }),
    expect.objectContaining({ type: "run.interrupt", runId: "run-1", holdQueue: true }),
  ]));
}, 15_000);

it("recognizes generated autolab hypotheses without classifying ordinary mentions of autolab", () => {
  expect(isAutolabTask({ prompt: "You are implementing one research hypothesis as a real code change.\nFetch refs/autolab/champion" })).toBe(true);
  expect(isAutolabTask({ prompt: "Fix refs/autolab/champion support in Bob" })).toBe(false);
});

it("recognizes autolab tasks by declared dispatch source, which overrides prompt matching", () => {
  const autolabPrompt = "You are implementing one research hypothesis as a real code change.\nFetch refs/autolab/champion";
  expect(isAutolabTask({ sourceSystem: "gentrellis-research", prompt: "Implement it" })).toBe(true);
  expect(isAutolabTask({ sourceSystem: "ooda", prompt: autolabPrompt })).toBe(false);
});
