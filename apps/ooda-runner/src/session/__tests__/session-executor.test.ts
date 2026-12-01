import { describe, expect, it, afterEach } from "vitest";
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";

import { SessionExecutor } from "../session-executor";
import type {
  AgentAdapter,
  AdapterCommand,
  AdapterEvent,
} from "@gmacko/ooda/agent-adapters";

class MockAdapter implements AgentAdapter {
  id = "mock";
  name = "Mock Adapter";
  transport = "stdio" as const;

  constructor(private outputChunks?: string[]) {}

  isAvailable(): boolean {
    return true;
  }

  buildCommand(opts: {
    prompt: string;
    workspaceRoot: string;
    systemPrompt?: string;
  }): AdapterCommand {
    return {
      binary: "echo",
      args: [opts.prompt],
      cwd: opts.workspaceRoot,
    };
  }

  async execute(
    _command: AdapterCommand,
    onEvent: (event: AdapterEvent) => void,
  ): Promise<{ exitCode: number }> {
    // Simulate agent output
    const chunks = this.outputChunks ?? [
      "Research finding: Blackout curtains reduce sleep latency by 15 minutes.",
    ];
    for (const chunk of chunks) {
      onEvent({
        type: "stdout",
        data: chunk,
        timestamp: new Date().toISOString(),
      });
    }

    onEvent({
      type: "exit",
      data: "",
      timestamp: new Date().toISOString(),
      exitCode: 0,
    });

    return { exitCode: 0 };
  }
}

class FailingAdapter implements AgentAdapter {
  id = "failing";
  name = "Failing Adapter";
  transport = "stdio" as const;

  isAvailable(): boolean {
    return true;
  }

  buildCommand(opts: {
    prompt: string;
    workspaceRoot: string;
    systemPrompt?: string;
  }): AdapterCommand {
    return {
      binary: "echo",
      args: [opts.prompt],
      cwd: opts.workspaceRoot,
    };
  }

  async execute(
    _command: AdapterCommand,
    onEvent: (event: AdapterEvent) => void,
  ): Promise<{ exitCode: number }> {
    onEvent({
      type: "stdout",
      data: "error: something went wrong\n",
      timestamp: new Date().toISOString(),
    });

    onEvent({
      type: "exit",
      data: "",
      timestamp: new Date().toISOString(),
      exitCode: 1,
    });

    return { exitCode: 1 };
  }
}

class ThrowingAdapter implements AgentAdapter {
  id = "throwing";
  name = "Throwing Adapter";
  transport = "stdio" as const;

  isAvailable(): boolean {
    return true;
  }

  buildCommand(opts: {
    prompt: string;
    workspaceRoot: string;
    systemPrompt?: string;
  }): AdapterCommand {
    return {
      binary: "echo",
      args: [opts.prompt],
      cwd: opts.workspaceRoot,
    };
  }

  async execute(
    _command: AdapterCommand,
    _onEvent: (event: AdapterEvent) => void,
  ): Promise<{ exitCode: number }> {
    throw new Error("Adapter crashed: out of memory");
  }
}

function initVaultRepo(root: string) {
  execSync("git init", { cwd: root, stdio: "pipe" });
  execSync('git -c user.name="Test" -c user.email="test@test" commit --allow-empty -m "init"', {
    cwd: root,
    stdio: "pipe",
  });
}

describe("SessionExecutor", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  it("executes a session and captures output", async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), "ooda-exec-"));
    tempDirs.push(storageRoot);
    initVaultRepo(storageRoot);

    const events: AdapterEvent[] = [];
    const executor = new SessionExecutor({
      adapter: new MockAdapter(),
      storageRoot,
    });

    const result = await executor.execute({
      threadSlug: "sleep-test",
      threadTitle: "Sleep Test",
      sessionId: "session_1",
      prompt: "Research sleep optimization",
      toolProfileId: "research-light",
      onEvent: (event) => events.push(event),
    });

    expect(result.exitCode).toBe(0);
    expect(result.rawOutput).toContain("Blackout curtains");
    expect(result.agentResponse).toContain("Blackout curtains");
    expect(events.length).toBeGreaterThan(0);
    expect(events.some((e) => e.type === "stdout")).toBe(true);
  });

  it("creates thread workspace if it does not exist", async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), "ooda-exec-"));
    tempDirs.push(storageRoot);
    initVaultRepo(storageRoot);

    const executor = new SessionExecutor({
      adapter: new MockAdapter(),
      storageRoot,
    });

    await executor.execute({
      threadSlug: "new-thread",
      threadTitle: "New Thread",
      sessionId: "session_1",
      prompt: "Start research",
      toolProfileId: "research-light",
      onEvent: () => {},
    });

    expect(existsSync(join(storageRoot, "new-thread", ".git"))).toBe(false);
    expect(existsSync(join(storageRoot, ".git"))).toBe(true);
    expect(existsSync(join(storageRoot, "new-thread", "thread.json"))).toBe(
      true,
    );
  });

  it("extracts agentResponse from output with agent marker", async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), "ooda-exec-"));
    tempDirs.push(storageRoot);
    initVaultRepo(storageRoot);

    const adapter = new MockAdapter([
      "OpenAI Codex v0.1\n--------\n",
      "user prompt here\n",
      "codex\n",
      "The answer is 42.\n",
    ]);
    const executor = new SessionExecutor({ adapter, storageRoot });

    const result = await executor.execute({
      threadSlug: "marker-test",
      threadTitle: "Marker Test",
      sessionId: "session_marker",
      prompt: "What is the answer?",
      toolProfileId: "research-light",
      onEvent: () => {},
    });

    expect(result.exitCode).toBe(0);
    expect(result.rawOutput).toContain("codex");
    expect(result.agentResponse).toBe("The answer is 42.");
  });

  it("returns rawOutput and agentResponse separately", async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), "ooda-exec-"));
    tempDirs.push(storageRoot);
    initVaultRepo(storageRoot);

    const adapter = new MockAdapter([
      "claude\n",
      "Here is my response.\n",
      "\ntokens used\n1,234\n",
    ]);
    const executor = new SessionExecutor({ adapter, storageRoot });

    const result = await executor.execute({
      threadSlug: "separate-test",
      threadTitle: "Separate Test",
      sessionId: "session_sep",
      prompt: "Tell me something",
      toolProfileId: "research-light",
      onEvent: () => {},
    });

    // rawOutput includes everything including token noise
    expect(result.rawOutput).toContain("tokens used");
    // agentResponse should have noise stripped
    expect(result.agentResponse).toBe("Here is my response.");
  });

  it("propagates non-zero exit code in result", async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), "ooda-exec-"));
    tempDirs.push(storageRoot);
    initVaultRepo(storageRoot);

    const executor = new SessionExecutor({
      adapter: new FailingAdapter(),
      storageRoot,
    });

    const result = await executor.execute({
      threadSlug: "fail-thread",
      threadTitle: "Fail Thread",
      sessionId: "session_fail",
      prompt: "This will fail",
      toolProfileId: "research-light",
      onEvent: () => {},
    });

    expect(result.exitCode).toBe(1);
    expect(result.rawOutput).toContain("something went wrong");
  });

  it("propagates adapter execute errors instead of swallowing them", async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), "ooda-exec-"));
    tempDirs.push(storageRoot);
    initVaultRepo(storageRoot);

    const executor = new SessionExecutor({
      adapter: new ThrowingAdapter(),
      storageRoot,
    });

    await expect(
      executor.execute({
        threadSlug: "error-thread",
        threadTitle: "Error Thread",
        sessionId: "session_err",
        prompt: "This will fail",
        toolProfileId: "research-light",
        onEvent: () => {},
      }),
    ).rejects.toThrow("Adapter crashed: out of memory");
  });
});

describe("SessionExecutor Skillfleet journal", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    tempDirs.length = 0;
  });

  const setup = () => {
    const storageRoot = mkdtempSync(join(tmpdir(), "ooda-exec-journal-"));
    tempDirs.push(storageRoot);
    initVaultRepo(storageRoot);
    return { storageRoot, journalPath: join(storageRoot, "workflows.jsonl") };
  };

  const readRecords = (journalPath: string) =>
    readFileSync(journalPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  it("records a successful run as ooda-sourced", async () => {
    const { storageRoot, journalPath } = setup();

    await new SessionExecutor({
      adapter: new MockAdapter(),
      storageRoot,
      workflowJournal: { journalPath },
    }).execute({
      threadSlug: "journal-ok",
      threadTitle: "Journal OK",
      sessionId: "session_ok",
      prompt: "Research sleep optimization",
      toolProfileId: "research-light",
      onEvent: () => {},
    });

    const records = readRecords(journalPath);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      source: "ooda",
      kind: "agent_run",
      payload: { status: "success", turnCount: 1 },
    });
    // The session id and thread slug are digested, never written in clear.
    expect(readFileSync(journalPath, "utf8")).not.toContain("session_ok");
    expect(readFileSync(journalPath, "utf8")).not.toContain("journal-ok");
  });

  it("records a failure when the adapter throws, and still rethrows", async () => {
    const { storageRoot, journalPath } = setup();

    await expect(
      new SessionExecutor({
        adapter: new ThrowingAdapter(),
        storageRoot,
        workflowJournal: { journalPath },
      }).execute({
        threadSlug: "journal-fail",
        threadTitle: "Journal Fail",
        sessionId: "session_fail",
        prompt: "This will fail",
        toolProfileId: "research-light",
        onEvent: () => {},
      }),
    ).rejects.toThrow("Adapter crashed: out of memory");

    expect(readRecords(journalPath)[0]).toMatchObject({
      source: "ooda",
      payload: { status: "failure" },
    });
  });

  // The reason this port is safe to land: with nothing configured the emitter
  // short-circuits before touching the filesystem, so the running system is
  // unchanged until someone sets the journal env var.
  it("writes nothing when the journal is unconfigured", async () => {
    const { storageRoot, journalPath } = setup();

    await new SessionExecutor({
      adapter: new MockAdapter(),
      storageRoot,
      workflowJournal: { environment: {} },
    }).execute({
      threadSlug: "journal-off",
      threadTitle: "Journal Off",
      sessionId: "session_off",
      prompt: "Research sleep optimization",
      toolProfileId: "research-light",
      onEvent: () => {},
    });

    expect(existsSync(journalPath)).toBe(false);
  });
});

describe("SessionExecutor permission mode (BOB-129)", () => {
  class RecordingAdapter extends MockAdapter {
    seen: Record<string, unknown>[] = [];
    override buildCommand(opts: {
      prompt: string;
      workspaceRoot: string;
      systemPrompt?: string;
    }): AdapterCommand {
      this.seen.push(opts as Record<string, unknown>);
      return super.buildCommand(opts);
    }
  }
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  it("passes the session's permission mode to the adapter, and nothing when unset", async () => {
    for (const permissionMode of ["skip", undefined] as const) {
      const storageRoot = mkdtempSync(join(tmpdir(), "ooda-perm-"));
      dirs.push(storageRoot);
      initVaultRepo(storageRoot);
      const adapter = new RecordingAdapter();
      await new SessionExecutor({ adapter, storageRoot }).execute({
        threadSlug: "visual-review",
        threadTitle: "Visual review",
        sessionId: `session_${permissionMode ?? "default"}`,
        prompt: "Play the build.",
        toolProfileId: "default",
        ...(permissionMode ? { permissionMode } : {}),
        onEvent: () => {},
      });
      expect(adapter.seen[0]?.permissionMode).toBe(permissionMode);
    }
  });
});
