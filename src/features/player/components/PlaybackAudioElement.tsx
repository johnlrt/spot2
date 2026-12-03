import { useEffect, useLayoutEffect, useRef } from "react";
import type { MutableRefObject, SyntheticEvent } from "react";
import type { ListeningOutcome } from "../listeningHistory";
import type { Song } from "../../library/song.types";
import { getSongPlaybackSourceKey } from "../../library";
import { PcmPlaybackEngine, type PcmEngineTransitionDetail } from "../engine/pcmPlaybackEngine";

export type PlaybackAudioElementProps = {
  audioRef: MutableRefObject<HTMLAudioElement | null>;
  pcmEngineRef?: MutableRefObject<PcmPlaybackEngine | null>;
  currentSong: Song | null;
  songRef: MutableRefObject<Song | null>;
  pendingPlayRef: MutableRefObject<boolean>;
  playbackUrlCacheRef: MutableRefObject<{ delete(key: string): boolean }>;
  timeRef: MutableRefObject<number>;
  handleCanPlay: () => unknown;
  handlePlaying: () => unknown;
  handleAudioPause?: () => unknown;
  handleAudioTimeUpdate?: (event: SyntheticEvent<HTMLAudioElement>) => unknown;
  handleAudioEnded?: () => unknown;
  onGaplessAdvance?: (detail: PcmEngineTransitionDetail) => unknown;
  onCrossfadeComplete?: (detail: PcmEngineTransitionDetail) => unknown;
  setIsPlaying: (playing: boolean) => void;
  saveDuration: (duration: number) => unknown;
  tickPlayCountTracker: (time: number) => unknown;
  markSongCompletedForPlayCount: (song: Song | null) => unknown;
  patchSongLocal: (songId: string, patch: Partial<Song>) => Promise<unknown> | unknown;
  playNext: (automatic?: boolean, source?: string) => unknown;
  setPlayerError: (message: string) => void;
  getAudioErrorText: (audio: HTMLAudioElement | null) => string;
  setStatusText: (message: string) => void;
  resetPlayCountTracker: (outcome?: Exclude<ListeningOutcome, "active">) => unknown;
  handleListeningSeek: () => unknown;
  handleSeekStart?: () => unknown;
  handleSeekComplete?: () => unknown;
  onPlaybackError?: () => unknown;
  stopFade: () => unknown;
  stopCrossfadeAuto?: () => unknown;
  stopProgressLoop: () => unknown;
};

export default function PlaybackAudioElement(props: PlaybackAudioElementProps) {
  const {
    audioRef, pcmEngineRef, currentSong, songRef, pendingPlayRef, playbackUrlCacheRef, timeRef,
    handleCanPlay, handlePlaying, handleAudioPause, handleAudioTimeUpdate, handleAudioEnded,
    setIsPlaying, saveDuration, tickPlayCountTracker, markSongCompletedForPlayCount, patchSongLocal,
    playNext, setPlayerError, getAudioErrorText, setStatusText, resetPlayCountTracker,
    handleListeningSeek, handleSeekStart, handleSeekComplete, onPlaybackError, stopFade, stopCrossfadeAuto, stopProgressLoop
  } = props;

  const fallbackAudioRef = useRef<HTMLAudioElement | null>(null);
  const activePcmEngineRef = useRef<PcmPlaybackEngine | null>(null);
  const degradedToHtmlRef = useRef(false);
  const propsRef = useRef(props);
  propsRef.current = props;

  useLayoutEffect(() => {
    const canUsePcm =
      !degradedToHtmlRef.current &&
      typeof window !== "undefined" &&
      typeof window.localitfy?.playbackEngineOpen === "function" &&
      typeof AudioWorkletNode === "function";

    if (!canUsePcm) {
      audioRef.current = fallbackAudioRef.current;
      if (pcmEngineRef) pcmEngineRef.current = null;
      return;
    }

    const engine = new PcmPlaybackEngine({
      onCanPlay: () => propsRef.current.handleCanPlay(),
      onPlaying: () => propsRef.current.handlePlaying(),
      onPlay: () => {
        if (!propsRef.current.pendingPlayRef.current) return;
        propsRef.current.pendingPlayRef.current = false;
        propsRef.current.setIsPlaying(true);
      },
      onPause: () => {
        const latest = propsRef.current;
        if (typeof latest.handleAudioPause === "function") {
          latest.handleAudioPause();
          return;
        }
        if (!latest.audioRef.current?.ended) latest.setIsPlaying(false);
      },
      onLoadedMetadata: (duration) => propsRef.current.saveDuration(duration),
      onDurationChange: (duration) => propsRef.current.saveDuration(duration),
      onSeeking: () => {
        propsRef.current.handleSeekStart?.();
        propsRef.current.handleListeningSeek();
      },
      onSeeked: () => {
        propsRef.current.handleSeekComplete?.();
        propsRef.current.handleListeningSeek();
      },
      onTimeUpdate: (nextTime) => {
        const latest = propsRef.current;
        const facade = latest.audioRef.current;
        if (typeof latest.handleAudioTimeUpdate === "function" && facade) {
          latest.handleAudioTimeUpdate({ currentTarget: facade, target: facade } as unknown as SyntheticEvent<HTMLAudioElement>);
          return;
        }
        latest.timeRef.current = nextTime;
        latest.tickPlayCountTracker(nextTime);
      },
      onEnded: () => {
        const latest = propsRef.current;
        if (typeof latest.handleAudioEnded === "function") {
          latest.handleAudioEnded();
          return;
        }
        const endedSong = latest.songRef.current || latest.currentSong;
        latest.markSongCompletedForPlayCount(endedSong);
        if (endedSong?.id) void latest.patchSongLocal(endedSong.id, { playbackPosition: 0 });
        latest.playNext(true, "auto");
      },
      onGaplessAdvance: (detail) => {
        propsRef.current.onGaplessAdvance?.(detail);
      },
      onCrossfadeComplete: (detail) => {
        propsRef.current.onCrossfadeComplete?.(detail);
      },
      onError: () => {
        const latest = propsRef.current;
        if (latest.onPlaybackError?.() === true) return;
        const audio = latest.audioRef.current;
        const failedSong = latest.songRef.current || latest.currentSong;
        const failedCacheKey = getSongPlaybackSourceKey(failedSong);
        if (failedCacheKey) latest.playbackUrlCacheRef.current.delete(failedCacheKey);
        latest.setPlayerError(latest.getAudioErrorText(audio));
        latest.setStatusText("playback error");
        latest.setIsPlaying(false);
        latest.pendingPlayRef.current = false;
        latest.resetPlayCountTracker("error");
        latest.stopFade();
        latest.stopCrossfadeAuto?.();
        latest.stopProgressLoop();
        window.localitfy?.clearDiscordActivity?.().catch(() => undefined);
      },
      onFallbackToHtmlAudio: (reason) => {
        console.warn("[localtify pcm engine] falling back to HTML audio:", reason);
        degradedToHtmlRef.current = true;
        const latest = propsRef.current;
        const previousFacade = activePcmEngineRef.current?.asMediaElement();
        const savedUrl = previousFacade?.src || "";
        const wantPlay = Boolean(previousFacade && !previousFacade.paused) || latest.pendingPlayRef.current;
        activePcmEngineRef.current?.destroy();
        activePcmEngineRef.current = null;
        if (latest.pcmEngineRef) latest.pcmEngineRef.current = null;
        const domAudio = fallbackAudioRef.current;
        latest.audioRef.current = domAudio;
        if (domAudio && savedUrl) {
          domAudio.src = savedUrl;
          domAudio.load();
          if (wantPlay) {
            latest.pendingPlayRef.current = true;
            void domAudio.play().catch(() => undefined);
          }
        }
      }
    });

    activePcmEngineRef.current = engine;
    if (pcmEngineRef) pcmEngineRef.current = engine;
    audioRef.current = engine.asMediaElement();
    const songHint = propsRef.current.songRef.current || propsRef.current.currentSong;
    if (songHint?.filePath) {
      engine.setCurrentTrackHint({ songId: songHint.id, filePath: songHint.filePath, duration: songHint.duration });
    }

    return () => {
      activePcmEngineRef.current = null;
      if (pcmEngineRef) pcmEngineRef.current = null;
      audioRef.current = fallbackAudioRef.current;
      engine.destroy();
    };
  }, [audioRef, pcmEngineRef]);

  useEffect(() => {
    const engine = activePcmEngineRef.current;
    if (!engine) return;
    if (currentSong?.filePath) {
      engine.setCurrentTrackHint({ songId: currentSong.id, filePath: currentSong.filePath, duration: currentSong.duration });
    } else {
      engine.setCurrentTrackHint(null);
    }
  }, [currentSong?.id, currentSong?.filePath, currentSong?.duration]);

  return (
    <audio
      ref={(element) => {
        fallbackAudioRef.current = element;
        if (!activePcmEngineRef.current) {
          audioRef.current = element;
        }
      }}
      preload="auto"
      crossOrigin="anonymous"
      onSeeking={() => { handleSeekStart?.(); handleListeningSeek(); }}
      onSeeked={() => { handleSeekComplete?.(); handleListeningSeek(); }}
      onCanPlay={handleCanPlay}
      onPlaying={handlePlaying}
      onPlay={() => {
        if (!pendingPlayRef.current) return;
        pendingPlayRef.current = false;
        setIsPlaying(true);
      }}
      onPause={() => {
        if (typeof handleAudioPause === "function") { handleAudioPause(); return; }
        if (!audioRef.current?.ended) setIsPlaying(false);
      }}
      onLoadedMetadata={(event: SyntheticEvent<HTMLAudioElement>) => saveDuration(event.currentTarget.duration)}
      onDurationChange={(event: SyntheticEvent<HTMLAudioElement>) => saveDuration(event.currentTarget.duration)}
      onTimeUpdate={(event: SyntheticEvent<HTMLAudioElement>) => {
        if (typeof handleAudioTimeUpdate === "function") { handleAudioTimeUpdate(event); return; }
        const nextTime = event.currentTarget.currentTime;
        timeRef.current = nextTime;
        tickPlayCountTracker(nextTime);
      }}
      onEnded={() => {
        if (typeof handleAudioEnded === "function") { handleAudioEnded(); return; }
        const endedSong = songRef.current || currentSong;
        markSongCompletedForPlayCount(endedSong);
        if (endedSong?.id) void patchSongLocal(endedSong.id, { playbackPosition: 0 });
        playNext(true, "auto");
      }}
      onError={() => {
        if (onPlaybackError?.() === true) return;
        const audio = audioRef.current;
        const failedSong = songRef.current || currentSong;
        const failedCacheKey = getSongPlaybackSourceKey(failedSong);
        if (failedCacheKey) playbackUrlCacheRef.current.delete(failedCacheKey);
        setPlayerError(getAudioErrorText(audio));
        setStatusText("playback error");
        setIsPlaying(false);
        pendingPlayRef.current = false;
        resetPlayCountTracker("error");
        stopFade();
        if (typeof stopCrossfadeAuto === "function") stopCrossfadeAuto();
        stopProgressLoop();
        window.localitfy.clearDiscordActivity().catch(() => undefined);
      }}
    />
  );
}
