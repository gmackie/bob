# Bob mobile chat ordering

[BOB-132](https://tasks.gmac.io/gmacko/issue/BOB-132) found two reproducible failures in the chat code at [c49ef9d9](https://github.com/gmackie/bob/commit/c49ef9d92aec0e8e95aa9f113db9eb33dff9928c). Both also occur with a single action per step. These tests leave the failures visible and run separately from the app's Vitest suite.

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

Stay in this directory for all commands below. Each replay script runs the seed 42 token with `--twice`. On this revision each prints `reproduced the failure` and exits 1. Run them separately.

```sh
pnpm --ignore-workspace run replay:voice
pnpm --ignore-workspace run replay:outbox
```

## What failed

### [BOB-134](https://tasks.gmac.io/gmacko/issue/BOB-134) · Playback starts during voice capture

[The voice host](voice.tear.ts) starts a real [controller](../../src/features/chat/ooda-tts-controller.ts) request as if a user tapped Listen. It holds the audio grant pending and lets Tear order the response and [hold-to-talk](../../src/features/chat/barge-in.ts). The player and recognition adapters record calls. `granted-speech-plays` requires normal playback after the grant. `silent-during-capture` requires silence once recognition starts.

1. Hold to talk. The controller pauses and seeks, then recognition starts.
2. Resolve the original grant. The earlier `play()` resumes and calls the player while recognition is active. Tear reported `expected false, observed true`.

[ChatScreenView](../../src/features/chat/chat-screen.tsx) connects Listen to manual playback and passes `tts.stop` to [VoiceInputBar](../../src/features/chat/components/voice-input-bar.tsx). The [existing test](../../src/features/chat/barge-in.test.ts) checks that stopping completes before recognition starts. It does not deliver a pending response afterward. The model observes the command sent to the player. Actual microphone input, sound output and voice rollout availability were outside this test.

### [BOB-135](https://tasks.gmac.io/gmacko/issue/BOB-135) · A later turn overtakes a failed turn

[The outbox host](outbox.tear.ts) enqueues two turns on the same conversation and branch through [OodaConversationOutbox](../../src/features/chat/ooda-outbox.ts). It uses in-memory storage, deterministic IDs and times, and an append endpoint that returns HTTP 503 until recovery. Tear can flush, receive another flush in the same round, restore service or explicitly retry a failed item. `conversation-order` compares the keys received successfully by the endpoint followed by those still in the outbox with the original enqueue receipts. This checks order, loss and duplicate successful appends without simulating the retry policy.

1. Flush three times while the endpoint returns 503. The first turn reaches the default retry limit.
2. Recover and flush. Only the second turn is delivered. Tear reported `expected ["1","3"], observed ["3","1"]`. The first turn uses ID 2 for correlation.

The next flush starts with an empty set of blocked conversations and skips failed items when selecting work. The [existing test](../../src/features/chat/ooda-outbox.test.ts) requires later turns to stay blocked but checks only one flush before retry. [The conversation hook](../../src/features/chat/hooks/use-ooda-conversation.ts) can flush again on connectivity changes or another send. This model covers the client append order for one conversation. It does not exercise restart, real storage, server deduplication or host completion.

## Search evidence

Both hosts use observations and fixture receipts only. Searches stop on the first failure. The cap was 100 trials per command. The first pair allows two overlapping actions per step. The second pair serializes the actions.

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

All four tokens reproduced with `--twice`. The first two commands below are equivalent to the replay scripts. Keep the choice order unchanged when replaying.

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

For sensitivity, each change was made separately, the corresponding control was run, its token replayed twice, and the original file restored.

- Omitting `this.player.pause()` in `OodaTtsController.stop` failed `silent-during-capture` on `grant → hold`.
- Replacing removal of one acknowledged item in `flushInternal` with `this.items = []` failed `conversation-order` on `[flush | recover]`. Only key 1 remained in the combined observation.

These fault tokens now **pass** on the unmodified product code.

```sh
pnpm --ignore-workspace run test:tear voice.tear.ts --test voice-barge-in --concurrency 1 --replay tpbt1_VFBCVAEBKF0RD4F5daICAAACAAAAAAAAAQAAAAB7B_c0 --twice
pnpm --ignore-workspace run test:tear outbox.tear.ts --test chat-outbox --replay tpbt1_VFBCVAEBKF0RD4F5daIBAAADAAAAAgECAAIDAG8Ez68 --twice
```

The three existing suites also passed all 11 tests with Vitest 5.1.1. With the app's normal test dependencies available, run them from `apps/mobile-bob` with `vitest run --no-file-parallelism --maxWorkers=1 src/features/chat/barge-in.test.ts src/features/chat/ooda-outbox.test.ts src/features/chat/ooda-tts-controller.test.ts`. Bun runs Tear here. Its built-in test runner lacks the `vi.waitFor` used by two existing tests.
