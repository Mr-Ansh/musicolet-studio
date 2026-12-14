import { Check, Clock, Disc, Minus, Moon, Plus, TimerOff, X } from "lucide-react";
import { useEffect, useState } from "react";
import { playerActions, usePlayerStore } from "../store/usePlayerStore";
import { formatTime } from "../utils/format";

const PRESET_MINUTES = [15, 30, 45, 60, 90];
const MIN_MINUTES = 1;
const MAX_MINUTES = 720;

function formatDurationLabel(mins: number): string {
  if (mins < 60) return `${mins} min`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${hrs}h` : `${hrs}h ${rem}m`;
}

export function SleepTimerModal() {
  const open = usePlayerStore((s) => s.sleepTimerOpen);
  const remaining = usePlayerStore((s) => s.player.sleepTimerRemainingSec);
  const stopAfterTrack = usePlayerStore((s) => s.player.sleepAfterTrack);
  const [customMinutes, setCustomMinutes] = useState("20");
  const [inputError, setInputError] = useState<string | null>(null);

  // Reset validation errors & sanitize stale out-of-bounds value when opening
  useEffect(() => {
    if (!open) return;
    setInputError(null);
    setCustomMinutes((prev) => {
      const trimmed = prev.trim();
      if (!/^\d+$/.test(trimmed)) return "20";
      const val = Number(trimmed);
      if (!Number.isInteger(val) || val < MIN_MINUTES || val > MAX_MINUTES) return "20";
      return String(val);
    });
  }, [open]);

  // Escape key closes modal cleanly without triggering lower modals
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        playerActions.setSleepTimerOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open]);

  if (!open) return null;

  const hasValidRemaining = remaining !== null && Number.isFinite(remaining) && remaining >= 0;
  const isActive = hasValidRemaining || stopAfterTrack;
  const isFadingOut = hasValidRemaining && remaining <= 10;

  const parsedPreview = /^\d+$/.test(customMinutes.trim())
    ? Number(customMinutes.trim())
    : null;
  const previewInBounds =
    parsedPreview !== null &&
    Number.isInteger(parsedPreview) &&
    parsedPreview >= MIN_MINUTES &&
    parsedPreview <= MAX_MINUTES;

  const nudgeCustom = (delta: number) => {
    setInputError(null);
    const base = previewInBounds && parsedPreview !== null ? parsedPreview : 20;
    const next = Math.max(MIN_MINUTES, Math.min(MAX_MINUTES, base + delta));
    setCustomMinutes(String(next));
  };

  const handleCustomSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = customMinutes.trim();
    if (!/^\d+$/.test(trimmed)) {
      setInputError(`Enter whole minutes between ${MIN_MINUTES} and ${MAX_MINUTES}.`);
      return;
    }
    const mins = Number(trimmed);
    if (!Number.isInteger(mins) || mins < MIN_MINUTES || mins > MAX_MINUTES) {
      setInputError(
        `Duration must be between ${MIN_MINUTES} and ${MAX_MINUTES} minutes (12 hours).`,
      );
      return;
    }
    setInputError(null);
    void playerActions.setSleepTimer(mins, false);
    playerActions.setSleepTimerOpen(false);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-md p-4"
      onClick={() => playerActions.setSleepTimerOpen(false)}
      role="dialog"
      aria-modal="true"
      aria-label="Sleep Timer"
    >
      <div
        className="sleep-modal-pop relative w-full max-w-md rounded-3xl bg-[var(--glass-bg)] backdrop-blur-2xl border border-[var(--border-strong)] shadow-[0_32px_90px_rgba(0,0,0,0.62)] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Subtle moonlit ambient wash */}
        <div
          aria-hidden="true"
          className="absolute inset-x-0 top-0 h-28 pointer-events-none opacity-65"
          style={{
            background:
              "radial-gradient(ellipse 80% 100% at 20% 0%, rgba(var(--accent-rgb), 0.22), transparent 72%), radial-gradient(ellipse 65% 90% at 85% 0%, rgba(var(--accent-2-rgb), 0.16), transparent 72%)",
          }}
        />

        {/* Header */}
        <div className="relative flex items-center justify-between px-6 py-4 border-b border-[var(--border-subtle)]">
          <div className="flex items-center gap-3">
            <span className="w-9 h-9 rounded-2xl bg-[rgba(var(--accent-rgb),0.16)] border border-[rgba(var(--accent-rgb),0.32)] flex items-center justify-center text-[var(--accent)]">
              <Moon size={16} className={isActive ? "animate-pulse" : ""} />
            </span>
            <div>
              <h3 className="text-base font-bold tracking-tight text-[var(--text-primary)]">
                Sleep Timer
              </h3>
              <p className="text-[11px] text-[var(--text-muted)]">
                Automatic fade-out & pause
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => playerActions.setSleepTimerOpen(false)}
            className="p-1.5 rounded-xl text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
            title="Close (Esc)"
          >
            <X size={18} />
          </button>
        </div>

        <div className="relative p-6 space-y-5">
          {isActive && (
            <div className="flex items-center justify-between p-4 rounded-2xl bg-[rgba(var(--accent-rgb),0.14)] border border-[rgba(var(--accent-rgb),0.34)] shadow-[0_6px_24px_rgba(var(--accent-rgb),0.16)]">
              <div>
                <div className="flex items-center gap-2 text-xs font-semibold text-[var(--accent)]">
                  <span>
                    {stopAfterTrack ? "Stopping after current track" : "Countdown Active"}
                  </span>
                  {isFadingOut && (
                    <span className="px-1.5 py-0.5 rounded-full text-[10px] bg-[var(--accent)] text-[var(--accent-on)] animate-pulse">
                      Fading out
                    </span>
                  )}
                </div>
                {hasValidRemaining && (
                  <div className="text-2xl font-bold tabular-nums tracking-tight text-[var(--text-primary)] mt-1">
                    {formatTime(remaining)}
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={() => {
                  void playerActions.setSleepTimer(null, false);
                  playerActions.setSleepTimerOpen(false);
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-rose-500/15 text-rose-400 hover:bg-rose-500/25 border border-rose-500/25 transition active:scale-95"
              >
                <TimerOff size={14} />
                Cancel
              </button>
            </div>
          )}

          {/* Quick Presets */}
          <div className="space-y-2.5">
            <div className="text-xs font-semibold text-[var(--text-secondary)]">Quick Presets</div>
            <div className="grid grid-cols-5 gap-2">
              {PRESET_MINUTES.map((mins) => (
                <button
                  key={mins}
                  type="button"
                  onClick={() => {
                    void playerActions.setSleepTimer(mins, false);
                    playerActions.setSleepTimerOpen(false);
                  }}
                  className="group py-2.5 px-1 rounded-2xl bg-[var(--bg-elevated)]/85 border border-[var(--border-subtle)] hover:border-[var(--accent)] hover:bg-[rgba(var(--accent-rgb),0.12)] hover:-translate-y-0.5 active:scale-95 transition flex flex-col items-center gap-0.5"
                >
                  <span className="text-xs font-bold text-[var(--text-primary)] group-hover:text-[var(--accent)] tabular-nums">
                    {mins}m
                  </span>
                  <span className="text-[10px] text-[var(--text-muted)] tabular-nums">
                    {formatDurationLabel(mins)}
                  </span>
                </button>
              ))}
            </div>
          </div>

          {/* Custom Minutes */}
          <form noValidate onSubmit={handleCustomSubmit} className="space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-[var(--text-secondary)]">
                Custom Duration ({MIN_MINUTES}–{MAX_MINUTES} min)
              </span>
              {previewInBounds && parsedPreview !== null && (
                <span className="text-[11px] font-medium text-[var(--text-muted)] tabular-nums flex items-center gap-1">
                  <Clock size={11} />
                  {formatDurationLabel(parsedPreview)}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              <div className="flex-1 flex items-center rounded-2xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] focus-within:border-[var(--accent)] focus-within:ring-2 focus-within:ring-[rgba(var(--accent-rgb),0.22)] transition overflow-hidden">
                <button
                  type="button"
                  onClick={() => nudgeCustom(-5)}
                  className="px-3 py-2.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
                  title="Decrease 5 minutes"
                  aria-label="Decrease 5 minutes"
                >
                  <Minus size={14} />
                </button>
                <input
                  type="text"
                  inputMode="numeric"
                  value={customMinutes}
                  onChange={(e) => {
                    setCustomMinutes(e.target.value);
                    if (inputError) setInputError(null);
                  }}
                  aria-label="Custom sleep timer minutes"
                  className="w-full min-w-0 bg-transparent text-center text-sm font-semibold text-[var(--text-primary)] tabular-nums focus:outline-none py-2"
                />
                <button
                  type="button"
                  onClick={() => nudgeCustom(5)}
                  className="px-3 py-2.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
                  title="Increase 5 minutes"
                  aria-label="Increase 5 minutes"
                >
                  <Plus size={14} />
                </button>
              </div>

              <button
                type="submit"
                className="px-5 py-2.5 rounded-2xl text-xs font-semibold text-[var(--accent-on)] bg-[var(--accent)] hover:opacity-92 shadow-[0_6px_18px_rgba(var(--accent-rgb),0.36)] transition active:scale-95"
              >
                Start
              </button>
            </div>

            {inputError && <p className="text-[11px] text-rose-400">{inputError}</p>}
          </form>

          {/* Stop After Current Track */}
          <button
            type="button"
            onClick={() => {
              void playerActions.setSleepTimer(null, !stopAfterTrack);
              playerActions.setSleepTimerOpen(false);
            }}
            className={`w-full flex items-center justify-between px-4 py-3.5 rounded-2xl text-xs font-semibold border transition active:scale-[0.99] ${
              stopAfterTrack
                ? "bg-[rgba(var(--accent-rgb),0.16)] border-[var(--accent)] text-[var(--accent)] shadow-[0_4px_16px_rgba(var(--accent-rgb),0.18)]"
                : "bg-[var(--bg-elevated)]/85 border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-[var(--text-primary)]"
            }`}
          >
            <span className="flex items-center gap-2.5">
              <Disc size={15} className={stopAfterTrack ? "animate-spin" : ""} />
              Stop at End of Current Track
            </span>
            <span
              className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] ${
                stopAfterTrack
                  ? "bg-[var(--accent)] text-[var(--accent-on)]"
                  : "bg-[var(--bg-surface)] text-[var(--text-muted)]"
              }`}
            >
              {stopAfterTrack ? (
                <>
                  <Check size={11} />
                  Active
                </>
              ) : (
                "Select"
              )}
            </span>
          </button>

          <p className="text-[11px] text-[var(--text-muted)] text-center leading-relaxed">
            Timed sleep mode smoothly fades volume over the final 10 seconds before pausing.
          </p>
        </div>
      </div>
    </div>
  );
}
