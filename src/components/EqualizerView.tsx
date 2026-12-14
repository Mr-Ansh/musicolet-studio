import { Activity, BarChart3, Power, RotateCcw, Sliders, Volume2, Waves } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { playerActions, subscribeSpectrum, usePlayerStore } from "../store/usePlayerStore";
import type { EqConfig } from "../types";

const BAND_LABELS = ["31", "62", "125", "250", "500", "1k", "2k", "4k", "8k", "16k"];
const GRID_FREQS: { freq: number; label: string }[] = [
  { freq: 32, label: "32" },
  { freq: 63, label: "63" },
  { freq: 125, label: "125" },
  { freq: 250, label: "250" },
  { freq: 500, label: "500" },
  { freq: 1000, label: "1k" },
  { freq: 2000, label: "2k" },
  { freq: 4000, label: "4k" },
  { freq: 8000, label: "8k" },
  { freq: 16000, label: "16k" },
];

const EQ_PRESETS: { name: string; bands: number[]; bassBoost?: number }[] = [
  { name: "Flat", bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], bassBoost: 0 },
  { name: "Bass Boost", bands: [6.5, 5.5, 4.0, 2.0, 0.5, 0, 0, 0, 0.5, 1.0], bassBoost: 5.0 },
  { name: "Rock", bands: [4.5, 3.0, 1.5, -1.0, -1.5, 0.5, 2.5, 3.5, 4.0, 4.5], bassBoost: 2.0 },
  { name: "Pop", bands: [-1.0, 1.5, 3.5, 4.0, 2.5, 0, -1.0, -0.5, 1.5, 2.5], bassBoost: 1.0 },
  { name: "Jazz", bands: [3.0, 2.0, 1.0, 2.0, -1.5, -1.5, 0, 1.5, 3.0, 3.5], bassBoost: 1.5 },
  { name: "Classical", bands: [3.5, 2.5, 1.5, 0.5, -0.5, -0.5, 0, 2.0, 3.0, 4.0], bassBoost: 1.0 },
  { name: "Vocal", bands: [-2.5, -2.0, -1.0, 1.5, 3.5, 4.5, 4.0, 2.0, 0.5, -1.0], bassBoost: 0 },
  { name: "Electronic", bands: [5.0, 4.5, 2.0, 0, -1.5, 1.5, 1.0, 2.5, 4.5, 5.0], bassBoost: 4.0 },
  { name: "Acoustic", bands: [3.5, 2.5, 1.5, 1.0, 2.0, 1.5, 2.5, 3.0, 2.5, 1.5], bassBoost: 1.0 },
  { name: "Late Night", bands: [2.5, 2.0, 1.0, 0, -0.5, 1.0, 1.5, 1.0, -1.0, -2.5], bassBoost: 2.0 },
];

type VisualizerStyle = "bars" | "waveform";

function clampStep(val: number, min: number, max: number, step: number): number {
  const clamped = Math.max(min, Math.min(max, val));
  return Math.round(clamped / step) * step;
}

function drawSmoothSpline(
  ctx: CanvasRenderingContext2D,
  pts: { x: number; y: number }[],
) {
  if (pts.length === 0) return;
  if (pts.length === 1) {
    ctx.lineTo(pts[0].x, pts[0].y);
    return;
  }
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, p2.x, p2.y);
  }
}

interface EqVerticalFaderProps {
  label: string;
  value: number;
  disabled: boolean;
  onChange: (next: number) => void;
}

function EqVerticalFader({ label, value, disabled, onChange }: EqVerticalFaderProps) {
  const railRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);

  const valueFromClientY = useCallback(
    (clientY: number) => {
      const el = railRef.current;
      if (!el) return value;
      const rect = el.getBoundingClientRect();
      const pad = 8;
      const usableH = rect.height - pad * 2;
      if (usableH <= 0) return value;
      const ratio = 1 - Math.max(0, Math.min(1, (clientY - (rect.top + pad)) / usableH));
      return clampStep(-12 + ratio * 24, -12, 12, 0.5);
    },
    [value],
  );

  const commit = useCallback(
    (next: number) => {
      if (Math.abs(next - value) >= 0.01) {
        onChange(next);
      }
    },
    [onChange, value],
  );

  const pctFromBottom = ((value + 12) / 24) * 100;
  const zeroPct = 50;
  const fillBottom = Math.min(pctFromBottom, zeroPct);
  const fillHeight = Math.abs(pctFromBottom - zeroPct);
  const isBoost = value >= 0;
  const isZero = Math.abs(value) < 0.05;

  return (
    <div className="flex flex-col items-center gap-2 select-none group">
      {/* Live dB readout (fixed h-5 so center aligns cleanly across all bands) */}
      <span
        className={`h-5 inline-flex items-center justify-center text-[11px] font-semibold tabular-nums px-1.5 rounded-md transition-colors ${
          dragging
            ? "bg-[rgba(var(--accent-rgb),0.2)] text-[var(--accent)]"
            : isZero
              ? "text-[var(--text-muted)]"
              : "text-[var(--accent)]"
        }`}
      >
        {value > 0 ? `+${value.toFixed(1)}` : value.toFixed(1)}
      </span>

      {/* Precision Fader Track */}
      <div
        ref={railRef}
        role="slider"
        tabIndex={0}
        aria-label={`${label} Hz equalizer band`}
        aria-valuemin={-12}
        aria-valuemax={12}
        aria-valuenow={value}
        aria-valuetext={`${value > 0 ? "+" : ""}${value.toFixed(1)} dB`}
        onDoubleClick={() => commit(0)}
        onKeyDown={(e) => {
          if (e.key === "ArrowUp" || e.key === "ArrowRight") {
            e.preventDefault();
            commit(clampStep(value + 0.5, -12, 12, 0.5));
          } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
            e.preventDefault();
            commit(clampStep(value - 0.5, -12, 12, 0.5));
          } else if (e.key === "PageUp") {
            e.preventDefault();
            commit(clampStep(value + 2, -12, 12, 0.5));
          } else if (e.key === "PageDown") {
            e.preventDefault();
            commit(clampStep(value - 2, -12, 12, 0.5));
          } else if (e.key === "Home") {
            e.preventDefault();
            commit(12);
          } else if (e.key === "End") {
            e.preventDefault();
            commit(-12);
          } else if (e.key === "0" || e.key === "Delete" || e.key === "Backspace") {
            e.preventDefault();
            commit(0);
          }
        }}
        onPointerDown={(e) => {
          e.preventDefault();
          e.currentTarget.focus();
          e.currentTarget.setPointerCapture(e.pointerId);
          setDragging(true);
          commit(valueFromClientY(e.clientY));
        }}
        onPointerMove={(e) => {
          if (!dragging) return;
          commit(valueFromClientY(e.clientY));
        }}
        onPointerUp={(e) => {
          if (!dragging) return;
          commit(valueFromClientY(e.clientY));
          setDragging(false);
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
        }}
        onPointerCancel={(e) => {
          setDragging(false);
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
        }}
        title={`${label} Hz: ${value > 0 ? "+" : ""}${value.toFixed(1)} dB (double-click to reset)`}
        className="relative w-10 h-44 flex items-center justify-center cursor-ns-resize touch-none focus:outline-none"
      >
        {/* Subtle calibration ticks behind track */}
        <div
          aria-hidden="true"
          className="absolute inset-y-2 left-1/2 -translate-x-1/2 w-5 pointer-events-none flex flex-col justify-between items-center opacity-40"
        >
          <span className="w-3 h-[1px] bg-[var(--border-strong)]" />
          <span className="w-2 h-[1px] bg-[var(--border-subtle)]" />
          <span className="w-4 h-[1px] bg-[var(--text-muted)]" />
          <span className="w-2 h-[1px] bg-[var(--border-subtle)]" />
          <span className="w-3 h-[1px] bg-[var(--border-strong)]" />
        </div>

        {/* Recessed Track Channel */}
        <div className="relative w-2 h-40 rounded-full bg-[var(--bg-elevated)] border border-[var(--border-subtle)] shadow-[inset_0_1px_4px_rgba(0,0,0,0.35)] overflow-hidden">
          {/* Bipolar Center-Origin Fill */}
          {fillHeight > 0.2 && (
            <div
              className="absolute inset-x-0 rounded-full transition-[bottom,height] duration-75"
              style={{
                bottom: `${fillBottom}%`,
                height: `${fillHeight}%`,
                background: isBoost
                  ? "linear-gradient(to top, rgba(var(--accent-rgb), 0.72), var(--accent), rgba(var(--accent-2-rgb), 0.95))"
                  : "linear-gradient(to bottom, rgba(var(--accent-rgb), 0.5), rgba(var(--accent-2-rgb), 0.78))",
                boxShadow: disabled ? "none" : "0 0 12px rgba(var(--accent-rgb), 0.45)",
              }}
            />
          )}
        </div>

        {/* Machined Glass Thumb Cap */}
        <div
          className={`absolute left-1/2 -translate-x-1/2 translate-y-1/2 w-7 h-4 rounded-full border flex items-center justify-center transition-transform duration-100 pointer-events-none ${
            dragging
              ? "scale-110 border-[var(--accent)] shadow-[0_0_16px_rgba(var(--accent-rgb),0.55)]"
              : "group-hover:scale-105 border-[var(--border-strong)] shadow-[0_3px_10px_rgba(0,0,0,0.42)]"
          }`}
          style={{
            bottom: `calc(8px + ${(pctFromBottom / 100) * 160}px)`,
            background:
              "linear-gradient(180deg, rgba(255,255,255,0.95) 0%, rgba(226,230,238,0.9) 100%)",
          }}
        >
          <span
            className="w-3.5 h-[2px] rounded-full transition-colors"
            style={{
              backgroundColor: isZero && !dragging ? "rgba(80, 86, 100, 0.55)" : "var(--accent)",
            }}
          />
        </div>
      </div>

      {/* Frequency Label (fixed h-5 matching top readout) */}
      <span className="h-5 inline-flex items-center justify-center text-[11px] font-semibold text-[var(--text-secondary)] tabular-nums">
        {label}
      </span>
    </div>
  );
}

interface EqHorizontalFaderProps {
  label: string;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  showPlus?: boolean;
  value: number;
  bipolar?: boolean;
  onChange: (next: number) => void;
}

function EqHorizontalFader({
  label,
  min,
  max,
  step = 0.5,
  unit = " dB",
  showPlus = true,
  value,
  bipolar = false,
  onChange,
}: EqHorizontalFaderProps) {
  const railRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);

  const valueFromClientX = useCallback(
    (clientX: number) => {
      const el = railRef.current;
      if (!el) return value;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return value;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return clampStep(min + ratio * (max - min), min, max, step);
    },
    [min, max, step, value],
  );

  const commit = useCallback(
    (next: number) => {
      if (Math.abs(next - value) >= 0.01) {
        onChange(next);
      }
    },
    [onChange, value],
  );

  const pct = ((value - min) / (max - min)) * 100;
  const zeroPct = bipolar ? ((0 - min) / (max - min)) * 100 : 0;
  const fillLeft = Math.min(pct, zeroPct);
  const fillWidth = Math.abs(pct - zeroPct);

  return (
    <div
      ref={railRef}
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      onDoubleClick={() => commit(0)}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight" || e.key === "ArrowUp") {
          e.preventDefault();
          commit(clampStep(value + step, min, max, step));
        } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
          e.preventDefault();
          commit(clampStep(value - step, min, max, step));
        } else if (e.key === "0" || e.key === "Delete") {
          e.preventDefault();
          commit(0);
        }
      }}
      onPointerDown={(e) => {
        e.preventDefault();
        e.currentTarget.focus();
        e.currentTarget.setPointerCapture(e.pointerId);
        setDragging(true);
        commit(valueFromClientX(e.clientX));
      }}
      onPointerMove={(e) => {
        if (!dragging) return;
        commit(valueFromClientX(e.clientX));
      }}
      onPointerUp={(e) => {
        if (!dragging) return;
        commit(valueFromClientX(e.clientX));
        setDragging(false);
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      }}
      onPointerCancel={(e) => {
        setDragging(false);
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      }}
      title={`${label}: ${showPlus && value > 0 ? "+" : ""}${value.toFixed(1)}${unit} (double-click to reset)`}
      className="group relative h-6 flex items-center cursor-ew-resize touch-none focus:outline-none"
    >
      <div className="relative w-full h-2 rounded-full bg-[var(--bg-elevated)] border border-[var(--border-subtle)] shadow-[inset_0_1px_3px_rgba(0,0,0,0.3)] overflow-hidden">
        {bipolar && (
          <span
            aria-hidden="true"
            className="absolute top-0 bottom-0 w-[1.5px] bg-[var(--text-muted)] opacity-50"
            style={{ left: `${zeroPct}%` }}
          />
        )}
        {fillWidth > 0.2 && (
          <div
            className="absolute top-0 bottom-0 rounded-full"
            style={{
              left: `${fillLeft}%`,
              width: `${fillWidth}%`,
              background:
                "linear-gradient(90deg, rgba(var(--accent-rgb), 0.78), var(--accent), rgba(var(--accent-2-rgb), 0.92))",
            }}
          />
        )}
      </div>
      <div
        className={`absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-4 h-4 rounded-full border pointer-events-none transition-transform duration-100 ${
          dragging
            ? "scale-115 border-[var(--accent)] shadow-[0_0_12px_rgba(var(--accent-rgb),0.55)]"
            : "group-hover:scale-110 border-[var(--border-strong)] shadow-[0_2px_6px_rgba(0,0,0,0.4)]"
        }`}
        style={{
          left: `${pct}%`,
          background:
            "linear-gradient(180deg, rgba(255,255,255,0.98) 0%, rgba(228,232,240,0.92) 100%)",
        }}
      />
    </div>
  );
}

export function EqualizerView() {
  const eq = usePlayerStore((s) => s.eq);
  const theme = usePlayerStore((s) => s.settings.theme);
  const accentHex = usePlayerStore((s) => s.accentHex);
  const accentRgb = usePlayerStore((s) => s.accentRgb);

  const [vizStyle, setVizStyle] = useState<VisualizerStyle>("bars");
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const vizStyleRef = useRef<VisualizerStyle>(vizStyle);
  const eqEnabledRef = useRef<boolean>(eq.enabled);
  const needsRedrawRef = useRef<boolean>(true);
  const triggerRedrawRef = useRef<(() => void) | null>(null);

  vizStyleRef.current = vizStyle;
  eqEnabledRef.current = eq.enabled;

  // Trigger clean redraw whenever style, theme, accent, or EQ enabled state changes
  useEffect(() => {
    needsRedrawRef.current = true;
    triggerRedrawRef.current?.();
  }, [vizStyle, theme, accentHex, accentRgb, eq.enabled]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const barCount = 32;
    const targetBars = new Float32Array(barCount);
    const displayBars = new Float32Array(barCount);
    const peakCaps = new Float32Array(barCount);
    const peakVel = new Float32Array(barCount);
    const peakHoldFrames = new Uint8Array(barCount);

    let rafId = 0;
    let isRunning = false;

    const renderFrame = () => {
      rafId = 0;
      const rect = canvas.getBoundingClientRect();
      const w = rect.width;
      const h = rect.height;

      if (w <= 0 || h <= 0) {
        isRunning = false;
        return;
      }

      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      const pixelW = Math.max(1, Math.round(w * dpr));
      const pixelH = Math.max(1, Math.round(h * dpr));
      if (canvas.width !== pixelW || canvas.height !== pixelH) {
        canvas.width = pixelW;
        canvas.height = pixelH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const isLight = document.documentElement.getAttribute("data-theme") === "light";
      const styles = getComputedStyle(document.documentElement);
      const liveAccentHex = styles.getPropertyValue("--accent").trim() || "#fa2d48";
      const liveAccentRgb = styles.getPropertyValue("--accent-rgb").trim() || "250, 45, 72";
      const liveAccent2Rgb = styles.getPropertyValue("--accent-2-rgb").trim() || "185, 55, 242";

      const padLeft = 36;
      const padRight = 14;
      const padTop = 14;
      const padBottom = 26;
      const drawW = Math.max(40, w - padLeft - padRight);
      const drawH = Math.max(40, h - padTop - padBottom);
      const mainH = drawH * 0.77;
      const mirrorH = drawH * 0.23;
      const baselineY = padTop + mainH;

      // Subtle atmospheric backdrop inside canvas
      const bgGlow = ctx.createRadialGradient(
        padLeft + drawW * 0.3,
        baselineY,
        10,
        padLeft + drawW * 0.5,
        baselineY * 0.7,
        drawW * 0.75,
      );
      bgGlow.addColorStop(
        0,
        `rgba(${liveAccentRgb}, ${isLight ? 0.08 : 0.12})`,
      );
      bgGlow.addColorStop(
        0.55,
        `rgba(${liveAccent2Rgb}, ${isLight ? 0.04 : 0.07})`,
      );
      bgGlow.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = bgGlow;
      ctx.fillRect(0, 0, w, h);

      // Horizontal dB reference lines + labels
      const dbLines = [
        { frac: 0, label: "0" },
        { frac: 0.33, label: "-15" },
        { frac: 0.67, label: "-30" },
      ];
      ctx.font = "500 10px -apple-system, BlinkMacSystemFont, Inter, sans-serif";
      ctx.textBaseline = "middle";
      ctx.textAlign = "right";
      ctx.lineWidth = 1;

      for (const item of dbLines) {
        const gy = Math.round(padTop + mainH * item.frac) + 0.5;
        ctx.save();
        ctx.setLineDash([3, 4]);
        ctx.strokeStyle = isLight ? "rgba(15, 23, 42, 0.08)" : "rgba(255, 255, 255, 0.07)";
        ctx.beginPath();
        ctx.moveTo(padLeft, gy);
        ctx.lineTo(padLeft + drawW, gy);
        ctx.stroke();
        ctx.restore();

        ctx.fillStyle = isLight ? "rgba(30, 41, 59, 0.48)" : "rgba(255, 255, 255, 0.38)";
        ctx.fillText(item.label, padLeft - 7, gy);
      }

      // Logarithmic vertical frequency grid lines + bottom labels (32 Hz - 18 kHz)
      const minF = 32;
      const maxF = 18000;
      const logSpan = Math.log(maxF / minF);
      ctx.textBaseline = "top";
      ctx.textAlign = "center";

      for (const gf of GRID_FREQS) {
        const t = Math.log(gf.freq / minF) / logSpan;
        const gx = Math.round(padLeft + t * drawW) + 0.5;

        ctx.strokeStyle = isLight ? "rgba(15, 23, 42, 0.06)" : "rgba(255, 255, 255, 0.055)";
        ctx.beginPath();
        ctx.moveTo(gx, padTop);
        ctx.lineTo(gx, baselineY);
        ctx.stroke();

        ctx.fillStyle = isLight ? "rgba(30, 41, 59, 0.56)" : "rgba(255, 255, 255, 0.44)";
        ctx.fillText(gf.label, gx, baselineY + mirrorH + 5);
      }

      // Advance smoothing & peak physics
      let anyMotion = false;
      for (let i = 0; i < barCount; i++) {
        const target = targetBars[i];
        if (target > displayBars[i]) {
          displayBars[i] += (target - displayBars[i]) * 0.48;
        } else {
          displayBars[i] += (target - displayBars[i]) * 0.22;
        }
        if (displayBars[i] < 0.0015 && target < 0.0015) {
          displayBars[i] = 0;
        }

        if (displayBars[i] >= peakCaps[i]) {
          peakCaps[i] = displayBars[i];
          peakVel[i] = 0;
          peakHoldFrames[i] = 10;
        } else if (peakHoldFrames[i] > 0) {
          peakHoldFrames[i] -= 1;
        } else {
          peakVel[i] += 0.0013;
          peakCaps[i] = Math.max(displayBars[i], peakCaps[i] - peakVel[i]);
        }
        if (peakCaps[i] < 0.0015 && displayBars[i] === 0) {
          peakCaps[i] = 0;
        }

        if (displayBars[i] > 0 || peakCaps[i] > 0 || target > 0) {
          anyMotion = true;
        }
      }

      const bypassed = !eqEnabledRef.current;
      const mode = vizStyleRef.current;

      ctx.save();
      if (bypassed) {
        ctx.globalAlpha = 0.55;
      }

      if (mode === "bars") {
        const gap = Math.max(3.5, drawW * 0.0075);
        const barW = Math.max(3, (drawW - gap * (barCount - 1)) / barCount);

        const barGrad = ctx.createLinearGradient(0, baselineY, 0, padTop);
        barGrad.addColorStop(0, `rgba(${liveAccent2Rgb}, 0.55)`);
        barGrad.addColorStop(0.45, `rgba(${liveAccentRgb}, 0.92)`);
        barGrad.addColorStop(0.85, liveAccentHex);
        barGrad.addColorStop(1, isLight ? liveAccentHex : "#ffffff");

        const mirrorGrad = ctx.createLinearGradient(0, baselineY, 0, baselineY + mirrorH);
        mirrorGrad.addColorStop(0, `rgba(${liveAccentRgb}, ${isLight ? 0.2 : 0.28})`);
        mirrorGrad.addColorStop(1, `rgba(${liveAccent2Rgb}, 0)`);

        for (let i = 0; i < barCount; i++) {
          const val = Math.max(0.014, Math.min(1, displayBars[i]));
          const bh = val * mainH;
          const x = padLeft + i * (barW + gap);
          const y = baselineY - bh;
          const r = Math.min(barW / 2, 4.5);

          // Soft ambient bloom behind active bar
          if (displayBars[i] > 0.05) {
            ctx.fillStyle = `rgba(${liveAccentRgb}, ${(displayBars[i] * (isLight ? 0.12 : 0.22)).toFixed(3)})`;
            ctx.beginPath();
            ctx.roundRect(x - 1.5, Math.max(padTop - 2, y - 2), barW + 3, bh + 3, r + 1.5);
            ctx.fill();
          }

          // Main layered gradient bar
          ctx.fillStyle = barGrad;
          ctx.beginPath();
          ctx.roundRect(x, y, barW, bh, [r, r, 1, 1]);
          ctx.fill();

          // Luminous inner tip highlight
          if (displayBars[i] > 0.04) {
            ctx.fillStyle = isLight ? "rgba(255,255,255,0.45)" : "rgba(255,255,255,0.75)";
            ctx.beginPath();
            ctx.roundRect(x + 1, y, Math.max(1, barW - 2), Math.min(2, bh), 1);
            ctx.fill();
          }

          // Subtle Mirror Reflection
          const reflH = Math.min(mirrorH - 2, bh * 0.28);
          if (reflH > 1) {
            ctx.fillStyle = mirrorGrad;
            ctx.beginPath();
            ctx.roundRect(x, baselineY + 1.5, barW, reflH, [1, 1, r, r]);
            ctx.fill();
          }

          // Falling Peak Cap
          if (peakCaps[i] > 0.02) {
            const capY = Math.max(padTop - 2, baselineY - peakCaps[i] * mainH - 4);
            ctx.fillStyle = isLight ? liveAccentHex : "rgba(255, 255, 255, 0.92)";
            ctx.beginPath();
            ctx.roundRect(x, capY, barW, 2.5, 1.5);
            ctx.fill();
          }
        }
      } else {
        // Harmonic Spline Waveform Mode
        const pts: { x: number; y: number }[] = [];
        const harmonicPts: { x: number; y: number }[] = [];
        const mirrorPts: { x: number; y: number }[] = [];
        for (let i = 0; i < barCount; i++) {
          const t = i / (barCount - 1);
          const x = padLeft + t * drawW;
          const v = Math.max(0.008, Math.min(1, displayBars[i]));
          pts.push({ x, y: baselineY - v * mainH });
          const smoothedNeighbor =
            0.5 * v +
            0.25 * (displayBars[Math.max(0, i - 1)] ?? v) +
            0.25 * (displayBars[Math.min(barCount - 1, i + 1)] ?? v);
          harmonicPts.push({ x, y: baselineY - smoothedNeighbor * mainH * 0.68 });
          mirrorPts.push({ x, y: baselineY + 1.5 + Math.min(mirrorH - 2, v * mainH * 0.26) });
        }

        const areaGrad = ctx.createLinearGradient(0, padTop, 0, baselineY);
        areaGrad.addColorStop(0, `rgba(${liveAccentRgb}, ${isLight ? 0.34 : 0.46})`);
        areaGrad.addColorStop(0.6, `rgba(${liveAccent2Rgb}, ${isLight ? 0.14 : 0.2})`);
        areaGrad.addColorStop(1, `rgba(${liveAccentRgb}, 0.02)`);

        // Primary area fill
        ctx.beginPath();
        ctx.moveTo(pts[0].x, baselineY);
        ctx.lineTo(pts[0].x, pts[0].y);
        drawSmoothSpline(ctx, pts);
        ctx.lineTo(pts[pts.length - 1].x, baselineY);
        ctx.closePath();
        ctx.fillStyle = areaGrad;
        ctx.fill();

        // Mirror reflection fill
        const mirrorAreaGrad = ctx.createLinearGradient(0, baselineY, 0, baselineY + mirrorH);
        mirrorAreaGrad.addColorStop(0, `rgba(${liveAccentRgb}, ${isLight ? 0.16 : 0.22})`);
        mirrorAreaGrad.addColorStop(1, `rgba(${liveAccent2Rgb}, 0)`);

        ctx.beginPath();
        ctx.moveTo(mirrorPts[0].x, baselineY + 1);
        ctx.lineTo(mirrorPts[0].x, mirrorPts[0].y);
        drawSmoothSpline(ctx, mirrorPts);
        ctx.lineTo(mirrorPts[mirrorPts.length - 1].x, baselineY + 1);
        ctx.closePath();
        ctx.fillStyle = mirrorAreaGrad;
        ctx.fill();

        // Secondary harmonic ridge
        ctx.beginPath();
        drawSmoothSpline(ctx, harmonicPts);
        ctx.strokeStyle = `rgba(${liveAccent2Rgb}, 0.52)`;
        ctx.lineWidth = 1.4;
        ctx.stroke();

        // Soft glow halo stroke
        ctx.beginPath();
        drawSmoothSpline(ctx, pts);
        ctx.strokeStyle = `rgba(${liveAccentRgb}, 0.26)`;
        ctx.lineWidth = 6;
        ctx.stroke();

        // Crisp luminous crest stroke
        const lineGrad = ctx.createLinearGradient(padLeft, 0, padLeft + drawW, 0);
        lineGrad.addColorStop(0, liveAccentHex);
        lineGrad.addColorStop(0.5, isLight ? liveAccentHex : "#ffffff");
        lineGrad.addColorStop(1, `rgba(${liveAccent2Rgb}, 1)`);

        ctx.beginPath();
        drawSmoothSpline(ctx, pts);
        ctx.strokeStyle = lineGrad;
        ctx.lineWidth = 2.2;
        ctx.stroke();

        // Floating peak dots
        for (let i = 0; i < barCount; i += 2) {
          if (peakCaps[i] > 0.03) {
            const px = padLeft + (i / (barCount - 1)) * drawW;
            const py = Math.max(padTop, baselineY - peakCaps[i] * mainH - 3);
            ctx.fillStyle = isLight ? liveAccentHex : "rgba(255, 255, 255, 0.9)";
            ctx.beginPath();
            ctx.arc(px, py, 2, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      ctx.restore();

      // Horizon baseline hairline
      ctx.strokeStyle = isLight ? "rgba(15, 23, 42, 0.14)" : "rgba(255, 255, 255, 0.16)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padLeft, Math.round(baselineY) + 0.5);
      ctx.lineTo(padLeft + drawW, Math.round(baselineY) + 0.5);
      ctx.stroke();

      needsRedrawRef.current = false;

      if (anyMotion || needsRedrawRef.current) {
        rafId = requestAnimationFrame(renderFrame);
      } else {
        isRunning = false;
      }
    };

    const ensureRunning = () => {
      if (!isRunning) {
        isRunning = true;
        rafId = requestAnimationFrame(renderFrame);
      }
    };

    triggerRedrawRef.current = ensureRunning;

    const unsub = subscribeSpectrum((bars) => {
      let hasNonZero = false;
      for (let i = 0; i < barCount; i++) {
        const v = bars[i] ?? 0;
        targetBars[i] = v;
        if (v > 0.002) hasNonZero = true;
      }
      if (hasNonZero) {
        ensureRunning();
      }
    });

    const onResize = () => {
      needsRedrawRef.current = true;
      ensureRunning();
    };

    const ro = new ResizeObserver(onResize);
    ro.observe(canvas);
    window.addEventListener("resize", onResize);

    // Watch DPR changes across monitor switches or browser zoom
    let dprMedia: MediaQueryList | null = null;
    const bindDprListener = () => {
      if (dprMedia) {
        dprMedia.removeEventListener("change", handleDprChange);
      }
      dprMedia = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      dprMedia.addEventListener("change", handleDprChange);
    };
    const handleDprChange = () => {
      onResize();
      bindDprListener();
    };
    bindDprListener();

    // Draw initial frame
    ensureRunning();

    return () => {
      triggerRedrawRef.current = null;
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
      window.removeEventListener("resize", onResize);
      if (dprMedia) {
        dprMedia.removeEventListener("change", handleDprChange);
      }
      unsub();
    };
  }, []);

  const updateEq = (patch: Partial<EqConfig>) => {
    void playerActions.setEq({ ...eq, ...patch });
  };

  const handleBandChange = (idx: number, val: number) => {
    const nextBands = Array.from({ length: 10 }, (_, i) => eq.bands[i] ?? 0);
    if (Math.abs(nextBands[idx] - val) < 0.01) return;
    nextBands[idx] = val;
    updateEq({ bands: nextBands, presetName: "Custom" });
  };

  const applyPreset = (preset: (typeof EQ_PRESETS)[number]) => {
    const bass = preset.bassBoost ?? eq.bassBoost;
    const peakBand = Math.max(0, ...preset.bands);
    const totalPeak = Math.max(peakBand, bass * 0.65);
    const autoPreamp =
      preset.name === "Flat" || totalPeak <= 0.5
        ? 0
        : clampStep(-Math.min(8, totalPeak * 0.55), -12, 0, 0.5);
    updateEq({
      enabled: true,
      presetName: preset.name,
      bands: [...preset.bands],
      bassBoost: bass,
      preampDb: autoPreamp,
    });
  };

  return (
    <div className="max-w-5xl mx-auto space-y-5 pb-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold tracking-tight flex items-center gap-2.5 text-[var(--text-primary)]">
            <span className="w-8 h-8 rounded-xl bg-[rgba(var(--accent-rgb),0.16)] border border-[rgba(var(--accent-rgb),0.3)] flex items-center justify-center text-[var(--accent)]">
              <Sliders size={16} />
            </span>
            10-Band DSP Equalizer & Spectrum
          </h1>
          <p className="text-xs text-[var(--text-secondary)] mt-1">
            Real-time RBJ Audio EQ peaking filters, low-shelf bass boost & 2048-point Hann FFT
            visualizer
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() =>
              updateEq({
                presetName: "Flat",
                preampDb: 0,
                bassBoost: 0,
                bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
              })
            }
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-medium bg-[var(--bg-surface)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition active:scale-95"
          >
            <RotateCcw size={13} />
            Reset
          </button>

          <button
            type="button"
            onClick={() => updateEq({ enabled: !eq.enabled })}
            className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold border transition active:scale-95 ${
              eq.enabled
                ? "bg-[var(--accent)] border-transparent text-[var(--accent-on)] shadow-[0_6px_20px_rgba(var(--accent-rgb),0.35)]"
                : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Power size={13} />
            {eq.enabled ? "EQ Enabled" : "EQ Bypassed"}
          </button>
        </div>
      </div>

      {/* Live 60fps Canvas Spectrum Visualizer */}
      <div className="rounded-3xl bg-[var(--bg-surface)] backdrop-blur-2xl border border-[var(--border-subtle)] p-5 shadow-[var(--shadow-card)] space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3 px-1">
          <div className="flex items-center gap-2.5">
            <span
              className={`w-2 h-2 rounded-full ${
                eq.enabled
                  ? "bg-[var(--accent)] shadow-[0_0_8px_var(--accent)]"
                  : "bg-[var(--text-muted)]"
              }`}
            />
            <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">
              Live FFT Spectrum · 32 Hz – 18 kHz
            </span>
            {!eq.enabled && (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wider bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[var(--text-muted)]">
                Bypassed
              </span>
            )}
          </div>

          <div className="flex items-center gap-3">
            <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
              Preset:{" "}
              <span className="text-[var(--text-primary)] font-semibold">{eq.presetName}</span>
            </span>

            {/* Bars / Waveform Toggle */}
            <div className="inline-flex items-center p-0.5 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)]">
              <button
                type="button"
                onClick={() => setVizStyle("bars")}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold transition ${
                  vizStyle === "bars"
                    ? "bg-[var(--accent)] text-[var(--accent-on)] shadow-sm"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <BarChart3 size={12} />
                Bars
              </button>
              <button
                type="button"
                onClick={() => setVizStyle("waveform")}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold transition ${
                  vizStyle === "waveform"
                    ? "bg-[var(--accent)] text-[var(--accent-on)] shadow-sm"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Activity size={12} />
                Waveform
              </button>
            </div>
          </div>
        </div>

        <div
          className={`rounded-2xl border overflow-hidden transition-colors ${
            theme === "light"
              ? "bg-slate-900/[0.035] border-slate-900/10"
              : "bg-black/38 border-white/[0.06]"
          }`}
        >
          <canvas ref={canvasRef} className="w-full h-48 block" />
        </div>
      </div>

      {/* Presets Pills */}
      <div className="flex flex-wrap gap-1.5">
        {EQ_PRESETS.map((p) => {
          const active = eq.presetName === p.name;
          return (
            <button
              key={p.name}
              type="button"
              onClick={() => applyPreset(p)}
              className={`px-3.5 py-1.5 rounded-full text-xs font-medium border transition active:scale-95 ${
                active
                  ? "bg-[rgba(var(--accent-rgb),0.18)] border-[rgba(var(--accent-rgb),0.5)] text-[var(--accent)] shadow-[0_2px_10px_rgba(var(--accent-rgb),0.16)]"
                  : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)]"
              }`}
            >
              {p.name}
            </button>
          );
        })}
      </div>

      {/* 10-Band Custom Vertical Faders + Preamp / Bass Boost */}
      <div className="grid grid-cols-1 lg:grid-cols-[1fr_256px] gap-4">
        <div
          className={`rounded-3xl bg-[var(--bg-surface)] backdrop-blur-xl border border-[var(--border-subtle)] p-5 shadow-[var(--shadow-card)] transition-opacity ${
            eq.enabled ? "opacity-100" : "opacity-55"
          }`}
        >
          <div className="flex gap-3">
            {/* dB scale labels */}
            <div className="flex flex-col justify-between py-7 text-[10px] font-medium tabular-nums text-[var(--text-muted)] text-right w-8 shrink-0 select-none">
              <span>+12</span>
              <span>+6</span>
              <span className="text-[var(--text-secondary)] font-semibold">0 dB</span>
              <span>-6</span>
              <span>-12</span>
            </div>

            <div className="relative flex-1 grid grid-cols-10 gap-1.5 sm:gap-2">
              {/* Subtle horizontal 0 dB center reference line across all bands */}
              <div
                aria-hidden="true"
                className="absolute left-2 right-2 top-1/2 -translate-y-1/2 h-[1px] bg-[var(--border-subtle)] pointer-events-none"
              />
              {BAND_LABELS.map((freq, idx) => (
                <EqVerticalFader
                  key={freq}
                  label={freq}
                  value={eq.bands[idx] ?? 0}
                  disabled={!eq.enabled}
                  onChange={(next) => handleBandChange(idx, next)}
                />
              ))}
            </div>
          </div>
          <div className="mt-3 pt-2.5 border-t border-[var(--border-subtle)] flex items-center justify-between text-[11px] text-[var(--text-muted)]">
            <span>Frequency Bands (Hz)</span>
            <span>Tip: Double-click any fader to snap to 0.0 dB</span>
          </div>
        </div>

        {/* Preamp + Bass Boost Controls */}
        <div className="rounded-3xl bg-[var(--bg-surface)] backdrop-blur-xl border border-[var(--border-subtle)] p-5 shadow-[var(--shadow-card)] flex flex-col justify-between gap-5">
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-xs font-semibold text-[var(--text-primary)]">Preamp Gain</div>
                <div className="text-[11px] text-[var(--text-muted)]">Input trim headroom</div>
              </div>
              <span className="text-xs font-bold tabular-nums px-2 py-0.5 rounded-lg bg-[rgba(var(--accent-rgb),0.14)] text-[var(--accent)]">
                {eq.preampDb > 0 ? `+${eq.preampDb.toFixed(1)}` : eq.preampDb.toFixed(1)} dB
              </span>
            </div>
            <EqHorizontalFader
              label="Preamp Gain"
              min={-12}
              max={12}
              value={eq.preampDb}
              bipolar
              onChange={(next) => updateEq({ preampDb: next })}
            />
            <div className="flex justify-between text-[10px] tabular-nums text-[var(--text-muted)]">
              <span>-12 dB</span>
              <span>0 dB</span>
              <span>+12 dB</span>
            </div>
          </div>

          <div className="border-t border-[var(--border-subtle)] pt-4 space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-xs font-semibold text-[var(--text-primary)]">Bass Boost</div>
                <div className="text-[11px] text-[var(--text-muted)]">85 Hz low-shelf punch</div>
              </div>
              <span className="text-xs font-bold tabular-nums px-2 py-0.5 rounded-lg bg-[rgba(var(--accent-rgb),0.14)] text-[var(--accent)]">
                +{eq.bassBoost.toFixed(1)} dB
              </span>
            </div>
            <EqHorizontalFader
              label="Bass Boost"
              min={0}
              max={12}
              value={eq.bassBoost}
              onChange={(next) => updateEq({ bassBoost: next })}
            />
            <div className="flex justify-between text-[10px] tabular-nums text-[var(--text-muted)]">
              <span>0 dB</span>
              <span>+6 dB</span>
              <span>+12 dB</span>
            </div>
          </div>
        </div>
      </div>

      <PlaybackEnginePreferences />
    </div>
  );
}

function PlaybackEnginePreferences() {
  const settings = usePlayerStore((s) => s.settings);
  const crossfade = Math.max(0, Math.min(12, settings.crossfadeSec ?? 0));

  return (
    <div className="rounded-3xl bg-[var(--bg-surface)] backdrop-blur-xl border border-[var(--border-subtle)] p-5 shadow-[var(--shadow-card)] grid grid-cols-1 md:grid-cols-2 gap-6">
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span className="w-8 h-8 rounded-xl bg-[rgba(var(--accent-rgb),0.14)] text-[var(--accent)] flex items-center justify-center shrink-0">
              <Waves size={15} />
            </span>
            <div>
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                Crossfade & Gapless
              </div>
              <div className="text-[11px] text-[var(--text-muted)]">
                {crossfade < 0.1
                  ? "Sample-accurate Gapless playback active"
                  : `Equal-power ${crossfade.toFixed(1)}s crossfade overlap`}
              </div>
            </div>
          </div>
          <span className="text-xs font-bold tabular-nums px-2.5 py-0.5 rounded-lg bg-[rgba(var(--accent-rgb),0.14)] text-[var(--accent)]">
            {crossfade < 0.1 ? "Gapless" : `${crossfade.toFixed(0)} s`}
          </span>
        </div>

        <EqHorizontalFader
          label="Crossfade Duration"
          min={0}
          max={12}
          step={1}
          unit=" s"
          showPlus={false}
          value={crossfade}
          onChange={(next) => void playerActions.updateSettings({ crossfadeSec: next })}
        />
        <div className="flex justify-between text-[10px] tabular-nums text-[var(--text-muted)]">
          <span>0 s (Gapless)</span>
          <span>6 s</span>
          <span>12 s</span>
        </div>
      </div>

      <div className="flex items-center justify-between gap-4 md:border-l md:border-[var(--border-subtle)] md:pl-6">
        <div className="flex items-center gap-2.5">
          <span className="w-8 h-8 rounded-xl bg-[rgba(var(--accent-rgb),0.14)] text-[var(--accent)] flex items-center justify-center shrink-0">
            <Volume2 size={15} />
          </span>
          <div>
            <div className="text-xs font-semibold text-[var(--text-primary)]">
              Sound Check (ReplayGain)
            </div>
            <div className="text-[11px] text-[var(--text-muted)] leading-relaxed">
              Automatically level volume consistency across albums and tracks
            </div>
          </div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={Boolean(settings.soundCheck)}
          onClick={() =>
            void playerActions.updateSettings({ soundCheck: !settings.soundCheck })
          }
          className={`w-10 h-5.5 rounded-full transition-colors relative shrink-0 ${
            settings.soundCheck ? "bg-[var(--accent)]" : "bg-[var(--border-strong)]"
          }`}
        >
          <span
            className={`absolute top-0.5 left-0.5 w-4.5 h-4.5 rounded-full bg-white shadow-sm transition-transform ${
              settings.soundCheck ? "translate-x-[18px]" : "translate-x-0"
            }`}
          />
        </button>
      </div>
    </div>
  );
}
