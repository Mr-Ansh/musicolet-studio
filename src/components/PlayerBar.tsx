import {
  FileText,
  Gauge,
  Heart,
  Maximize2,
  Pause,
  Play,
  Repeat,
  Repeat1,
  RotateCcw,
  RotateCw,
  Shuffle,
  SkipBack,
  SkipForward,
  Sliders,
  Tag,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  getPlaybackPositionSec,
  playerActions,
  usePlaybackPosition,
  usePlayerStore,
  useTrackMap,
} from "../store/usePlayerStore";
import { formatTime } from "../utils/format";
import { CoverArt } from "./CoverArt";

const SPEED_PRESETS = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0];
const SPEED_MIN = 0.5;
const SPEED_MAX = 2.0;

function formatSpeedLabel(speed: number): string {
  return `${speed.toFixed(2).replace(/(\.\d)0$/, "$1")}x`;
}

interface GradientSliderProps {
  value: number;
  min: number;
  max: number;
  step: number;
  ariaLabel: string;
  title?: string;
  className?: string;
  alwaysShowThumb?: boolean;
  wheelStep?: number;
  formatTooltip?: (val: number) => string;
  onPreviewChange?: (val: number | null) => void;
  onChange: (value: number) => void;
}

function GradientSlider({
  value,
  min,
  max,
  step,
  ariaLabel,
  title,
  className = "w-full",
  alwaysShowThumb = false,
  wheelStep,
  formatTooltip,
  onPreviewChange,
  onChange,
}: GradientSliderProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const draggingValRef = useRef<number | null>(null);
  const [draggingVal, setDraggingVal] = useState<number | null>(null);
  const [hovered, setHovered] = useState(false);

  const clampAndSnap = (raw: number) => {
    const clamped = Math.min(max, Math.max(min, raw));
    const steps = Math.round((clamped - min) / step);
    const snapped = min + steps * step;
    return Math.min(max, Math.max(min, Number(snapped.toFixed(4))));
  };

  const calcFromClientX = (clientX: number) => {
    const el = trackRef.current;
    if (!el) return value;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return value;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return clampAndSnap(min + ratio * (max - min));
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore pointer capture failures on synthetic events
    }
    const next = calcFromClientX(e.clientX);
    draggingValRef.current = next;
    setDraggingVal(next);
    onPreviewChange?.(next);
    onChange(next);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (draggingValRef.current === null) return;
    const next = calcFromClientX(e.clientX);
    draggingValRef.current = next;
    setDraggingVal(next);
    onPreviewChange?.(next);
    onChange(next);
  };

  const finishDrag = (
    el: HTMLDivElement | null,
    pointerId: number | undefined,
    commitVal: number | null,
  ) => {
    if (draggingValRef.current === null) return;
    draggingValRef.current = null;
    setDraggingVal(null);
    onPreviewChange?.(null);
    if (el && pointerId !== undefined) {
      try {
        if (el.hasPointerCapture(pointerId)) {
          el.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore release errors
      }
    }
    if (commitVal !== null) {
      onChange(commitVal);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      onChange(clampAndSnap(value - step));
    } else if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      onChange(clampAndSnap(value + step));
    } else if (e.key === "Home") {
      e.preventDefault();
      e.stopPropagation();
      onChange(min);
    } else if (e.key === "End") {
      e.preventDefault();
      e.stopPropagation();
      onChange(max);
    }
  };

  const isDragging = draggingVal !== null;
  const displayVal = draggingVal ?? value;
  const pct = max > min ? Math.max(0, Math.min(100, ((displayVal - min) / (max - min)) * 100)) : 0;

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={0}
      aria-label={ariaLabel}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={displayVal}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => finishDrag(e.currentTarget, e.pointerId, calcFromClientX(e.clientX))}
      onPointerCancel={(e) => finishDrag(e.currentTarget, e.pointerId, null)}
      onLostPointerCapture={() => {
        if (draggingValRef.current !== null) {
          finishDrag(null, undefined, null);
        }
      }}
      onWheel={
        wheelStep
          ? (e) => {
              const delta = e.deltaY < 0 ? wheelStep : -wheelStep;
              onChange(clampAndSnap(value + delta));
            }
          : undefined
      }
      onKeyDown={handleKeyDown}
      className={`group relative h-5 flex items-center cursor-pointer touch-none focus:outline-none ${className}`}
      title={title}
    >
      {formatTooltip && (isDragging || hovered) && (
        <div
          className="absolute -top-7 -translate-x-1/2 px-1.5 py-0.5 rounded-md glass-popover text-[10px] font-medium tabular-nums text-[var(--text-primary)] pointer-events-none z-20"
          style={{ left: `clamp(14px, ${pct}%, calc(100% - 14px))` }}
        >
          {formatTooltip(displayVal)}
        </div>
      )}

      <div
        className={`relative w-full rounded-full bg-[var(--slider-track-bg)] overflow-visible transition-[height] duration-150 ${
          alwaysShowThumb || isDragging ? "h-1.5" : "h-1 group-hover:h-1.5"
        }`}
      >
        <div
          className="h-full rounded-full"
          style={{
            width: `${pct}%`,
            background: "linear-gradient(90deg, rgba(var(--accent-rgb), 0.78), var(--accent))",
            boxShadow: pct > 1 ? "0 0 8px rgba(var(--accent-rgb), 0.35)" : undefined,
          }}
        />
        <div
          className={`absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3 h-3 rounded-full bg-white border-2 border-[var(--accent)] shadow-[0_2px_6px_rgba(0,0,0,0.4)] pointer-events-none transition-all duration-150 ${
            isDragging
              ? "opacity-100 scale-115"
              : alwaysShowThumb
                ? "opacity-100 scale-100 group-hover:scale-110"
                : "opacity-0 group-hover:opacity-100 scale-95 group-hover:scale-100"
          }`}
          style={{ left: `${pct}%` }}
        />
      </div>
    </div>
  );
}

function PlayerSeekSection({
  trackId,
  duration,
  isPlaying,
  loopA,
  loopB,
}: {
  trackId: string | null;
  duration: number;
  isPlaying: boolean;
  loopA: number | null;
  loopB: number | null;
}) {
  const positionSec = usePlaybackPosition();
  const hasTrack = Boolean(trackId);

  const seekTrackRef = useRef<HTMLDivElement>(null);
  const draggingPosRef = useRef<number | null>(null);
  const [draggingPos, setDraggingPos] = useState<number | null>(null);
  const [hoverTime, setHoverTime] = useState<{ pct: number; sec: number } | null>(null);

  const isSeeking = draggingPos !== null && hasTrack && duration > 0;
  const displayPos = isSeeking ? draggingPos : positionSec;
  const progressPct =
    duration > 0 ? Math.min(100, Math.max(0, (displayPos / duration) * 100)) : 0;

  // Clear stale drag state if the track changes or unloads mid-scrub
  useEffect(() => {
    draggingPosRef.current = null;
    setDraggingPos(null);
    setHoverTime(null);
  }, [trackId]);

  const loopAPct =
    hasTrack && loopA != null && duration > 0
      ? Math.min(100, Math.max(0, (loopA / duration) * 100))
      : null;
  const loopBPct =
    hasTrack && loopB != null && duration > 0
      ? Math.min(100, Math.max(0, (loopB / duration) * 100))
      : null;
  const markersClose =
    loopAPct !== null && loopBPct !== null && Math.abs(loopBPct - loopAPct) < 6;

  const calcSeekFromClientX = (clientX: number) => {
    const el = seekTrackRef.current;
    if (!el || duration <= 0) return { pct: 0, sec: 0 };
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return { pct: 0, sec: 0 };
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return { pct: ratio * 100, sec: ratio * duration };
  };

  const isPointerInsideElement = (el: HTMLElement, clientX: number, clientY: number) => {
    const rect = el.getBoundingClientRect();
    return (
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    );
  };

  const handleSeekPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!hasTrack || duration <= 0) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore pointer capture failures on synthetic events
    }
    const { pct, sec } = calcSeekFromClientX(e.clientX);
    draggingPosRef.current = sec;
    setDraggingPos(sec);
    setHoverTime({ pct, sec });
  };

  const handleSeekPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!hasTrack || duration <= 0) return;
    const { pct, sec } = calcSeekFromClientX(e.clientX);
    if (draggingPosRef.current !== null) {
      draggingPosRef.current = sec;
      setDraggingPos(sec);
      setHoverTime({ pct, sec });
    } else {
      setHoverTime({ pct, sec });
    }
  };

  const endSeekDrag = (
    el: HTMLDivElement | null,
    pointerId: number | undefined,
    commitSec: number | null,
    keepHover: boolean,
  ) => {
    if (draggingPosRef.current === null) return;
    draggingPosRef.current = null;
    setDraggingPos(null);
    if (!keepHover) {
      setHoverTime(null);
    }
    if (el && pointerId !== undefined) {
      try {
        if (el.hasPointerCapture(pointerId)) {
          el.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore release errors
      }
    }
    if (commitSec !== null) {
      void playerActions.seek(commitSec);
    }
  };

  const handleSeekPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (draggingPosRef.current === null) return;
    const { pct, sec } = calcSeekFromClientX(e.clientX);
    const inside = isPointerInsideElement(e.currentTarget, e.clientX, e.clientY);
    if (inside) {
      setHoverTime({ pct, sec });
    }
    endSeekDrag(e.currentTarget, e.pointerId, sec, inside);
  };

  const handleSeekPointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    endSeekDrag(e.currentTarget, e.pointerId, null, false);
  };

  const handleSeekLostCapture = () => {
    if (draggingPosRef.current !== null) {
      endSeekDrag(null, undefined, null, false);
    }
  };

  const handleSeekKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!hasTrack || duration <= 0) return;
    const cur = getPlaybackPositionSec();
    if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      void playerActions.seek(Math.max(0, cur - 5));
    } else if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      void playerActions.seek(Math.min(duration, cur + 5));
    } else if (e.key === "Home") {
      e.preventDefault();
      e.stopPropagation();
      void playerActions.seek(0);
    } else if (e.key === "End") {
      e.preventDefault();
      e.stopPropagation();
      void playerActions.seek(duration);
    }
  };

  const tooltipSec = isSeeking ? draggingPos : hoverTime?.sec ?? 0;
  const tooltipPct = isSeeking ? progressPct : hoverTime?.pct ?? 0;
  const showSeekTooltip = Boolean(hasTrack && duration > 0 && (isSeeking || hoverTime));

  return (
    <>
      <span className="text-[11px] tabular-nums text-[var(--text-secondary)] w-10 text-right shrink-0">
        {formatTime(displayPos)}
      </span>

      <div
        ref={seekTrackRef}
        role="slider"
        tabIndex={hasTrack && duration > 0 ? 0 : -1}
        aria-label="Playback position"
        aria-valuemin={0}
        aria-valuemax={Math.max(0, Math.floor(duration))}
        aria-valuenow={Math.floor(displayPos)}
        onPointerDown={handleSeekPointerDown}
        onPointerMove={handleSeekPointerMove}
        onPointerUp={handleSeekPointerUp}
        onPointerCancel={handleSeekPointerCancel}
        onLostPointerCapture={handleSeekLostCapture}
        onPointerLeave={() => {
          if (draggingPosRef.current === null) {
            setHoverTime(null);
          }
        }}
        onKeyDown={handleSeekKeyDown}
        className={`group relative flex-1 h-5 flex items-center touch-none focus:outline-none ${
          hasTrack && duration > 0 ? "cursor-pointer" : "cursor-default opacity-60"
        }`}
      >
        {showSeekTooltip && (
          <div
            className="absolute -top-7 -translate-x-1/2 px-2 py-0.5 rounded-lg glass-popover text-[10px] font-medium tabular-nums text-[var(--text-primary)] pointer-events-none z-20"
            style={{ left: `clamp(20px, ${tooltipPct}%, calc(100% - 20px))` }}
          >
            {formatTime(tooltipSec)}
          </div>
        )}

        <div
          className={`relative w-full rounded-full bg-[var(--slider-track-bg)] overflow-visible transition-[height] duration-150 ${
            isSeeking ? "h-1.5" : "h-1 group-hover:h-1.5"
          }`}
        >
          {loopAPct !== null && loopBPct !== null && loopBPct > loopAPct && (
            <div
              className="absolute top-0 bottom-0 rounded-full bg-amber-400/40 shadow-[0_0_8px_rgba(251,191,36,0.35)]"
              style={{ left: `${loopAPct}%`, width: `${loopBPct - loopAPct}%` }}
            />
          )}

          <div
            className={`h-full rounded-full ${
              isSeeking ? "transition-none" : "transition-[width] duration-75"
            }`}
            style={{
              width: `${progressPct}%`,
              background:
                "linear-gradient(90deg, var(--accent), rgba(var(--accent-2-rgb), 0.92))",
              boxShadow:
                hasTrack && (isPlaying || isSeeking)
                  ? "0 0 10px rgba(var(--accent-rgb), 0.4)"
                  : undefined,
            }}
          />

          {loopAPct !== null && (
            <div
              className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-[2px] h-3.5 rounded-full bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.85)] pointer-events-none z-10"
              style={{ left: `${loopAPct}%` }}
            >
              <span
                className={`absolute top-full mt-0.5 px-1 py-[1px] rounded text-[8.5px] leading-none font-bold bg-amber-400 text-zinc-950 shadow-sm ${
                  markersClose
                    ? "-translate-x-full -ml-[1px]"
                    : loopAPct < 3
                      ? "translate-x-0"
                      : loopAPct > 97
                        ? "-translate-x-full"
                        : "-translate-x-1/2"
                }`}
              >
                A
              </span>
            </div>
          )}

          {loopBPct !== null && (
            <div
              className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-[2px] h-3.5 rounded-full bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.85)] pointer-events-none z-10"
              style={{ left: `${loopBPct}%` }}
            >
              <span
                className={`absolute top-full mt-0.5 px-1 py-[1px] rounded text-[8.5px] leading-none font-bold bg-amber-400 text-zinc-950 shadow-sm ${
                  markersClose
                    ? "translate-x-0 ml-[1px]"
                    : loopBPct < 3
                      ? "translate-x-0"
                      : loopBPct > 97
                        ? "-translate-x-full"
                        : "-translate-x-1/2"
                }`}
              >
                B
              </span>
            </div>
          )}

          {hasTrack && duration > 0 && (
            <div
              className={`absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3.5 h-3.5 rounded-full bg-white border-2 border-[var(--accent)] shadow-[0_2px_8px_rgba(0,0,0,0.45)] pointer-events-none transition-all duration-150 z-10 ${
                isSeeking
                  ? "opacity-100 scale-110"
                  : "opacity-0 group-hover:opacity-100 scale-95 group-hover:scale-100"
              }`}
              style={{ left: `${progressPct}%` }}
            />
          )}
        </div>
      </div>

      <span className="text-[11px] tabular-nums text-[var(--text-secondary)] w-10 shrink-0">
        {formatTime(duration)}
      </span>
    </>
  );
}

export function PlayerBar() {
  const trackMap = useTrackMap();
  const player = usePlayerStore((s) => s.player);
  const eqEnabled = usePlayerStore((s) => s.eq.enabled);
  const activeNav = usePlayerStore((s) => s.activeNav);
  const nowPlayingOpen = usePlayerStore((s) => s.nowPlayingOpen);

  const currentTrack = player.currentTrackId ? (trackMap.get(player.currentTrackId) ?? null) : null;

  const speedContainerRef = useRef<HTMLDivElement>(null);
  const [speedOpen, setSpeedOpen] = useState(false);
  const [previewSpeed, setPreviewSpeed] = useState<number | null>(null);

  const duration = currentTrack
    ? Math.max(player.durationSec, currentTrack.durationSec)
    : 0;

  // Close speed popover on outside click or Escape
  useEffect(() => {
    if (!speedOpen) {
      setPreviewSpeed(null);
      return;
    }
    const onPointerDown = (e: PointerEvent) => {
      if (!speedContainerRef.current?.contains(e.target as Node)) {
        setSpeedOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setSpeedOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [speedOpen]);

  const handleSetPointA = () => {
    if (!currentTrack || duration <= 0) return;
    const cur = Math.max(0, Math.min(duration, getPlaybackPositionSec()));
    const nextB =
      player.loopB != null && player.loopB > cur + 0.1
        ? Math.min(duration, player.loopB)
        : null;
    void playerActions.setAbLoop(cur, nextB);
  };

  const handleSetPointB = () => {
    if (!currentTrack || duration <= 0) return;
    const cur = Math.max(0, Math.min(duration, getPlaybackPositionSec()));
    if (player.loopA != null) {
      if (cur > player.loopA + 0.1) {
        void playerActions.setAbLoop(player.loopA, cur);
      } else if (player.loopA > cur + 0.1) {
        void playerActions.setAbLoop(cur, player.loopA);
      }
      return;
    }
    if (cur > 0.1) {
      void playerActions.setAbLoop(0, cur);
    }
  };

  const hasAbLoop = Boolean(
    currentTrack && duration > 0 && (player.loopA !== null || player.loopB !== null),
  );
  const volPctLabel = Math.round(Math.max(0, Math.min(1, player.volume)) * 100);

  const formatUpper = currentTrack?.format.toUpperCase() ?? "";
  const isLossless = ["FLAC", "ALAC", "WAV", "AIFF", "APE", "WV", "DSD"].includes(formatUpper);
  const trackAlbumKey = currentTrack
    ? `${currentTrack.album.trim() || "Unknown Album"}|||${
        currentTrack.albumArtist.trim() || currentTrack.artist.trim() || "Unknown Artist"
      }`
    : "";
  const trackSrLabel =
    currentTrack?.sampleRate && currentTrack.sampleRate > 0
      ? `${
          Number.isInteger(currentTrack.sampleRate / 1000)
            ? (currentTrack.sampleRate / 1000).toFixed(0)
            : (currentTrack.sampleRate / 1000).toFixed(1)
        } kHz`
      : null;

  return (
    <div className="relative z-30 shrink-0 px-3.5 pb-3 pt-1.5">
      {/* Soft Ambient Halo Under Floating Dock */}
      <div
        className="pointer-events-none absolute inset-x-10 bottom-1 h-12 rounded-full blur-2xl opacity-55 transition-opacity duration-700"
        style={{
          background: currentTrack
            ? "linear-gradient(90deg, rgba(var(--accent-rgb), 0.28), rgba(var(--accent-2-rgb), 0.2), rgba(var(--accent-rgb), 0.24))"
            : "linear-gradient(90deg, rgba(var(--accent-rgb), 0.12), rgba(var(--accent-2-rgb), 0.1))",
        }}
      />

      <footer className="relative h-[86px] rounded-[22px] glass-panel px-5 grid grid-cols-[1fr_minmax(0,1.6fr)_1fr] items-center gap-4 transition-all duration-300">
        <div className="ambient-player-glow absolute inset-0 rounded-[22px] overflow-hidden pointer-events-none" />

        {/* Left: Cover + Track Meta */}
        <div className="relative flex items-center gap-3.5 min-w-0">
          <button
            type="button"
            onClick={() => currentTrack && playerActions.setNowPlayingOpen(true)}
            disabled={!currentTrack}
            className="group relative rounded-xl shrink-0 focus:outline-none spring-press hover:scale-[1.03] disabled:hover:scale-100"
            title={currentTrack ? "Open Now Playing" : "No Track Loaded"}
          >
            <CoverArt
              coverPath={currentTrack?.coverPath}
              alt={currentTrack?.title ?? "No Track"}
              className="w-[52px] h-[52px] rounded-xl"
              iconSize={22}
              ambientShadow={Boolean(currentTrack)}
              gloss
            />
            {currentTrack && (
              <span className="absolute inset-0 rounded-xl bg-black/45 opacity-0 group-hover:opacity-100 flex items-center justify-center text-white transition-opacity duration-200">
                <Maximize2 size={15} />
              </span>
            )}
          </button>

          <div className="min-w-0 flex-1">
            {currentTrack ? (
              <>
                <button
                  type="button"
                  onClick={() => playerActions.setNowPlayingOpen(true)}
                  className="text-[13.5px] font-semibold text-[var(--text-primary)] hover:text-[var(--accent)] truncate text-left block max-w-full transition-colors"
                >
                  {currentTrack.title}
                </button>
                <div className="text-xs text-[var(--text-secondary)] truncate mt-0.5 flex items-center gap-1 min-w-0">
                  <button
                    type="button"
                    onClick={() => playerActions.navigateToArtist(currentTrack.artist)}
                    className="truncate hover:text-[var(--accent)] hover:underline transition-colors text-left min-w-0"
                    title={`View artist: ${currentTrack.artist || "Unknown Artist"}`}
                  >
                    {currentTrack.artist || "Unknown Artist"}
                  </button>
                  <span className="opacity-50 shrink-0">·</span>
                  <button
                    type="button"
                    onClick={() => playerActions.navigateToAlbum(trackAlbumKey)}
                    className="truncate hover:text-[var(--accent)] hover:underline transition-colors text-left min-w-0 text-[var(--text-muted)]"
                    title={`View album: ${currentTrack.album || "Unknown Album"}`}
                  >
                    {currentTrack.album || "Unknown Album"}
                  </button>
                </div>
                <div className="flex items-center gap-1.5 mt-1">
                  <span
                    className={`px-1.5 py-[1px] rounded text-[9.5px] font-semibold tracking-wide border truncate ${
                      isLossless
                        ? "bg-amber-500/12 border-amber-500/35 text-amber-500"
                        : "bg-[var(--bg-elevated)] border-[var(--border-subtle)] text-[var(--text-muted)]"
                    }`}
                  >
                    {currentTrack.format}
                    {isLossless && currentTrack.bitDepth ? ` · ${currentTrack.bitDepth}-bit` : ""}
                    {isLossless && trackSrLabel ? `/${trackSrLabel}` : ""}
                    {!isLossless && currentTrack.bitrateKbps ? ` · ${currentTrack.bitrateKbps}k` : ""}
                  </span>
                  {currentTrack.hasLyrics && (
                    <span className="px-1.5 py-[1px] rounded bg-[rgba(var(--accent-rgb),0.16)] border border-[rgba(var(--accent-rgb),0.25)] text-[9.5px] font-semibold text-[var(--accent)]">
                      LYRICS
                    </span>
                  )}
                </div>
              </>
            ) : (
              <div className="space-y-0.5">
                <div className="text-xs font-medium text-[var(--text-secondary)]">Not Playing</div>
                <div className="text-[11px] text-[var(--text-muted)]">Select a song to start</div>
              </div>
            )}
          </div>

          {currentTrack && (
            <div className="flex items-center gap-0.5 shrink-0">
              <button
                type="button"
                onClick={() => void playerActions.toggleFavorite(currentTrack.id)}
                className={`p-1.5 rounded-full transition-all duration-200 active:scale-90 ${
                  currentTrack.isFavorite
                    ? "text-rose-500 hover:bg-rose-500/14"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                }`}
                title="Toggle Favorite"
              >
                <Heart size={15} fill={currentTrack.isFavorite ? "currentColor" : "none"} />
              </button>
              <button
                type="button"
                onClick={() => playerActions.setTagEditorTrackId(currentTrack.id)}
                className="p-1.5 rounded-full text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-all duration-200 active:scale-90"
                title="Edit Tags & Cover"
              >
                <Tag size={14} />
              </button>
            </div>
          )}
        </div>

        {/* Center: Transport + Custom Seekbar with A-B Loop */}
        <div className="relative w-full max-w-2xl mx-auto min-w-0 flex flex-col items-center gap-1.5">
          <div className="flex items-center gap-1.5 lg:gap-2">
            <button
              type="button"
              onClick={() => void playerActions.toggleShuffle()}
              className={`relative p-1.5 rounded-full transition-all duration-200 active:scale-90 ${
                player.shuffle
                  ? "text-[var(--accent)] bg-[rgba(var(--accent-rgb),0.16)]"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              }`}
              title={`Shuffle: ${player.shuffle ? "On" : "Off"}`}
            >
              <Shuffle size={14} />
              {player.shuffle && (
                <span className="absolute -bottom-0.5 left-1/2 -translate-x-1/2 w-1 h-1 rounded-full bg-[var(--accent)]" />
              )}
            </button>

            <button
              type="button"
              onClick={() => void playerActions.prev()}
              className="p-1.5 rounded-full text-[var(--text-primary)] hover:bg-[var(--bg-hover)] active:scale-90 transition-all duration-200"
              title="Previous Track"
            >
              <SkipBack size={18} fill="currentColor" />
            </button>

            <button
              type="button"
              onClick={() => void playerActions.jump(-10)}
              disabled={!currentTrack}
              className="p-1.5 rounded-full text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 active:scale-90 transition-all duration-200"
              title="Rewind 10s (Shift+Left)"
            >
              <RotateCcw size={14} />
            </button>

            <button
              type="button"
              onClick={() => void playerActions.togglePause()}
              className="w-10 h-10 rounded-full flex items-center justify-center text-[var(--accent-on)] bg-[var(--accent)] hover:scale-105 active:scale-95 shadow-[0_8px_22px_rgba(var(--accent-rgb),0.45),inset_0_1px_0_rgba(255,255,255,0.3)] transition-all duration-200"
              title="Play / Pause (Space)"
            >
              {player.isPlaying ? (
                <Pause size={18} fill="currentColor" />
              ) : (
                <Play size={18} fill="currentColor" className="ml-0.5" />
              )}
            </button>

            <button
              type="button"
              onClick={() => void playerActions.jump(10)}
              disabled={!currentTrack}
              className="p-1.5 rounded-full text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 active:scale-90 transition-all duration-200"
              title="Forward 10s (Shift+Right)"
            >
              <RotateCw size={14} />
            </button>

            <button
              type="button"
              onClick={() => void playerActions.next()}
              className="p-1.5 rounded-full text-[var(--text-primary)] hover:bg-[var(--bg-hover)] active:scale-90 transition-all duration-200"
              title="Next Track"
            >
              <SkipForward size={18} fill="currentColor" />
            </button>

            <button
              type="button"
              onClick={() => void playerActions.cycleRepeat()}
              className={`relative p-1.5 rounded-full transition-all duration-200 active:scale-90 ${
                player.repeatMode !== "off"
                  ? "text-[var(--accent)] bg-[rgba(var(--accent-rgb),0.16)]"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              }`}
              title={`Repeat: ${player.repeatMode.toUpperCase()}`}
            >
              {player.repeatMode === "one" ? <Repeat1 size={14} /> : <Repeat size={14} />}
              {player.repeatMode !== "off" && (
                <span className="absolute -bottom-0.5 left-1/2 -translate-x-1/2 w-1 h-1 rounded-full bg-[var(--accent)]" />
              )}
            </button>
          </div>

          {/* Interactive Seekbar + A-B Repeat Controls */}
          <div className="w-full flex items-center gap-2.5">
            <PlayerSeekSection
              trackId={currentTrack?.id ?? null}
              duration={duration}
              isPlaying={player.isPlaying}
              loopA={player.loopA}
              loopB={player.loopB}
            />

            {/* A-B Loop Controls */}
            <div className="flex items-center gap-0.5 px-1 py-0.5 rounded-full bg-[var(--bg-elevated)]/65 border border-[var(--border-subtle)] shrink-0">
              <button
                type="button"
                onClick={handleSetPointA}
                disabled={!currentTrack || duration <= 0}
                className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold transition disabled:opacity-40 ${
                  currentTrack && player.loopA !== null
                    ? "bg-amber-500/18 text-amber-500 shadow-[inset_0_0_0_1px_rgba(245,158,11,0.45)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                }`}
                title={
                  player.loopA != null
                    ? `Loop Point A: ${formatTime(player.loopA)} (click to update)`
                    : "Set A-B Loop Point A at current timestamp"
                }
              >
                A
              </button>
              <button
                type="button"
                onClick={handleSetPointB}
                disabled={!currentTrack || duration <= 0}
                className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold transition disabled:opacity-40 ${
                  currentTrack && player.loopB !== null
                    ? "bg-amber-500/18 text-amber-500 shadow-[inset_0_0_0_1px_rgba(245,158,11,0.45)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                }`}
                title={
                  player.loopB != null
                    ? `Loop Point B: ${formatTime(player.loopB)} (click to update)`
                    : "Set A-B Loop Point B at current timestamp"
                }
              >
                B
              </button>
              {hasAbLoop && (
                <button
                  type="button"
                  onClick={() => void playerActions.setAbLoop(null, null)}
                  className="p-0.5 rounded-full text-rose-400 hover:bg-rose-500/15 transition"
                  title="Clear A-B Loop"
                  aria-label="Clear A-B Loop"
                >
                  <X size={11} />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Right: Speed, EQ, Lyrics, Custom Gradient Volume Slider */}
        <div className="relative flex items-center justify-end gap-1.5 lg:gap-2 min-w-0">
          <div ref={speedContainerRef} className="relative">
            <button
              type="button"
              onClick={() => setSpeedOpen((v) => !v)}
              aria-expanded={speedOpen}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold tabular-nums border transition-all duration-200 ${
                Math.abs(player.speed - 1.0) > 0.01
                  ? "bg-[rgba(var(--accent-rgb),0.16)] border-[rgba(var(--accent-rgb),0.3)] text-[var(--accent)]"
                  : speedOpen
                    ? "bg-[var(--bg-active)] border-[var(--border-strong)] text-[var(--text-primary)]"
                    : "border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              }`}
              title="Playback Speed"
            >
              <Gauge size={13} />
              {formatSpeedLabel(player.speed)}
            </button>

            {speedOpen && (
              <div className="absolute bottom-full right-0 mb-3 w-56 p-4 rounded-2xl glass-popover animate-pop-in space-y-3 z-50">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-[var(--text-primary)]">Playback Speed</span>
                  <span className="tabular-nums font-bold text-[var(--accent)]">
                    {(previewSpeed ?? player.speed).toFixed(2)}x
                  </span>
                </div>

                <GradientSlider
                  value={previewSpeed ?? player.speed}
                  min={SPEED_MIN}
                  max={SPEED_MAX}
                  step={0.05}
                  ariaLabel="Playback Speed"
                  alwaysShowThumb
                  onPreviewChange={setPreviewSpeed}
                  onChange={(spd) => void playerActions.setSpeed(spd)}
                />

                <div className="grid grid-cols-3 gap-1.5">
                  {SPEED_PRESETS.map((spd) => {
                    const isSelected = Math.abs(player.speed - spd) < 0.01;
                    return (
                      <button
                        key={spd}
                        type="button"
                        onClick={() => {
                          setPreviewSpeed(null);
                          void playerActions.setSpeed(spd);
                          setSpeedOpen(false);
                        }}
                        className={`py-1.5 rounded-xl text-[11px] font-semibold tabular-nums transition-all ${
                          isSelected
                            ? "bg-[var(--accent)] text-[var(--accent-on)] shadow-[0_4px_12px_rgba(var(--accent-rgb),0.4)]"
                            : "bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-active)]"
                        }`}
                      >
                        {spd}x
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => playerActions.setActiveNav("equalizer")}
            className={`relative p-1.5 rounded-full transition-all duration-200 active:scale-90 ${
              activeNav === "equalizer"
                ? "bg-[rgba(var(--accent-rgb),0.18)] text-[var(--accent)]"
                : eqEnabled
                  ? "text-[var(--accent)] hover:bg-[rgba(var(--accent-rgb),0.14)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            }`}
            title="10-Band Equalizer & Visualizer"
          >
            <Sliders size={15} />
            {eqEnabled && (
              <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-[var(--accent)] shadow-[0_0_6px_var(--accent)]" />
            )}
          </button>

          <button
            type="button"
            onClick={() => playerActions.setNowPlayingOpen(true, "lyrics")}
            disabled={!currentTrack}
            className={`p-1.5 rounded-full transition-all duration-200 active:scale-90 disabled:opacity-40 ${
              nowPlayingOpen
                ? "bg-[rgba(var(--accent-rgb),0.18)] text-[var(--accent)]"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            }`}
            title="Synced Lyrics (L)"
          >
            <FileText size={15} />
          </button>

          {/* Custom Apple-Grade Gradient Volume Slider */}
          <div className="flex items-center gap-1.5 pl-0.5">
            <button
              type="button"
              onClick={() => void playerActions.toggleMute()}
              className="p-1.5 rounded-full text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] active:scale-90 transition-all duration-200"
              title="Mute / Unmute (M)"
            >
              {player.volume <= 0.005 ? (
                <VolumeX size={16} />
              ) : player.volume < 0.45 ? (
                <Volume1 size={16} />
              ) : (
                <Volume2 size={16} />
              )}
            </button>

            <GradientSlider
              value={player.volume}
              min={0}
              max={1}
              step={0.01}
              ariaLabel="Volume"
              title={`Volume: ${volPctLabel}%`}
              className="w-[88px]"
              wheelStep={0.04}
              formatTooltip={(val) => `${Math.round(val * 100)}%`}
              onChange={(vol) => void playerActions.setVolume(vol)}
            />
          </div>
        </div>
      </footer>
    </div>
  );
}
