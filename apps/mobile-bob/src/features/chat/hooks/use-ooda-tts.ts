import { useAudioPlayer, useAudioPlayerStatus } from "expo-audio";
import { useCallback, useEffect, useMemo, useState } from "react";

import { OodaTtsController } from "../ooda-tts-controller";
import type {
  OodaTtsAudioSource,
  OodaTtsPlaybackRate,
  OodaTtsRequestMode,
} from "../ooda-tts-controller";

const playbackRates: OodaTtsPlaybackRate[] = [1, 1.25, 1.5, 2];

export function useOodaTts(
  requestSource: (
    eventId: string,
    requestMode: OodaTtsRequestMode,
  ) => Promise<OodaTtsAudioSource>,
) {
  const player = useAudioPlayer(null, { updateInterval: 250 });
  const status = useAudioPlayerStatus(player);
  const controller = useMemo(
    () => new OodaTtsController(player, requestSource),
    [player, requestSource],
  );
  const [activeEventId, setActiveEventId] = useState<string | null>(null);
  const [rate, setRate] = useState<OodaTtsPlaybackRate>(1);
  const [requesting, setRequesting] = useState<OodaTtsController | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => () => controller.cancelPending(), [controller]);

  const play = useCallback(async (
    eventId: string,
    requestMode: OodaTtsRequestMode = "manual",
  ) => {
    setError(null);
    setRequesting(controller);
    try {
      const started = await controller.play(eventId, requestMode);
      if (!started) return;
      setActiveEventId(eventId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
    setRequesting(null);
  }, [controller]);

  const stop = useCallback(async () => {
    setRequesting(null);
    await controller.stop();
  }, [controller]);

  const replay = useCallback(async () => {
    if (activeEventId) await play(activeEventId, "manual");
  }, [activeEventId, play]);

  const cycleRate = useCallback(() => {
    const index = playbackRates.indexOf(rate);
    const next = playbackRates[(index + 1) % playbackRates.length] ?? 1;
    controller.setRate(next);
    setRate(next);
  }, [controller, rate]);

  return {
    activeEventId,
    rate,
    isPlaying: status.playing,
    isBuffering: status.isBuffering || requesting === controller,
    error,
    play,
    stop,
    replay,
    cycleRate,
  };
}
