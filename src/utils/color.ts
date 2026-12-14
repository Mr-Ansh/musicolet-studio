import type { ThemeMode } from "../types";

export interface ExtractedAccent {
  hex: string;
  rgb: string;
  rgb2: string;
  rgb3?: string;
  hex2?: string;
}

const MAX_CACHE_ENTRIES = 72;
const accentCache = new Map<string, ExtractedAccent>();

function setCachedAccent(key: string, value: ExtractedAccent) {
  if (accentCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = accentCache.keys().next().value;
    if (oldestKey !== undefined) {
      accentCache.delete(oldestKey);
    }
  }
  accentCache.set(key, value);
}

export function invalidateAccentCache(imageUrl?: string): void {
  if (!imageUrl) {
    accentCache.clear();
    return;
  }
  for (const key of Array.from(accentCache.keys())) {
    if (key.endsWith(`|${imageUrl}`)) {
      accentCache.delete(key);
    }
  }
}

export function hexToRgbTuple(hex: string): [number, number, number] {
  const clean = hex.replace("#", "").trim();
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return [r, g, b];
    }
  }
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return [r, g, b];
    }
  }
  return [250, 45, 72];
}

export function hexToRgbString(hex: string): string {
  const [r, g, b] = hexToRgbTuple(hex);
  return `${r}, ${g}, ${b}`;
}

export function computeContrastTextHex(hex: string): string {
  const [r, g, b] = hexToRgbTuple(hex);
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const l = 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
  const contrastWhite = 1.05 / (l + 0.05);
  return contrastWhite < 3.0 ? "#0b0d14" : "#ffffff";
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h / 6, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hue = ((h % 1) + 1) % 1;
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [
    Math.round(hue2rgb(p, q, hue + 1 / 3) * 255),
    Math.round(hue2rgb(p, q, hue) * 255),
    Math.round(hue2rgb(p, q, hue - 1 / 3) * 255),
  ];
}

function toHex(r: number, g: number, b: number): string {
  return (
    "#" +
    [r, g, b]
      .map((n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0"))
      .join("")
  );
}

/**
 * Calibrates HSL lightness for perceptual balance across hue families (yellow/cyan appear
 * significantly brighter than deep blue/violet at equal HSL lightness) and theme polarity.
 */
function calibrateForTheme(h: number, s: number, l: number, theme: ThemeMode): [number, number, number] {
  const [pr, pg, pb] = hslToRgb(h, 0.85, 0.52);
  const perceivedLuma = (0.299 * pr + 0.587 * pg + 0.114 * pb) / 255;

  const targetSat = Math.max(0.64, Math.min(0.94, s * 1.18));

  if (theme === "light") {
    // Rich, saturated mid-tones that maintain strong contrast on frosted light surfaces.
    const minL = perceivedLuma > 0.65 ? 0.36 : 0.42;
    const maxL = perceivedLuma > 0.65 ? 0.45 : 0.51;
    const targetL = Math.max(minL, Math.min(maxL, l * 0.88));
    return [h, targetSat, targetL];
  }

  // Dark & AMOLED: lift deep blues/purples slightly for crisp readability while keeping yellows lush.
  const lumaLift = perceivedLuma < 0.36 ? 0.05 : perceivedLuma > 0.68 ? -0.04 : 0;
  const minL = 0.56 + lumaLift;
  const maxL = 0.67 + lumaLift;
  const targetL = Math.max(minL, Math.min(maxL, l));
  return [h, targetSat, targetL];
}

export function deriveHarmonicAccent(hex: string, theme: ThemeMode): ExtractedAccent {
  const [r, g, b] = hexToRgbTuple(hex);
  const [h, s, l] = rgbToHsl(r, g, b);

  const shift2 = h > 0.72 || h < 0.12 ? -0.14 : 0.13;
  const shift3 = h > 0.55 ? -0.27 : 0.28;

  const s2 = Math.max(0.56, Math.min(0.9, s > 0.15 ? s * 0.96 : 0.76));
  const l2Base = theme === "light" ? Math.max(0.42, Math.min(0.54, l)) : Math.max(0.54, Math.min(0.68, l));
  const [r2, g2, b2] = hslToRgb(h + shift2, s2, l2Base);

  const s3 = Math.max(0.52, Math.min(0.86, s > 0.15 ? s * 0.9 : 0.72));
  const l3Base = theme === "light" ? 0.48 : 0.58;
  const [r3, g3, b3] = hslToRgb(h + shift3, s3, l3Base);

  return {
    hex: toHex(r, g, b),
    rgb: `${r}, ${g}, ${b}`,
    rgb2: `${r2}, ${g2}, ${b2}`,
    rgb3: `${r3}, ${g3}, ${b3}`,
    hex2: toHex(r2, g2, b2),
  };
}

export async function extractVibrantAccent(
  imageUrl: string,
  theme: ThemeMode,
  signal?: AbortSignal,
): Promise<ExtractedAccent | null> {
  const cacheKey = `${theme}|${imageUrl}`;
  const cached = accentCache.get(cacheKey);
  if (cached) {
    // Refresh insertion order for simple LRU behavior.
    accentCache.delete(cacheKey);
    accentCache.set(cacheKey, cached);
    return cached;
  }

  try {
    if (signal?.aborted) return null;
    const resp = await fetch(imageUrl, signal ? { signal } : undefined);
    if (!resp.ok || signal?.aborted) return null;
    const blob = await resp.blob();
    if (signal?.aborted) return null;
    const bitmap = await createImageBitmap(blob);

    const size = 36;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      bitmap.close();
      return null;
    }
    ctx.drawImage(bitmap, 0, 0, size, size);
    bitmap.close();

    if (signal?.aborted) return null;

    const data = ctx.getImageData(0, 0, size, size).data;

    const bucketCount = 36;
    const rawScores = new Float64Array(bucketCount);
    const sumR = new Float64Array(bucketCount);
    const sumG = new Float64Array(bucketCount);
    const sumB = new Float64Array(bucketCount);
    const weights = new Float64Array(bucketCount);

    let chromaticPixels = 0;
    let totalOpaquePixels = 0;
    let avgLumaSum = 0;

    const half = (size - 1) / 2;

    for (let y = 0; y < size; y++) {
      const dy = (y - half) / half;
      for (let x = 0; x < size; x++) {
        const idx = (y * size + x) * 4;
        const a = data[idx + 3];
        if (a < 128) continue;

        totalOpaquePixels += 1;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        const [h, s, l] = rgbToHsl(r, g, b);
        avgLumaSum += l;

        // Skip near-achromatic pixels so monochrome regions don't pollute red (hue 0) bucket.
        if (s < 0.08 || l < 0.07 || l > 0.92) continue;

        chromaticPixels += 1;
        const dx = (x - half) / half;
        const distSq = Math.min(1, (dx * dx + dy * dy) * 0.5);
        const centerBias = 1.25 - 0.45 * distSq;

        const lumaSweetSpot = Math.max(0.12, 1 - Math.abs(l - 0.5) * 1.45);
        const weight = Math.pow(s, 1.75) * lumaSweetSpot * centerBias;

        const bucket = Math.min(bucketCount - 1, Math.floor(h * bucketCount));
        rawScores[bucket] += weight;
        sumR[bucket] += r * weight;
        sumG[bucket] += g * weight;
        sumB[bucket] += b * weight;
        weights[bucket] += weight;
      }
    }

    // Monochrome / near-grayscale artwork fallback: crisp studio slate-blue rather than arbitrary red.
    if (totalOpaquePixels === 0) return null;
    if (chromaticPixels < 8) {
      const meanL = avgLumaSum / totalOpaquePixels;
      const monoH = meanL > 0.5 ? 0.6 : 0.64; // Cool indigo-slate
      const monoL = theme === "light" ? 0.44 : 0.64;
      const [mr, mg, mb] = hslToRgb(monoH, 0.36, monoL);
      const [mr2, mg2, mb2] = hslToRgb(monoH + 0.08, 0.42, theme === "light" ? 0.5 : 0.58);
      const [mr3, mg3, mb3] = hslToRgb(monoH - 0.08, 0.34, theme === "light" ? 0.54 : 0.52);
      const monoResult: ExtractedAccent = {
        hex: toHex(mr, mg, mb),
        rgb: `${mr}, ${mg}, ${mb}`,
        rgb2: `${mr2}, ${mg2}, ${mb2}`,
        rgb3: `${mr3}, ${mg3}, ${mb3}`,
        hex2: toHex(mr2, mg2, mb2),
      };
      setCachedAccent(cacheKey, monoResult);
      return monoResult;
    }

    // Smooth scores across neighboring hue buckets so colors straddling boundaries unite cleanly.
    const smoothed = new Float64Array(bucketCount);
    for (let i = 0; i < bucketCount; i++) {
      const prev = (i - 1 + bucketCount) % bucketCount;
      const next = (i + 1) % bucketCount;
      smoothed[i] = rawScores[prev] * 0.22 + rawScores[i] * 0.56 + rawScores[next] * 0.22;
    }

    let bestBucket = 0;
    let bestScore = -1;
    for (let i = 0; i < bucketCount; i++) {
      if (weights[i] > 0 && smoothed[i] > bestScore) {
        bestScore = smoothed[i];
        bestBucket = i;
      }
    }

    if (bestScore <= 0 || weights[bestBucket] <= 0) return null;

    // Secondary harmonic bucket at least ~40 deg away
    let secondBucket = -1;
    let secondScore = -1;
    for (let i = 0; i < bucketCount; i++) {
      const dist = Math.min(
        Math.abs(i - bestBucket),
        bucketCount - Math.abs(i - bestBucket),
      );
      if (dist >= 4 && weights[i] > 0 && smoothed[i] > secondScore) {
        secondScore = smoothed[i];
        secondBucket = i;
      }
    }

    // Tertiary bucket >= 70 deg from primary and >= 30 deg from secondary
    let thirdBucket = -1;
    let thirdScore = -1;
    for (let i = 0; i < bucketCount; i++) {
      const dist1 = Math.min(Math.abs(i - bestBucket), bucketCount - Math.abs(i - bestBucket));
      const dist2 =
        secondBucket === -1
          ? 99
          : Math.min(Math.abs(i - secondBucket), bucketCount - Math.abs(i - secondBucket));
      if (dist1 >= 7 && dist2 >= 3 && weights[i] > 0 && smoothed[i] > thirdScore) {
        thirdScore = smoothed[i];
        thirdBucket = i;
      }
    }

    const avgR = sumR[bestBucket] / weights[bestBucket];
    const avgG = sumG[bestBucket] / weights[bestBucket];
    const avgB = sumB[bestBucket] / weights[bestBucket];
    const [rawH, rawS, rawL] = rgbToHsl(avgR, avgG, avgB);
    const [h, s, l] = calibrateForTheme(rawH, rawS, rawL, theme);
    const [fr, fg, fb] = hslToRgb(h, s, l);

    let r2: number;
    let g2: number;
    let b2: number;
    let h2Used: number;
    if (secondBucket !== -1 && weights[secondBucket] > 0 && secondScore >= bestScore * 0.14) {
      const [h2Raw, s2Raw, l2Raw] = rgbToHsl(
        sumR[secondBucket] / weights[secondBucket],
        sumG[secondBucket] / weights[secondBucket],
        sumB[secondBucket] / weights[secondBucket],
      );
      const [h2Cal, s2Cal, l2Cal] = calibrateForTheme(h2Raw, s2Raw, l2Raw, theme);
      h2Used = h2Cal;
      [r2, g2, b2] = hslToRgb(h2Cal, Math.max(0.56, s2Cal * 0.96), l2Cal);
    } else {
      h2Used = (h + 0.13) % 1;
      [r2, g2, b2] = hslToRgb(h2Used, Math.max(0.56, s * 0.94), l);
    }

    let r3: number;
    let g3: number;
    let b3: number;
    if (thirdBucket !== -1 && weights[thirdBucket] > 0 && thirdScore >= bestScore * 0.1) {
      const [h3Raw, s3Raw, l3Raw] = rgbToHsl(
        sumR[thirdBucket] / weights[thirdBucket],
        sumG[thirdBucket] / weights[thirdBucket],
        sumB[thirdBucket] / weights[thirdBucket],
      );
      const [h3Cal, s3Cal, l3Cal] = calibrateForTheme(h3Raw, s3Raw, l3Raw, theme);
      [r3, g3, b3] = hslToRgb(h3Cal, Math.max(0.5, s3Cal * 0.9), l3Cal);
    } else {
      const h3Fallback = (h2Used + 0.18) % 1;
      [r3, g3, b3] = hslToRgb(h3Fallback, Math.max(0.5, s * 0.88), theme === "light" ? 0.48 : 0.56);
    }

    const result: ExtractedAccent = {
      hex: toHex(fr, fg, fb),
      rgb: `${fr}, ${fg}, ${fb}`,
      rgb2: `${r2}, ${g2}, ${b2}`,
      rgb3: `${r3}, ${g3}, ${b3}`,
      hex2: toHex(r2, g2, b2),
    };
    setCachedAccent(cacheKey, result);
    return result;
  } catch {
    return null;
  }
}
