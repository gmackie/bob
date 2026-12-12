import { describe, expect, it, vi } from "vitest";

import { beginVoiceCapture } from "./barge-in";
import { OodaTtsController } from "./ooda-tts-controller";
import type { OodaTtsAudioSource } from "./ooda-tts-controller";

function pendingGrant() {
  let resolve!: (source: OodaTtsAudioSource) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<OodaTtsAudioSource>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

function audioPlayer() {
  return {
    pause: vi.fn(),
    seekTo: vi.fn(() => Promise.resolve()),
    replace: vi.fn(),
    setPlaybackRate: vi.fn(),
    play: vi.fn(),
  };
}

describe("OODA TTS controller", () => {
  it("stops current audio before loading a fresh one-use grant", async () => {
    const calls: string[] = [];
    const requestSource = vi.fn((eventId: string) => {
      calls.push(`grant:${eventId}`);
      return Promise.resolve({ uri: `https://ooda.example/${eventId}`, headers: {} });
    });
    const player = {
      pause: vi.fn(() => calls.push("pause")),
      seekTo: vi.fn(() => {
        calls.push("seek");
        return Promise.resolve();
      }),
      replace: vi.fn(() => calls.push("replace")),
      setPlaybackRate: vi.fn(() => calls.push("rate")),
      play: vi.fn(() => calls.push("play")),
    };
    const controller = new OodaTtsController(player, requestSource);

    await controller.play("event-1", "manual");

    expect(calls).toEqual([
      "pause",
      "seek",
      "grant:event-1",
      "replace",
      "rate",
      "play",
    ]);
  });

  it("ignores a pending grant after hold-to-talk and allows a fresh Listen and replay", async () => {
    const source = { uri: "https://ooda.example/new", headers: {} };
    const grant = pendingGrant();
    const requestSource = vi.fn(() => Promise.resolve(source)).mockReturnValueOnce(grant.promise);
    const player = audioPlayer();
    const controller = new OodaTtsController(player, requestSource);
    const pending = controller.play("stale");
    await vi.waitFor(() => expect(requestSource).toHaveBeenCalledOnce());

    const startRecognition = vi.fn();
    await beginVoiceCapture({ stopPlayback: () => controller.stop(), startRecognition });
    expect(startRecognition).toHaveBeenCalledOnce();
    grant.resolve({ uri: "https://ooda.example/stale", headers: {} });
    await expect(pending).resolves.toBe(false);
    await controller.replay();
    expect(player.replace).not.toHaveBeenCalled();
    expect(player.play).not.toHaveBeenCalled();
    expect(requestSource).toHaveBeenCalledOnce();

    await expect(controller.play("fresh")).resolves.toBe(true);
    await controller.stop();
    await controller.replay();
    expect(requestSource).toHaveBeenCalledTimes(3);
    expect(requestSource).toHaveBeenLastCalledWith("fresh", "manual");
    expect(player.replace).toHaveBeenCalledWith(source);
    expect(player.play).toHaveBeenCalledTimes(2);
  });

  it("does not request a grant if stopped during the initial seek", async () => {
    const player = audioPlayer();
    const requestSource = vi.fn(() => Promise.resolve({ uri: "https://ooda.example/audio", headers: {} }));
    const controller = new OodaTtsController(player, requestSource);

    const pending = controller.play("stale");
    await controller.stop();
    await expect(pending).resolves.toBe(false);
    expect(requestSource).not.toHaveBeenCalled();
    expect(player.play).not.toHaveBeenCalled();
  });

  it("ignores a superseded grant failure but reports an active failure", async () => {
    const stale = pendingGrant();
    const player = audioPlayer();
    const requestSource = vi.fn(() => Promise.resolve({ uri: "https://ooda.example/new", headers: {} }))
      .mockReturnValueOnce(stale.promise);
    const controller = new OodaTtsController(player, requestSource);
    const pending = controller.play("old");
    await vi.waitFor(() => expect(requestSource).toHaveBeenCalledOnce());
    await controller.play("new");

    stale.reject(new Error("expired"));
    await expect(pending).resolves.toBe(false);
    expect(player.play).toHaveBeenCalledOnce();
    requestSource.mockRejectedValueOnce(new Error("denied"));
    await expect(controller.play("unavailable")).rejects.toThrow("denied");
  });

  it("requests a new grant on replay and caps playback rate at supported values", async () => {
    const requestSource = vi.fn(() => Promise.resolve({
      uri: "https://ooda.example/audio",
      headers: {},
    }));
    const player = audioPlayer();
    const controller = new OodaTtsController(player, requestSource);

    controller.setRate(1.5);
    await controller.play("event-1", "automatic");
    await controller.replay();

    expect(requestSource).toHaveBeenNthCalledWith(1, "event-1", "automatic");
    expect(requestSource).toHaveBeenNthCalledWith(2, "event-1", "manual");
    expect(player.setPlaybackRate).toHaveBeenLastCalledWith(1.5, "medium");
    expect(() => controller.setRate(3)).toThrow("Unsupported TTS playback rate");
  });
});
