# Bob mobile chat ordering

[BOB-132](https://tasks.gmac.io/gmacko/issue/BOB-132) found two reproducible failures in the chat code at [c49ef9d9](https://github.com/gmackie/bob/commit/c49ef9d92aec0e8e95aa9f113db9eb33dff9928c). The two models run separately from the Vitest suite. All four original failure tokens now pass with `--twice`. Both models passed 100 trials each on seeds 42 and 137 (400 trials, 1,110 steps). Both controls passed another 100 trials each.

## Current behavior

- [BOB-134](https://tasks.gmac.io/gmacko/issue/BOB-134) invalidates in-flight speech requests on stop or a newer Listen. A late grant cannot start playback or select a stale event for replay. The hook also invalidates pending work on controller replacement and unmount.
- [BOB-135](https://tasks.gmac.io/gmacko/issue/BOB-135) preserves the queue's acceptance order across flushes and restarts. A failed turn blocks later turns in that conversation until retry, while independent conversations can continue. Retry keeps the original key.

The focused Vitest suites cover stop during seek, hold during a pending grant, ordinary playback, replay, stale failures, restart, clock changes and an independent conversation. All 16 tests passed. Device audio and live delivery remain unverified.

## Setup and replay

Use Node 26.13.1, pnpm 12.21.0 and Bun 1.3.14 on PATH. Run from the repository root in a fresh checkout. The isolated lockfile pins Tear 0.3.1 and the mobile app's UUID dependency. Keep `--ignore-workspace` to avoid installing the whole monorepo. The outbox imports UUID from the app directory, so make it visible there when the app has no dependencies installed.

```sh
cd apps/mobile-bob/test/tear
pnpm --ignore-workspace install --ignore-scripts --frozen-lockfile
if [ ! -e ../../node_modules/uuid ]; then
  mkdir -p ../../node_modules
  ln -s ../test/tear/node_modules/uuid ../../node_modules/uuid
fi
```

Stay in this directory for all commands below. Each replay script runs the seed 42 token with `--twice`. Expect `replay — passed` and exit 0 on the repaired revision.

```sh
pnpm --ignore-workspace run replay:voice
pnpm --ignore-workspace run replay:outbox
```

## Original failures

### [BOB-134](https://tasks.gmac.io/gmacko/issue/BOB-134) · Playback starts during voice capture

[The voice host](voice.tear.ts) starts a real [controller](../../src/features/chat/ooda-tts-controller.ts) request as if a user tapped Listen. It holds the audio grant pending and lets Tear order the response and [hold-to-talk](../../src/features/chat/barge-in.ts). The player and recognition adapters record calls. `granted-speech-plays` requires normal playback after the grant. `silent-during-capture` requires silence once recognition starts.

1. Hold to talk. The controller pauses and seeks, then recognition starts.
2. Resolve the original grant. The earlier `play()` resumes and calls the player while recognition is active. Tear reported `expected false, observed true`.

[ChatScreenView](../../src/features/chat/chat-screen.tsx) connects Listen to manual playback and passes `tts.stop` to [VoiceInputBar](../../src/features/chat/components/voice-input-bar.tsx). The [barge-in test](../../src/features/chat/barge-in.test.ts) checks that stopping completes before recognition starts. It does not deliver a pending response afterward. The model observes the command sent to the player. Actual microphone input, sound output and voice rollout availability were outside this test.

### [BOB-135](https://tasks.gmac.io/gmacko/issue/BOB-135) · A later turn overtakes a failed turn

[The outbox host](outbox.tear.ts) enqueues two turns on the same conversation and branch through [OodaConversationOutbox](../../src/features/chat/ooda-outbox.ts). It uses in-memory storage, deterministic IDs and times, and an append endpoint that returns HTTP 503 until recovery. Tear can flush, receive another flush in the same round, restore service or explicitly retry a failed item. `conversation-order` compares the keys received successfully by the endpoint followed by those still in the outbox with the original enqueue receipts. This checks order, loss and duplicate successful appends without simulating the retry policy.

1. Flush three times while the endpoint returns 503. The first turn reaches the default retry limit.
2. Recover and flush. Only the second turn is delivered. Tear reported `expected ["1","3"], observed ["3","1"]`. The first turn uses ID 2 for correlation.

Originally, each flush started with an empty set of blocked conversations and skipped failed items when selecting work. The [outbox tests](../../src/features/chat/ooda-outbox.test.ts) originally checked only one flush before retry. [The conversation hook](../../src/features/chat/hooks/use-ooda-conversation.ts) can flush again on connectivity changes or another send. This model covers the client append order for one conversation. It does not exercise restart, real storage, server deduplication or host completion.

## Search evidence

Both hosts use observations and fixture receipts only. Each command should now pass 100/100 trials. The original searches stopped on the first failure. The first pair allows two overlapping actions per step. The second pair serializes the actions.

```sh
pnpm --ignore-workspace run test:tear voice.tear.ts --seed 42 --runs 100
pnpm --ignore-workspace run test:tear outbox.tear.ts --seed 42 --runs 100
pnpm --ignore-workspace run test:tear voice.tear.ts --seed 137 --runs 100 --concurrency 1
pnpm --ignore-workspace run test:tear outbox.tear.ts --seed 137 --runs 100 --concurrency 1
```

| Model | Seed | First failing trial | Shortest observed sequence |
| --- | --- | --- | --- |
| Voice | 42 | 1 | `hold → grant` stayed at 2 steps after 5 shrink trials |
| Outbox | 42 | 11 | `flush × 3 → [flush \| recover]` shrank from 5 to 4 steps in 15 trials |
| Voice | 137 | 1 | `hold → grant` |
| Outbox | 137 | 7 | `flush × 3 → recover → flush` stayed at 5 steps after 10 shrink trials |

All four tokens reproduced with `--twice` before the repairs. The first two commands below are equivalent to the replay scripts. Keep the choice order unchanged when replaying.

```sh
pnpm --ignore-workspace run test:tear voice.tear.ts --test voice-barge-in --replay tpbt1_VFBCVAEBKF0RD4F5daICAAECAAAAAQACAAAAAQAAAAEAAgDzRuk2 --twice
pnpm --ignore-workspace run test:tear outbox.tear.ts --test chat-outbox --replay tpbt1_VFBCVAEB4gU53tq262QEAAADAAAAAQACAAAAAwAAAAEAAgAAAAMAAAABAAIAAAAEAAAAAgECAAIEAJ1ViLw --twice
pnpm --ignore-workspace run test:tear voice.tear.ts --test voice-barge-in --concurrency 1 --replay tpbt1_VFBCVAEB7DXhIwz6tBcCAAECAAAAAAAAAQAAAAAOfjpu --twice
pnpm --ignore-workspace run test:tear outbox.tear.ts --test chat-outbox --concurrency 1 --replay tpbt1_VFBCVAEBo0x9FeC7o08FAAADAAAAAAAAAwAAAAAAAAMAAAAAAAIEAAAAAAAAAwAAAADhHn6a --twice
```

## Controls and sensitivity

Both controls passed 100/100 trials (200 steps each) before and after temporary faults. A zero weight defers that action until no other choice is available. The first control grants playback before capture. The second restores the endpoint before flushing.

```sh
pnpm --ignore-workspace run test:tear voice.tear.ts --seed 42 --runs 100 --concurrency 1 --weight hold=0
pnpm --ignore-workspace run test:tear outbox.tear.ts --seed 42 --runs 100 --weight flush=0
```

For the original sensitivity check, each change was made separately, the corresponding control was run, its token replayed twice, and the original file restored.

- Omitting `this.player.pause()` in `OodaTtsController.stop` failed `silent-during-capture` on `grant → hold`.
- Replacing removal of one acknowledged item in `flushInternal` with `this.items = []` failed `conversation-order` on `[flush | recover]`. Only key 1 remained in the combined observation.

These fault tokens pass after restoration and on the repaired revision.

```sh
pnpm --ignore-workspace run test:tear voice.tear.ts --test voice-barge-in --concurrency 1 --replay tpbt1_VFBCVAEBKF0RD4F5daICAAACAAAAAAAAAQAAAAB7B_c0 --twice
pnpm --ignore-workspace run test:tear outbox.tear.ts --test chat-outbox --replay tpbt1_VFBCVAEBKF0RD4F5daIBAAADAAAAAgECAAIDAG8Ez68 --twice
```

The three original suites passed all 11 tests before adding the regressions. With the app's normal test dependencies and Vitest 5.1.1 available, run them from `apps/mobile-bob` with `vitest run --no-file-parallelism --maxWorkers=1 src/features/chat/barge-in.test.ts src/features/chat/ooda-outbox.test.ts src/features/chat/ooda-tts-controller.test.ts`. Bun runs Tear here. Its built-in test runner lacks the `vi.waitFor` used by two existing tests.
