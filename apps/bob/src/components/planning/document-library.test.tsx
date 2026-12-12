import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { DocumentLibrary } from "@gmacko/bob-client/documents";
import { DocumentPanel } from "./document-library";

vi.mock("~/rpc/react", () => ({ useBobRpcClient: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: vi.fn() }));

it("renders project-scoped creation and an editable SHIP with a safe Markdown preview", async () => {
  const doc = {
    id: "s",
    kind: "ship",
    title: "Train mode",
    projectId: "app",
    planningStage: "ready",
    ownerUserId: null,
    canEdit: true,
    version: 2,
    headRevisionId: "r",
  } as const;
  const model = new DocumentLibrary(
    "bob",
    async (input) =>
      input.op === "list"
        ? {
            type: "library",
            items: [doc],
            projects: [{ id: "app", name: "Bob Mobile" }],
            nextCursor: null,
            canWrite: true,
          }
        : {
            type: "detail",
            document: doc,
            revisionId: "r",
            canWrite: true,
            content: {
              mediaType: "text/markdown",
              text: "## Outcome\n\nWork offline\n\n<script>unsafe()</script>",
            },
            digest: "abc",
          },
    () => "key",
    vi.fn(),
  );
  const render = () => renderToStaticMarkup(<DocumentPanel model={model} />);
  await model.start("app", true);
  expect(render()).toContain("Create Idea");
  expect(render()).toMatch(/option value="app" selected=""/);
  model.cancel();
  expect(render()).toContain("SHIP · Ready for review · Bob Mobile");
  await model.open("s");
  const preview = render();
  expect(preview).toContain("<h2>Outcome</h2>");
  expect(preview).not.toContain("unsafe()");
  expect(preview).toContain("Draft PRD");
  expect(preview).toContain("Discussion");
  model.edit("properties");
  expect(render()).toContain("Planning complete");
});
