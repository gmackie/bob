export type OodaTtsPlaybackRate = 1 | 1.25 | 1.5 | 2;
export type OodaTtsRequestMode = "automatic" | "manual";

export interface OodaTtsAudioSource {
  uri: string;
  headers: Record<string, string>;
}

export interface OodaTtsPlayer {
  pause(): void;
  seekTo(seconds: number): Promise<void>;
  replace(source: OodaTtsAudioSource): void;
  setPlaybackRate(rate: number, pitchCorrectionQuality?: "low" | "medium" | "high"): void;
  play(): void;
}

export class OodaTtsController {
  private activeEventId: string | null = null;
  private rate: OodaTtsPlaybackRate = 1;
  private requestId = 0;

  constructor(
    private readonly player: OodaTtsPlayer,
    private readonly requestSource: (
      eventId: string,
      requestMode: OodaTtsRequestMode,
    ) => Promise<OodaTtsAudioSource>,
  ) {}

  get playbackRate(): OodaTtsPlaybackRate {
    return this.rate;
  }

  setRate(rate: number): void {
    if (rate !== 1 && rate !== 1.25 && rate !== 1.5 && rate !== 2) {
      throw new Error("Unsupported TTS playback rate");
    }
    this.rate = rate;
    this.player.setPlaybackRate(rate, "medium");
  }

  cancelPending(): void {
    this.requestId++;
  }

  stop(): Promise<void> {
    this.cancelPending();
    return this.pauseAndRewind();
  }

  private async pauseAndRewind(): Promise<void> {
    this.player.pause();
    await this.player.seekTo(0);
  }

  /** A stop or newer Listen can supersede either the seek or the grant. */
  async play(
    eventId: string,
    requestMode: OodaTtsRequestMode = "manual",
  ): Promise<boolean> {
    const requestId = ++this.requestId;
    try {
      await this.pauseAndRewind();
      if (requestId !== this.requestId) return false;
      const source = await this.requestSource(eventId, requestMode);
      if (requestId !== this.requestId) return false;
      this.player.replace(source);
      this.player.setPlaybackRate(this.rate, "medium");
      this.player.play();
      this.activeEventId = eventId;
      return true;
    } catch (error) {
      if (requestId !== this.requestId) return false;
      throw error;
    }
  }

  async replay(): Promise<void> {
    if (!this.activeEventId) return;
    await this.play(this.activeEventId, "manual");
  }
}
