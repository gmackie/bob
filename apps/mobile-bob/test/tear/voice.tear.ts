import { choice, expect, host, test } from "@anomaly/tear/mbt";

import { beginVoiceCapture } from "../../src/features/chat/barge-in";
import { OodaTtsController } from "../../src/features/chat/ooda-tts-controller";

type Action = { op: "grant" | "hold" };
type Snapshot = { granted: boolean; playing: boolean; listening: boolean };

async function open() {
  const audio = { granted: false, playing: false, listening: false };
  const requested = Promise.withResolvers<void>();
  const grant = Promise.withResolvers<void>();
  const controller = new OodaTtsController(
    {
      pause() {
        audio.playing = false;
      },
      seekTo: () => Promise.resolve(),
      replace() {},
      setPlaybackRate() {},
      play() {
        audio.playing = true;
      },
    },
    async () => {
      requested.resolve();
      await grant.promise;
      return { uri: "https://example.invalid/voice", headers: {} };
    },
  );

  // The user has tapped Listen. Keep the actual play() in flight until the reply.
  const playback = controller.play("reply");
  await Promise.race([requested.promise, playback]);
  return { audio, controller, grant, playback };
}

const voice = host<Awaited<ReturnType<typeof open>>, Action, void, Snapshot>({
  open,
  async act({ audio, controller, grant, playback }, { op }) {
    if (op === "grant") {
      audio.granted = true;
      grant.resolve();
      await playback;
    } else {
      await beginVoiceCapture({
        stopPlayback: () => controller.stop(),
        startRecognition() {
          audio.listening = true;
        },
      });
    }
  },
  observe: ({ audio }) => ({ ...audio }),
  async close({ grant, playback }) {
    grant.resolve();
    await playback;
  },
});

export default test<Action, undefined, { voice: typeof voice }>({
  id: "voice-barge-in",
  maxSteps: 2,
  concurrency: 2,
  hosts: { voice },
  choices({ snapshots: { voice } }) {
    const actions: Action[] = [];
    if (!voice.granted) actions.push({ op: "grant" });
    if (!voice.listening) actions.push({ op: "hold" });
    return actions.map((action) => choice(action));
  },
  act(w, action) {
    w.hosts.voice.send(action);
  },
  check({ snapshots: { voice } }) {
    if (voice.listening) {
      expect(voice.playing, "silent-during-capture").toEqual(false);
    } else if (voice.granted) {
      expect(voice.playing, "granted-speech-plays").toEqual(true);
    }
  },
});
