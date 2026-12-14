import {
  ChevronDown,
  Clock,
  CloudDownload,
  Disc3,
  ExternalLink,
  FileAudio,
  Heart,
  Info,
  ListMusic,
  Music2,
  Pause,
  Pencil,
  Play,
  Repeat,
  Repeat1,
  RotateCcw,
  Save,
  Shuffle,
  SkipBack,
  SkipForward,
  Sparkles,
  Tag,
  Type,
  Undo2,
  Volume1,
  Volume2,
  VolumeX,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, coverSrc } from "../api";
import {
  getPlaybackPositionSec,
  getStoreSnapshot,
  playerActions,
  showToast,
  subscribePlaybackPosition,
  usePlaybackPosition,
  usePlayerStore,
  useTrackMap,
} from "../store/usePlayerStore";
import type { LyricLine, LyricsData, LyricWord, Track } from "../types";
import {
  formatFileSize,
  formatLrcStamp,
  formatLrcWordStamp,
  formatTime,
} from "../utils/format";
import { CoverArt } from "./CoverArt";
import { PlayingBars } from "./PlayingBars";

const METADATA_TAGS = new Set([
  "ti",
  "ar",
  "al",
  "au",
  "by",
  "length",
  "re",
  "ve",
  "la",
  "tool",
  "id",
  "lyricist",
  "encoding",
]);

function isAsciiDigits(s: string): boolean {
  return /^\d+$/.test(s);
}

function parseSecondsField(raw: string): number | null {
  const normalized = raw.trim().replace(",", ".");
  const dotIdx = normalized.indexOf(".");
  let intPart = normalized;
  let fracPart: string | null = null;
  if (dotIdx !== -1) {
    intPart = normalized.slice(0, dotIdx);
    fracPart = normalized.slice(dotIdx + 1);
    if (!isAsciiDigits(intPart) || !isAsciiDigits(fracPart)) return null;
  } else if (!isAsciiDigits(intPart)) {
    return null;
  }
  if (intPart.length !== 2) return null;
  const whole = Number(intPart);
  if (!Number.isInteger(whole) || whole >= 60) return null;
  const frac = fracPart ? Number(`0.${fracPart}`) : 0;
  return Number.isFinite(frac) ? whole + frac : null;
}

function parseLrcTimestampClient(tag: string): number | null {
  const parts = tag.trim().split(":").map((p) => p.trim());
  if (parts.length === 2) {
    const [p1, p2] = parts;
    if (!isAsciiDigits(p1)) return null;
    const mins = Number(p1);
    const secs = parseSecondsField(p2);
    if (secs === null) return null;
    const total = mins * 60 + secs;
    return Number.isFinite(total) ? total : null;
  }
  if (parts.length === 3) {
    const [p1, p2, p3] = parts;
    if (p3.includes(".") || p3.includes(",")) {
      if (!isAsciiDigits(p1) || !isAsciiDigits(p2) || p2.length !== 2) return null;
      const hours = Number(p1);
      const mins = Number(p2);
      if (mins >= 60) return null;
      const secs = parseSecondsField(p3);
      if (secs === null) return null;
      const total = hours * 3600 + mins * 60 + secs;
      return Number.isFinite(total) ? total : null;
    }
    if (!isAsciiDigits(p1) || !isAsciiDigits(p2) || !isAsciiDigits(p3) || p2.length !== 2) {
      return null;
    }
    const mins = Number(p1);
    const secsWhole = Number(p2);
    if (secsWhole >= 60) return null;
    const frac = Number(`0.${p3}`);
    const total = mins * 60 + secsWhole + frac;
    return Number.isFinite(total) ? total : null;
  }
  return null;
}

function parseEnhancedLrcLineClient(input: string): {
  text: string;
  words: LyricWord[];
  endTimeSec: number | null;
} {
  if (!input.includes("<")) {
    return { text: input, words: [], endTimeSec: null };
  }

  let cleanText = "";
  const rawSegments: { timeSec: number | null; text: string }[] = [];
  let currentTime: number | null = null;
  let currentBuf = "";
  let hasWordTags = false;
  let rest = input;

  while (true) {
    const open = rest.indexOf("<");
    if (open === -1) break;
    const before = rest.slice(0, open);
    cleanText += before;
    currentBuf += before;

    const afterOpen = rest.slice(open + 1);
    const close = afterOpen.indexOf(">");
    if (close !== -1) {
      const inner = afterOpen.slice(0, close);
      const ts = parseLrcTimestampClient(inner);
      if (ts !== null) {
        hasWordTags = true;
        if (currentBuf.length > 0 || currentTime !== null) {
          rawSegments.push({ timeSec: currentTime, text: currentBuf });
          currentBuf = "";
        }
        currentTime = ts;
        rest = afterOpen.slice(close + 1);
        continue;
      }
    }
    cleanText += "<";
    currentBuf += "<";
    rest = afterOpen;
  }

  cleanText += rest;
  currentBuf += rest;
  if (currentBuf.length > 0 || currentTime !== null) {
    rawSegments.push({ timeSec: currentTime, text: currentBuf });
  }

  const finalText = cleanText.trim();
  const lastSeg = rawSegments[rawSegments.length - 1];
  const trailingEnd =
    lastSeg && lastSeg.text.trim().length === 0 ? lastSeg.timeSec : null;
  if (!hasWordTags || !finalText) {
    return { text: finalText, words: [], endTimeSec: trailingEnd };
  }

  const words: LyricWord[] = [];
  for (const seg of rawSegments) {
    if (seg.text.trim().length === 0) {
      if (words.length > 0) {
        const last = words[words.length - 1];
        if (seg.text.length > 0) {
          last.text += seg.text;
        }
        if (seg.timeSec !== null && (last.endTimeSec === null || last.endTimeSec === undefined)) {
          last.endTimeSec =
            last.timeSec !== null ? Math.max(last.timeSec, seg.timeSec) : seg.timeSec;
        }
      }
      continue;
    }
    words.push({
      timeSec: seg.timeSec,
      endTimeSec: null,
      text: words.length === 0 ? seg.text.trimStart() : seg.text,
      isBackground: false,
    });
  }
  if (words.length > 0) {
    words[words.length - 1].text = words[words.length - 1].text.trimEnd();
  }
  const lineEnd =
    trailingEnd !== null && words.length > 0
      ? (() => {
          const wt = words[words.length - 1].timeSec;
          return wt !== null ? Math.max(wt, trailingEnd) : trailingEnd;
        })()
      : trailingEnd;
  return { text: finalText, words, endTimeSec: lineEnd };
}

function parseLrcDraft(raw: string): { lines: LyricLine[]; isSynced: boolean } {
  interface DraftEntry {
    rawTimeSec: number | null;
    anchorRawSec: number | null;
    lineIdx: number;
    subIdx: number;
    endTimeSec: number | null;
    text: string;
    words: LyricWord[];
  }
  const entries: DraftEntry[] = [];
  let hasAnyTimed = false;
  let offsetSec = 0;
  let lastTimedRaw: number | null = null;

  const rawLines = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const line = rawLines[lineIdx].trim();
    if (!line) continue;

    if (line.toLowerCase().startsWith("[offset:") && line.endsWith("]")) {
      const ms = Number(line.slice(8, -1).trim());
      if (Number.isFinite(ms)) {
        offsetSec = ms / 1000;
      }
      continue;
    }

    if (line.startsWith("[") && line.endsWith("]")) {
      const inner = line.slice(1, -1);
      if (parseLrcTimestampClient(inner) === null) {
        const colon = inner.indexOf(":");
        if (colon > 0) {
          const tagName = inner.slice(0, colon).trim().toLowerCase();
          if (METADATA_TAGS.has(tagName) || tagName.startsWith("x-")) {
            continue;
          }
        }
      }
    }

    let remaining = line;
    const stamps: number[] = [];
    while (remaining.startsWith("[")) {
      const closeIdx = remaining.indexOf("]");
      if (closeIdx === -1) break;
      const t = parseLrcTimestampClient(remaining.slice(1, closeIdx));
      if (t === null) break;
      stamps.push(t);
      remaining = remaining.slice(closeIdx + 1).trimStart();
    }

    if (stamps.length > 0) {
      hasAnyTimed = true;
      const { text, words: baseWords, endTimeSec: baseEnd } = parseEnhancedLrcLineClient(
        remaining.trim(),
      );
      const firstT = stamps[0];
      for (let subIdx = 0; subIdx < stamps.length; subIdx++) {
        const t = stamps[subIdx];
        lastTimedRaw = t;
        const delta = t - firstT;
        const words =
          baseWords.length === 0 || Math.abs(delta) < 1e-9
            ? baseWords.map((w) => ({ ...w }))
            : baseWords.map((w) => ({
                timeSec: w.timeSec !== null ? w.timeSec + delta : null,
                endTimeSec:
                  w.endTimeSec !== null && w.endTimeSec !== undefined
                    ? w.endTimeSec + delta
                    : null,
                text: w.text,
                isBackground: w.isBackground,
              }));
        const lineEnd =
          baseEnd !== null ? (Math.abs(delta) < 1e-9 ? baseEnd : baseEnd + delta) : null;
        entries.push({
          rawTimeSec: t,
          anchorRawSec: t,
          lineIdx,
          subIdx,
          endTimeSec: lineEnd,
          text,
          words,
        });
      }
    } else {
      entries.push({
        rawTimeSec: null,
        anchorRawSec: lastTimedRaw,
        lineIdx,
        subIdx: 0,
        endTimeSec: null,
        text: line,
        words: [],
      });
    }
  }

  if (hasAnyTimed) {
    const sortable = entries.map((e) => {
      const adjTime = e.rawTimeSec !== null ? Math.max(0, e.rawTimeSec - offsetSec) : null;
      const adjEnd =
        e.endTimeSec !== null
          ? (() => {
              const s = Math.max(0, e.endTimeSec - offsetSec);
              return adjTime !== null ? Math.max(adjTime, s) : s;
            })()
          : null;
      const words = e.words.map((w) => {
        const wt = w.timeSec !== null ? Math.max(0, w.timeSec - offsetSec) : null;
        let we =
          w.endTimeSec !== null && w.endTimeSec !== undefined
            ? Math.max(0, w.endTimeSec - offsetSec)
            : null;
        if (wt !== null && we !== null) we = Math.max(wt, we);
        return {
          ...w,
          timeSec: wt,
          endTimeSec: we,
        };
      });
      const sortKey = e.anchorRawSec !== null ? Math.max(0, e.anchorRawSec - offsetSec) : -1;
      return {
        sortKey,
        lineIdx: e.lineIdx,
        subIdx: e.subIdx,
        line: {
          timeSec: adjTime,
          endTimeSec: adjEnd,
          text: e.text,
          words,
          agent: null,
          isBackground: false,
        } satisfies LyricLine,
      };
    });
    sortable.sort(
      (a, b) => a.sortKey - b.sortKey || a.lineIdx - b.lineIdx || a.subIdx - b.subIdx,
    );
    return {
      lines: sortable.map((s) => s.line),
      isSynced: true,
    };
  }

  return {
    lines: entries.map((e) => ({
      timeSec: null,
      endTimeSec: null,
      text: e.text,
      words: [],
      agent: null,
      isBackground: false,
    })),
    isSynced: false,
  };
}

interface RenderWordToken {
  key: string;
  leadingSpace: string;
  coreText: string;
  trailingSpace: string;
  startSec: number;
  endSec: number;
  seekSec: number;
  isBackground: boolean;
}

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;

function buildLineRenderWords(
  line: LyricLine,
  nextTimedSec: number | null,
): RenderWordToken[] {
  const lineStart = line.timeSec ?? 0;
  const lineWords = line.words;

  if (lineWords && lineWords.length > 0) {
    const resolvedStarts: number[] = new Array(lineWords.length).fill(lineStart);
    let cursor = lineStart;
    let i = 0;
    while (i < lineWords.length) {
      const wt = lineWords[i].timeSec;
      if (wt !== null) {
        cursor = Math.max(cursor, wt);
        resolvedStarts[i] = cursor;
        i += 1;
        continue;
      }
      // Distribute untimed segment(s) evenly up to the next timed word or estimated window
      let j = i;
      let runWeight = 0;
      while (j < lineWords.length && lineWords[j].timeSec === null) {
        runWeight += Math.max(1, lineWords[j].text.trim().length);
        j += 1;
      }
      const runEnd =
        j < lineWords.length && lineWords[j].timeSec !== null
          ? Math.max(cursor + 0.12, lineWords[j].timeSec as number)
          : nextTimedSec !== null && nextTimedSec > cursor
            ? Math.min(nextTimedSec, cursor + Math.max(0.45, runWeight * 0.085))
            : cursor + Math.max(0.45, runWeight * 0.085);
      const span = Math.max(0.1, runEnd - cursor);
      let acc = 0;
      for (let k = i; k < j; k++) {
        resolvedStarts[k] = cursor + (acc / Math.max(1, runWeight)) * span;
        acc += Math.max(1, lineWords[k].text.trim().length);
      }
      cursor = runEnd;
      i = j;
    }

    const tokens: RenderWordToken[] = [];
    for (let k = 0; k < lineWords.length; k++) {
      const rawText = lineWords[k].text;
      const coreText = rawText.trim();
      if (!coreText) continue;
      const leadingSpace = rawText.match(/^\s+/)?.[0] ?? "";
      const trailingSpace = rawText.match(/\s+$/)?.[0] ?? "";
      const startSec = resolvedStarts[k];
      const explicitEnd = lineWords[k].endTimeSec ?? null;
      let endSec: number;
      if (explicitEnd !== null && Number.isFinite(explicitEnd)) {
        endSec = Math.max(startSec + 0.06, explicitEnd);
      } else if (k + 1 < lineWords.length) {
        endSec = Math.max(startSec + 0.06, resolvedStarts[k + 1]);
      } else {
        const sustainTail = Math.max(0.85, coreText.length * 0.14 + 0.45);
        if (nextTimedSec !== null && nextTimedSec > startSec) {
          endSec = startSec + Math.min(nextTimedSec - startSec, sustainTail);
        } else {
          endSec = startSec + Math.max(1.8, sustainTail);
        }
      }
      tokens.push({
        key: `${k}-${coreText}`,
        leadingSpace,
        coreText,
        trailingSpace,
        startSec,
        endSec,
        seekSec: lineWords[k].timeSec ?? lineStart,
        isBackground: Boolean(lineWords[k].isBackground || line.isBackground),
      });
    }
    return tokens;
  }

  // Fallback for standard line-synced .lrc: character-length weighted distribution
  const trimmed = line.text.trim();
  if (!trimmed) return [];

  let pieces: { coreText: string; trailingSpace: string }[];
  const rawSplits = trimmed.split(/\s+/).filter(Boolean);
  if (rawSplits.length === 1 && trimmed.length >= 4 && CJK_CHAR_RE.test(trimmed)) {
    const chars = Array.from(trimmed);
    pieces = chars.map((ch) => ({ coreText: ch, trailingSpace: "" }));
  } else {
    pieces = rawSplits.map((word, idx) => ({
      coreText: word,
      trailingSpace: idx < rawSplits.length - 1 ? " " : "",
    }));
  }

  const totalChars = pieces.reduce((acc, p) => acc + p.coreText.length, 0);
  const naturalDur = Math.max(1.05, Math.min(5.4, 0.42 + totalChars * 0.082));
  let windowDur = naturalDur;
  if (line.endTimeSec !== null && line.endTimeSec !== undefined && line.endTimeSec > lineStart) {
    windowDur = Math.max(0.28, line.endTimeSec - lineStart);
  } else if (nextTimedSec !== null && nextTimedSec > lineStart) {
    const gap = nextTimedSec - lineStart;
    windowDur = gap <= naturalDur ? Math.max(0.32, gap * 0.94) : Math.min(gap * 0.94, naturalDur);
  }

  const weights = pieces.map((p) => Math.max(2, p.coreText.length + 1.1));
  const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
  let accWeight = 0;

  return pieces.map((p, idx) => {
    const startSec = lineStart + (accWeight / totalWeight) * windowDur;
    accWeight += weights[idx];
    const endSec = Math.max(
      startSec + 0.08,
      lineStart + (accWeight / totalWeight) * windowDur,
    );
    return {
      key: `${idx}-${p.coreText}`,
      leadingSpace: "",
      coreText: p.coreText,
      trailingSpace: p.trailingSpace,
      startSec,
      endSec,
      seekSec: lineStart,
      isBackground: Boolean(line.isBackground),
    };
  });
}

function shiftLrcDraftTimestamps(raw: string, deltaSec: number): string {
  const shiftTag = (full: string, openCh: string, inner: string) => {
    const parsed = parseLrcTimestampClient(inner);
    if (parsed === null) return full;
    const shifted = Math.max(0, parsed + deltaSec);
    return openCh === "<" ? formatLrcWordStamp(shifted) : formatLrcStamp(shifted);
  };

  return raw
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/\[([^\]]+)\]/g, (full, inner: string) => shiftTag(full, "[", inner))
        .replace(/<([^>]+)>/g, (full, inner: string) => shiftTag(full, "<", inner)),
    )
    .join("\n");
}

interface RenderWordGroup {
  leadingSpace: string;
  trailingSpace: string;
  tokens: RenderWordToken[];
}

function groupWordTokensForWrap(tokens: RenderWordToken[]): RenderWordGroup[] {
  const groups: RenderWordGroup[] = [];
  let current: RenderWordToken[] = [];
  let currentLeading = "";

  for (const tok of tokens) {
    if (tok.leadingSpace && current.length > 0) {
      groups.push({
        leadingSpace: currentLeading,
        trailingSpace: "",
        tokens: current,
      });
      current = [tok];
      currentLeading = tok.leadingSpace;
    } else {
      if (current.length === 0) {
        currentLeading = tok.leadingSpace;
      }
      current.push(tok);
    }
    if (tok.trailingSpace) {
      groups.push({
        leadingSpace: currentLeading,
        trailingSpace: tok.trailingSpace,
        tokens: current,
      });
      current = [];
      currentLeading = "";
    }
  }
  if (current.length > 0) {
    groups.push({
      leadingSpace: currentLeading,
      trailingSpace: "",
      tokens: current,
    });
  }
  return groups;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(1e-6, edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

interface PreparedLyricLine {
  idx: number;
  line: LyricLine;
  lineStartSec: number | null;
  lineEndSec: number | null;
  nextTimedSec: number | null;
  isEmptyInterlude: boolean;
  hasPostInterludeGap: boolean;
  postInterludeStart: number;
  postInterludeEnd: number;
  tokens: RenderWordToken[];
  wordGroups: RenderWordGroup[] | null;
}

interface SyncedLyricsStageProps {
  lyrics: LyricsData | null;
  loadingLyrics: boolean;
  trackId: string | null;
  durationSec: number;
  isPlaying: boolean;
  speed: number;
  globalOffsetSec: number;
  fetchingLyrics: boolean;
  onFetchLyrics: () => void;
  onAdjustGlobalOffset: (nextOffset: number) => void;
  onSeek: (targetSec: number) => void;
  onStartEditing: () => void;
}

const SyncedLyricsStage = memo(function SyncedLyricsStage({
  lyrics,
  loadingLyrics,
  trackId,
  durationSec,
  isPlaying,
  speed,
  globalOffsetSec,
  fetchingLyrics,
  onFetchLyrics,
  onAdjustGlobalOffset,
  onSeek,
  onStartEditing,
}: SyncedLyricsStageProps) {
  const [userPausedScroll, setUserPausedScroll] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const lineElRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const wordSpanRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const groupSpanRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const introWrapRef = useRef<HTMLDivElement>(null);
  const introDotRefs = useRef<(HTMLSpanElement | null)[]>([null, null, null]);
  const interludeRowDotRefs = useRef<Map<number, (HTMLSpanElement | null)[]>>(new Map());
  const interludeRowFallbackRefs = useRef<Map<number, HTMLSpanElement>>(new Map());
  const interludeRowDotsWrapRefs = useRef<Map<number, HTMLSpanElement>>(new Map());
  const postWrapRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const postDotRefs = useRef<Map<number, (HTMLSpanElement | null)[]>>(new Map());

  const userScrollTimerRef = useRef<number | null>(null);
  const userPausedScrollRef = useRef(false);
  const totalOffsetRef = useRef(globalOffsetSec);
  const lastFocusMapRef = useRef<Map<number, string>>(new Map());
  const lastDelayMapRef = useRef<Map<number, string>>(new Map());
  const animatedLinesRef = useRef<Set<number>>(new Set());
  const lastAppliedPosRef = useRef<number>(-999);
  const isPlayingRef = useRef(isPlaying);
  const speedRef = useRef(speed);
  const rafIdRef = useRef<number>(0);
  const ensureLoopRunningRef = useRef<() => void>(() => {});

  // Rock-steady phase-locked 60-120fps playback clock
  const initialPos = getPlaybackPositionSec();
  const clockRef = useRef({
    trackId,
    rawPos: initialPos,
    playing: isPlaying,
    speed,
    basePos: initialPos,
    baseTimeMs: performance.now(),
    corrTotalDelta: 0,
    corrStartTimeMs: performance.now(),
  });

  // Critically damped spring scroll integrator (stiffness ~70, damping ~17)
  const scrollSpringRef = useRef({
    y: 0,
    v: 0,
    targetY: 0,
    active: false,
    lastTimeMs: performance.now(),
    lastFocusIdx: -999,
  });

  const { preparedLines, firstTimedSec, showIntroEligible } = useMemo(() => {
    if (!lyrics || lyrics.lines.length === 0) {
      return {
        preparedLines: [] as PreparedLyricLine[],
        firstTimedSec: null as number | null,
        showIntroEligible: false,
      };
    }

    const lines = lyrics.lines;
    const nextTimedByIdx: (number | null)[] = new Array(lines.length).fill(null);
    if (lyrics.isSynced) {
      for (let i = 0; i < lines.length; i++) {
        const ti = lines[i].timeSec;
        for (let j = i + 1; j < lines.length; j++) {
          const tj = lines[j].timeSec;
          if (tj !== null && (ti === null || tj > ti + 0.005)) {
            nextTimedByIdx[i] = tj;
            break;
          }
        }
      }
    }

    const firstTimed = lyrics.isSynced
      ? (lines.find((l) => l.timeSec !== null)?.timeSec ?? null)
      : null;

    const prepared: PreparedLyricLine[] = lines.map((line, idx) => {
      const nextTimed = nextTimedByIdx[idx] ?? null;
      const isEmptyInterlude = line.text.trim() === "";
      const tokens =
        lyrics.isSynced && line.timeSec !== null
          ? buildLineRenderWords(line, nextTimed)
          : [];
      const wordGroups =
        lyrics.isSynced && !isEmptyInterlude && tokens.length > 0
          ? groupWordTokensForWrap(tokens)
          : null;
      const maxWordEnd =
        tokens.length > 0
          ? tokens.reduce((m, tok) => Math.max(m, tok.endSec), 0)
          : null;
      const lineStartSec = line.timeSec;
      const lineEndSec =
        lineStartSec === null
          ? null
          : Math.max(
              lineStartSec + 0.08,
              line.endTimeSec ?? maxWordEnd ?? nextTimed ?? lineStartSec + 2.4,
            );

      const gapFromStart =
        lineStartSec !== null && nextTimed !== null ? nextTimed - lineStartSec : 0;
      const gapAfterEnd =
        lineEndSec !== null && nextTimed !== null ? nextTimed - lineEndSec : 0;
      const hasPostInterludeGap =
        lyrics.isSynced &&
        !isEmptyInterlude &&
        lineStartSec !== null &&
        nextTimed !== null &&
        (gapFromStart >= 7.0 || gapAfterEnd >= 4.0);
      const postInterludeStart =
        lineStartSec !== null && lineEndSec !== null
          ? Math.max(lineStartSec + 2.4, lineEndSec + 0.65)
          : 0;
      const postInterludeEnd = nextTimed !== null ? nextTimed - 0.35 : 0;

      return {
        idx,
        line,
        lineStartSec,
        lineEndSec,
        nextTimedSec: nextTimed,
        isEmptyInterlude,
        hasPostInterludeGap:
          hasPostInterludeGap && postInterludeEnd > postInterludeStart + 0.4,
        postInterludeStart,
        postInterludeEnd,
        tokens,
        wordGroups,
      };
    });

    return {
      preparedLines: prepared,
      firstTimedSec: firstTimed,
      showIntroEligible: Boolean(
        lyrics.isSynced && firstTimed !== null && firstTimed >= 2.5,
      ),
    };
  }, [lyrics]);

  const readSmoothPos = useCallback(
    (nowMs: number) => {
      const c = clockRef.current;
      const elapsedSec = c.playing
        ? Math.min(0.25, Math.max(0, (nowMs - c.baseTimeMs) / 1000))
        : 0;
      const slewFrac =
        c.corrTotalDelta !== 0
          ? Math.min(1, Math.max(0, (nowMs - c.corrStartTimeMs) / 150))
          : 1;
      let pos = c.basePos + elapsedSec * c.speed + c.corrTotalDelta * slewFrac;
      if (durationSec > 0) {
        pos = Math.min(durationSec, Math.max(0, pos));
      } else {
        pos = Math.max(0, pos);
      }
      return pos;
    },
    [durationSec],
  );

  const setInterludeDotRowProgress = useCallback(
    (dots: (HTMLSpanElement | null)[] | undefined, progress: number) => {
      if (!dots) return;
      const clamped = Math.max(0, Math.min(1, progress));
      for (let i = 0; i < 3; i++) {
        const dot = dots[i];
        if (!dot) continue;
        const start = i / 3;
        const end = (i + 1) / 3;
        const localFill = Math.max(0, Math.min(1, (clamped - start) / (end - start)));
        const opacity = 0.28 + localFill * 0.72;
        const scale = 0.86 + localFill * 0.28;
        dot.style.opacity = opacity.toFixed(3);
        dot.style.transform = `scale(${scale.toFixed(3)})`;
        dot.style.boxShadow =
          localFill > 0.35
            ? `0 0 14px rgba(255, 255, 255, ${(0.45 * localFill).toFixed(2)})`
            : "none";
      }
    },
    [],
  );

  const computeScrollTargetForLine = useCallback((focusIdx: number): number | null => {
    const container = scrollContainerRef.current;
    if (!container) return null;
    if (focusIdx === -1) return 0;
    const el = lineElRefs.current.get(focusIdx);
    if (!el) return null;
    const cRect = container.getBoundingClientRect();
    const eRect = el.getBoundingClientRect();
    if (cRect.height <= 0) return null;
    return Math.max(
      0,
      container.scrollTop + (eRect.top - cRect.top) - cRect.height * 0.36 + eRect.height * 0.5,
    );
  }, []);

  const applyVisualFrame = useCallback(
    (smoothPos: number, forceFullSweep = false) => {
      if (!lyrics || preparedLines.length === 0) return;
      const effectivePos = Math.max(0, smoothPos + totalOffsetRef.current);
      const isJump =
        forceFullSweep ||
        lastAppliedPosRef.current < 0 ||
        Math.abs(effectivePos - lastAppliedPosRef.current) > 0.28;
      lastAppliedPosRef.current = effectivePos;

      // Toggle intro interlude dots smoothly without React re-render
      if (introWrapRef.current && showIntroEligible && firstTimedSec !== null) {
        const showIntro = effectivePos < firstTimedSec;
        const wantVisible = showIntro ? "true" : "false";
        if (introWrapRef.current.dataset.visible !== wantVisible) {
          introWrapRef.current.dataset.visible = wantVisible;
        }
        if (showIntro && firstTimedSec > 0) {
          setInterludeDotRowProgress(introDotRefs.current, effectivePos / firstTimedSec);
        }
      }

      // Resolve anticipatory scroll focus (+0.22s) separately from precise line reveal (+0.04s)
      let rawRevealIdx = -1;
      let rawScrollIdx = -1;
      if (lyrics.isSynced) {
        for (let i = 0; i < preparedLines.length; i++) {
          const st = preparedLines[i].lineStartSec;
          if (st !== null) {
            if (st <= effectivePos + 0.04) {
              rawRevealIdx = i;
            }
            if (st <= effectivePos + 0.22) {
              rawScrollIdx = i;
            }
          }
        }
      }

      const groupStartIndex = (idx: number): number => {
        let out = idx;
        if (out > 0) {
          const anchorTs = preparedLines[out].lineStartSec;
          if (anchorTs !== null) {
            while (
              out > 0 &&
              preparedLines[out - 1].lineStartSec !== null &&
              Math.abs((preparedLines[out - 1].lineStartSec as number) - anchorTs) < 0.005
            ) {
              out -= 1;
            }
          }
        }
        return out;
      };

      const revealFocusIdx = groupStartIndex(rawRevealIdx);
      const scrollFocusIdx = groupStartIndex(rawScrollIdx);

      const nextAnimatedLines = new Set<number>();

      for (let i = 0; i < preparedLines.length; i++) {
        const item = preparedLines[i];
        const el = lineElRefs.current.get(i);
        if (!el) continue;

        const st = item.lineStartSec;
        const en = item.lineEndSec;
        const inActiveWindow =
          lyrics.isSynced &&
          st !== null &&
          en !== null &&
          effectivePos >= st - 0.04 &&
          effectivePos <= en + 0.72;

        if (inActiveWindow) {
          nextAnimatedLines.add(i);
        }

        let focusAttr: string;
        let delayStr = "0ms";
        if (!lyrics.isSynced) {
          focusAttr = "plain";
        } else if (inActiveWindow) {
          focusAttr = "active";
        } else if (revealFocusIdx !== -1 && i < revealFocusIdx) {
          focusAttr = "past";
          const dist = Math.abs(i - revealFocusIdx);
          delayStr = `${Math.min(dist * 32, 190)}ms`;
        } else {
          const dist = revealFocusIdx === -1 ? i + 1 : Math.abs(i - revealFocusIdx);
          focusAttr = dist === 1 ? "near1" : dist === 2 ? "near2" : "far";
          delayStr = `${Math.min(dist * 32, 190)}ms`;
        }

        if (lastFocusMapRef.current.get(i) !== focusAttr) {
          el.setAttribute("data-focus", focusAttr);
          lastFocusMapRef.current.set(i, focusAttr);
        }
        if (lastDelayMapRef.current.get(i) !== delayStr) {
          el.style.setProperty("--line-delay", delayStr);
          lastDelayMapRef.current.set(i, delayStr);
        }

        // Empty interlude dot lines
        if (item.isEmptyInterlude && lyrics.isSynced) {
          const dotsWrap = interludeRowDotsWrapRefs.current.get(i);
          const fallbackEl = interludeRowFallbackRefs.current.get(i);
          if (dotsWrap && fallbackEl) {
            const wantActive = inActiveWindow ? "inline-flex" : "none";
            const wantIdle = inActiveWindow ? "none" : "inline-flex";
            if (dotsWrap.style.display !== wantActive) dotsWrap.style.display = wantActive;
            if (fallbackEl.style.display !== wantIdle) fallbackEl.style.display = wantIdle;
            if (inActiveWindow && st !== null && item.nextTimedSec !== null && item.nextTimedSec > st) {
              setInterludeDotRowProgress(
                interludeRowDotRefs.current.get(i),
                (effectivePos - st) / (item.nextTimedSec - st),
              );
            }
          }
        }

        // Post-line instrumental interlude dots (smooth height/opacity transition without snap)
        if (item.hasPostInterludeGap) {
          const postWrap = postWrapRefs.current.get(i);
          if (postWrap) {
            const showPost =
              i === rawRevealIdx &&
              effectivePos >= item.postInterludeStart &&
              effectivePos < item.postInterludeEnd;
            const wantVisible = showPost ? "true" : "false";
            if (postWrap.dataset.visible !== wantVisible) {
              postWrap.dataset.visible = wantVisible;
            }
            if (showPost) {
              const postProg =
                (effectivePos - item.postInterludeStart) /
                Math.max(0.2, item.postInterludeEnd - item.postInterludeStart);
              setInterludeDotRowProgress(postDotRefs.current.get(i), postProg);
            }
          }
        }

        // Determine if word CSS vars on this line need updating this frame
        const wasAnimated = animatedLinesRef.current.has(i);
        if (!isJump && !inActiveWindow && !wasAnimated) {
          continue;
        }

        const groups = item.wordGroups;
        if (!groups) continue;

        for (let gi = 0; gi < groups.length; gi++) {
          const group = groups[gi];
          if (group.tokens.length === 0) continue;
          const groupFirstTok = group.tokens[0];
          const groupLastTok = group.tokens[group.tokens.length - 1];
          const groupStart = groupFirstTok.startSec;
          const groupEnd = Math.max(groupStart + 0.05, groupLastTok.endSec);
          const groupSpan = Math.max(0.05, groupEnd - groupStart);
          const groupEl = groupSpanRefs.current.get(`${i}:g:${gi}`);

          if (!inActiveWindow && st !== null && effectivePos < st - 0.04) {
            for (const tok of group.tokens) {
              const spanEl = wordSpanRefs.current.get(`${i}:${tok.key}`);
              if (spanEl) {
                spanEl.style.setProperty("--word-progress", "0");
              }
            }
            if (groupEl) {
              groupEl.style.setProperty("--group-lift", "0");
              groupEl.style.setProperty("--group-bloom", "0");
              groupEl.style.setProperty("--group-glow", "0");
            }
            continue;
          }

          if (!inActiveWindow && en !== null && effectivePos > en + 0.72) {
            for (const tok of group.tokens) {
              const spanEl = wordSpanRefs.current.get(`${i}:${tok.key}`);
              if (spanEl) {
                spanEl.style.setProperty("--word-progress", "1");
              }
            }
            if (groupEl) {
              groupEl.style.setProperty("--group-lift", "0");
              groupEl.style.setProperty("--group-bloom", "0");
              groupEl.style.setProperty("--group-glow", "0");
            }
            continue;
          }

          for (const tok of group.tokens) {
            const spanEl = wordSpanRefs.current.get(`${i}:${tok.key}`);
            if (!spanEl) continue;
            const tokSpan = Math.max(0.05, tok.endSec - tok.startSec);
            let sweepProgress = 0;
            if (effectivePos >= tok.endSec) {
              sweepProgress = 1;
            } else if (effectivePos > tok.startSec) {
              const raw = (effectivePos - tok.startSec) / tokSpan;
              const smooth = raw * raw * (3 - 2 * raw);
              sweepProgress = 0.82 * raw + 0.18 * smooth;
            }
            spanEl.style.setProperty("--word-progress", sweepProgress.toFixed(4));
          }

          if (groupEl) {
            let lift = 0;
            const attackDur = Math.max(0.03, Math.min(0.28, groupSpan * 0.45));
            if (effectivePos >= groupStart && effectivePos <= groupEnd) {
              lift = smoothstep(groupStart, groupStart + attackDur, effectivePos);
            } else if (effectivePos > groupEnd && effectivePos < groupEnd + 0.55) {
              lift = 1 - smoothstep(groupEnd, groupEnd + 0.55, effectivePos);
            }

            let bloom = 0;
            if (groupSpan >= 0.55) {
              const sustainAmp = Math.min(1, 0.65 + (groupSpan - 0.55) * 0.55);
              let sustainEnv = 0;
              if (effectivePos >= groupStart && effectivePos <= groupEnd) {
                const p = (effectivePos - groupStart) / groupSpan;
                sustainEnv = smoothstep(0.04, 0.46, p);
              } else if (effectivePos > groupEnd && effectivePos < groupEnd + 0.6) {
                sustainEnv = 1 - smoothstep(groupEnd, groupEnd + 0.6, effectivePos);
              }
              bloom = sustainEnv * sustainAmp;
            }
            const glow = bloom + lift * 0.24;

            groupEl.style.setProperty("--group-lift", lift.toFixed(4));
            groupEl.style.setProperty("--group-bloom", bloom.toFixed(4));
            groupEl.style.setProperty("--group-glow", glow.toFixed(4));
          }
        }
      }

      animatedLinesRef.current = nextAnimatedLines;

      // Update critically-damped scroll spring target using anticipatory focus
      if (lyrics.isSynced) {
        const spring = scrollSpringRef.current;
        if (scrollFocusIdx !== spring.lastFocusIdx) {
          spring.lastFocusIdx = scrollFocusIdx;
          if (!userPausedScrollRef.current) {
            const target = computeScrollTargetForLine(scrollFocusIdx);
            if (target !== null) {
              if (!spring.active && scrollContainerRef.current) {
                spring.y = scrollContainerRef.current.scrollTop;
                spring.lastTimeMs = performance.now();
              }
              spring.targetY = target;
              spring.active = true;
              ensureLoopRunningRef.current();
            }
          }
        }
      }
    },
    [
      lyrics,
      preparedLines,
      showIntroEligible,
      firstTimedSec,
      setInterludeDotRowProgress,
      computeScrollTargetForLine,
    ],
  );

  // Sync clock phase from external non-React playback subscription (zero React re-renders)
  const syncClockToPosition = useCallback(
    (nextPosSec: number) => {
      const nowMs = performance.now();
      const prev = clockRef.current;
      const prevElapsed = prev.playing
        ? Math.min(0.25, Math.max(0, (nowMs - prev.baseTimeMs) / 1000))
        : 0;
      const prevSlewFrac =
        prev.corrTotalDelta !== 0
          ? Math.min(1, Math.max(0, (nowMs - prev.corrStartTimeMs) / 150))
          : 1;
      const predNow = prev.basePos + prevElapsed * prev.speed + prev.corrTotalDelta * prevSlewFrac;
      const drift = nextPosSec - predNow;
      const rawDelta = nextPosSec - prev.rawPos;

      const isDiscontinuous =
        prev.trackId !== trackId ||
        !isPlayingRef.current ||
        !prev.playing ||
        rawDelta < -0.05 ||
        Math.abs(drift) >= 0.15;

      if (isDiscontinuous) {
        clockRef.current = {
          trackId,
          rawPos: nextPosSec,
          playing: isPlayingRef.current,
          speed: speedRef.current,
          basePos: nextPosSec,
          baseTimeMs: nowMs,
          corrTotalDelta: 0,
          corrStartTimeMs: nowMs,
        };
        applyVisualFrame(nextPosSec, prev.trackId !== trackId || Math.abs(drift) >= 0.28);
      } else {
        clockRef.current = {
          trackId,
          rawPos: nextPosSec,
          playing: isPlayingRef.current,
          speed: speedRef.current,
          basePos: predNow,
          baseTimeMs: nowMs,
          corrTotalDelta: drift,
          corrStartTimeMs: nowMs,
        };
      }
      ensureLoopRunningRef.current();
    },
    [trackId, applyVisualFrame],
  );

  useEffect(() => {
    isPlayingRef.current = isPlaying;
    speedRef.current = speed;
    syncClockToPosition(getPlaybackPositionSec());
  }, [trackId, isPlaying, speed, syncClockToPosition]);

  useEffect(() => {
    return subscribePlaybackPosition((nextPosSec) => {
      syncClockToPosition(nextPosSec);
    });
  }, [syncClockToPosition]);

  // Immediately re-evaluate DOM frame when sync offsets change (works paused or playing)
  useEffect(() => {
    totalOffsetRef.current = globalOffsetSec;
    applyVisualFrame(readSmoothPos(performance.now()), true);
    ensureLoopRunningRef.current();
  }, [globalOffsetSec, applyVisualFrame, readSmoothPos]);

  // Reset scroll & cached attributes whenever lyrics data swaps
  useEffect(() => {
    lastFocusMapRef.current.clear();
    lastDelayMapRef.current.clear();
    animatedLinesRef.current.clear();
    lastAppliedPosRef.current = -999;
    scrollSpringRef.current = {
      y: 0,
      v: 0,
      targetY: 0,
      active: false,
      lastTimeMs: performance.now(),
      lastFocusIdx: -999,
    };
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
    applyVisualFrame(readSmoothPos(performance.now()), true);
    ensureLoopRunningRef.current();
  }, [lyrics, applyVisualFrame, readSmoothPos]);

  const clearScrollPause = useCallback(() => {
    if (userScrollTimerRef.current !== null) {
      window.clearTimeout(userScrollTimerRef.current);
      userScrollTimerRef.current = null;
    }
    userPausedScrollRef.current = false;
    setUserPausedScroll(false);
    const spring = scrollSpringRef.current;
    if (spring.lastFocusIdx !== -999 && scrollContainerRef.current) {
      const target = computeScrollTargetForLine(spring.lastFocusIdx);
      if (target !== null) {
        spring.y = scrollContainerRef.current.scrollTop;
        spring.v = 0;
        spring.targetY = target;
        spring.active = true;
        spring.lastTimeMs = performance.now();
        ensureLoopRunningRef.current();
      }
    }
  }, [computeScrollTargetForLine]);

  const pauseAutoScrollTemporarily = useCallback(() => {
    userPausedScrollRef.current = true;
    setUserPausedScroll(true);
    scrollSpringRef.current.active = false;
    scrollSpringRef.current.v = 0;
    if (userScrollTimerRef.current !== null) {
      window.clearTimeout(userScrollTimerRef.current);
    }
    userScrollTimerRef.current = window.setTimeout(() => {
      userScrollTimerRef.current = null;
      userPausedScrollRef.current = false;
      setUserPausedScroll(false);
      const spring = scrollSpringRef.current;
      if (spring.lastFocusIdx !== -999 && scrollContainerRef.current) {
        const target = computeScrollTargetForLine(spring.lastFocusIdx);
        if (target !== null) {
          spring.y = scrollContainerRef.current.scrollTop;
          spring.v = 0;
          spring.targetY = target;
          spring.active = true;
          spring.lastTimeMs = performance.now();
          ensureLoopRunningRef.current();
        }
      }
    }, 4200);
  }, [computeScrollTargetForLine]);

  useEffect(() => {
    return () => {
      if (userScrollTimerRef.current !== null) {
        window.clearTimeout(userScrollTimerRef.current);
      }
    };
  }, []);

  // Idle-friendly 60-120fps direct DOM rAF loop (stops when paused & scroll settled)
  const hasSyncedLines = Boolean(lyrics?.isSynced && preparedLines.length > 0);
  useEffect(() => {
    if (!hasSyncedLines) {
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = 0;
      }
      ensureLoopRunningRef.current = () => {};
      return;
    }
    let active = true;

    const tick = (nowMs: number) => {
      rafIdRef.current = 0;
      if (!active) return;

      if (isPlayingRef.current) {
        applyVisualFrame(readSmoothPos(nowMs), false);
      }

      const spring = scrollSpringRef.current;
      const container = scrollContainerRef.current;
      if (spring.active && !userPausedScrollRef.current && container) {
        const dt = Math.min(0.04, Math.max(0.001, (nowMs - spring.lastTimeMs) / 1000));
        spring.lastTimeMs = nowMs;
        // Critically-damped spring: k = 70, c = 17
        const force = -70 * (spring.y - spring.targetY) - 17 * spring.v;
        spring.v += force * dt;
        spring.y += spring.v * dt;
        container.scrollTop = Math.max(0, spring.y);
        if (Math.abs(spring.y - spring.targetY) < 0.35 && Math.abs(spring.v) < 1.0) {
          container.scrollTop = Math.max(0, spring.targetY);
          spring.y = Math.max(0, spring.targetY);
          spring.v = 0;
          spring.active = false;
        }
      } else {
        spring.lastTimeMs = nowMs;
      }

      if (isPlayingRef.current || spring.active) {
        rafIdRef.current = requestAnimationFrame(tick);
      }
    };

    const ensureLoopRunning = () => {
      if (!active || rafIdRef.current !== 0) return;
      if (isPlayingRef.current || scrollSpringRef.current.active) {
        scrollSpringRef.current.lastTimeMs = performance.now();
        rafIdRef.current = requestAnimationFrame(tick);
      }
    };

    ensureLoopRunningRef.current = ensureLoopRunning;
    applyVisualFrame(readSmoothPos(performance.now()), true);
    ensureLoopRunning();

    return () => {
      active = false;
      ensureLoopRunningRef.current = () => {};
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = 0;
      }
    };
  }, [hasSyncedLines, applyVisualFrame, readSmoothPos]);

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      {/* Persisted Global Offset Calibration + Manual Scroll Resume */}
      {lyrics?.isSynced && (
        <div className="absolute bottom-4 right-4 z-20 flex items-center gap-2">
          {userPausedScroll && (
            <button
              type="button"
              onClick={() => clearScrollPause()}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-semibold bg-[var(--accent)] text-[var(--accent-on)] shadow-xl hover:opacity-95 transition active:scale-95"
            >
              <Disc3 size={13} className="animate-spin" />
              Sync View
            </button>
          )}

          <div className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-black/55 border border-white/14 backdrop-blur-xl text-[11px] tabular-nums shadow-lg">
            <button
              type="button"
              onClick={() =>
                onAdjustGlobalOffset(
                  Math.max(-2, Math.round((globalOffsetSec - 0.05) * 100) / 100),
                )
              }
              className="px-1.5 py-0.5 rounded-full text-white/75 hover:text-white hover:bg-white/12 transition"
              title="Delay lyrics -0.05s (saved across tracks)"
            >
              -0.05s
            </button>
            <button
              type="button"
              onClick={() => onAdjustGlobalOffset(0)}
              className="px-1.5 font-medium text-white/90 hover:text-white flex items-center gap-1"
              title="Global lyrics sync offset (click to reset to 0.00s)"
            >
              {Math.abs(globalOffsetSec) < 0.005
                ? "Sync 0.00s"
                : `Sync ${globalOffsetSec > 0 ? "+" : ""}${globalOffsetSec.toFixed(2)}s`}
              {Math.abs(globalOffsetSec) >= 0.005 && (
                <RotateCcw size={10} className="opacity-70" />
              )}
            </button>
            <button
              type="button"
              onClick={() =>
                onAdjustGlobalOffset(
                  Math.min(2, Math.round((globalOffsetSec + 0.05) * 100) / 100),
                )
              }
              className="px-1.5 py-0.5 rounded-full text-white/75 hover:text-white hover:bg-white/12 transition"
              title="Advance lyrics +0.05s (saved across tracks)"
            >
              +0.05s
            </button>
          </div>
        </div>
      )}

      <div
        ref={scrollContainerRef}
        onWheel={pauseAutoScrollTemporarily}
        onTouchStart={pauseAutoScrollTemporarily}
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) {
            pauseAutoScrollTemporarily();
          }
        }}
        className="lyrics-fade-mask flex-1 min-h-0 overflow-y-auto px-5 sm:px-10 py-12"
      >
        {loadingLyrics ? (
          <div className="h-full flex flex-col items-center justify-center gap-3 text-white/55">
            <div className="w-7 h-7 rounded-full border-2 border-white/20 border-t-white animate-spin" />
            <span className="text-xs font-medium">Loading lyrics...</span>
          </div>
        ) : !lyrics || preparedLines.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center gap-3 text-white/60 text-center px-4">
            <div className="w-12 h-12 rounded-2xl bg-white/10 border border-white/12 flex items-center justify-center mb-1">
              <Music2 size={22} className="text-white/70" />
            </div>
            <p className="text-lg font-bold text-white/88">No Lyrics Found</p>
            <p className="text-xs text-white/55 max-w-sm leading-relaxed">
              Place a matching <span className="font-mono text-white/75">.lrc</span> or{" "}
              <span className="font-mono text-white/75">.ttml</span> file beside this track or
              craft time-synced lyrics right here.
            </p>
            <div className="mt-2 flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                disabled={fetchingLyrics}
                onClick={onFetchLyrics}
                className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-full text-xs font-semibold bg-[var(--accent)] text-[var(--accent-on)] hover:opacity-92 disabled:opacity-55 shadow-[0_8px_24px_rgba(var(--accent-rgb),0.45)] transition active:scale-95"
              >
                <CloudDownload size={14} className={fetchingLyrics ? "animate-pulse" : ""} />
                {fetchingLyrics ? "Searching LRCLIB..." : "Fetch Synced Lyrics"}
              </button>
              <button
                type="button"
                onClick={onStartEditing}
                className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-full text-xs font-semibold bg-white/12 border border-white/16 text-white hover:bg-white/20 transition active:scale-95"
              >
                <Pencil size={13} />
                Create .lrc Manually
              </button>
            </div>
          </div>
        ) : (
          <div className="max-w-2xl mx-auto space-y-6 py-24">
            {showIntroEligible && (
              <div ref={introWrapRef} data-visible="false" className="np-interlude-wrap">
                <span
                  className="inline-flex items-center gap-2.5 py-1"
                  aria-label="Instrumental intro"
                >
                  {[0, 1, 2].map((di) => (
                    <span
                      key={di}
                      ref={(el) => {
                        introDotRefs.current[di] = el;
                      }}
                      className={`w-3 h-3 rounded-full bg-white transition-transform duration-300 ${
                        isPlaying ? "np-interlude-dot" : ""
                      }`}
                      style={{
                        opacity: 0.28,
                        transform: "scale(0.86)",
                        animationDelay: `${di * 0.26}s`,
                      }}
                    />
                  ))}
                </span>
              </div>
            )}

            {preparedLines.map((item) => {
              const { idx, line, wordGroups, isEmptyInterlude, hasPostInterludeGap } = item;
              const clickable = line.timeSec !== null;
              const isDuetRight = line.agent === "v2";
              const isBgLine = Boolean(line.isBackground);
              const alignCls = isDuetRight
                ? "text-right origin-right"
                : "text-left origin-left";
              const bgIndentCls = isBgLine ? (isDuetRight ? "pr-3" : "pl-3") : "";

              return (
                <div
                  key={`${idx}-${line.timeSec ?? "p"}`}
                  className={`space-y-4 ${isDuetRight ? "flex flex-col items-end" : ""}`}
                >
                  <div
                    ref={(el) => {
                      if (el) lineElRefs.current.set(idx, el);
                      else lineElRefs.current.delete(idx);
                    }}
                    data-focus={lyrics.isSynced ? "far" : "plain"}
                    data-clickable={clickable ? "true" : "false"}
                    data-bg={isBgLine ? "true" : "false"}
                    role={clickable && !wordGroups ? "button" : undefined}
                    tabIndex={clickable && !wordGroups ? 0 : undefined}
                    onClick={() => {
                      if (line.timeSec !== null) {
                        clearScrollPause();
                        onSeek(Math.max(0, line.timeSec - totalOffsetRef.current));
                      }
                    }}
                    onKeyDown={(e) => {
                      if (!wordGroups && clickable && (e.key === "Enter" || e.key === " ")) {
                        e.preventDefault();
                        if (line.timeSec !== null) {
                          clearScrollPause();
                          onSeek(Math.max(0, line.timeSec - totalOffsetRef.current));
                        }
                      }
                    }}
                    className={`lyric-line-stage block w-full font-bold leading-[1.24] tracking-[-0.024em] ${
                      lyrics.isSynced
                        ? "text-[24px] md:text-[29px]"
                        : "text-xl md:text-2xl"
                    } ${alignCls} ${bgIndentCls} ${
                      clickable ? "cursor-pointer" : "cursor-default"
                    }`}
                  >
                    {isEmptyInterlude ? (
                      <>
                        <span
                          ref={(el) => {
                            if (el) interludeRowDotsWrapRefs.current.set(idx, el);
                            else interludeRowDotsWrapRefs.current.delete(idx);
                          }}
                          className="inline-flex items-center gap-2.5 py-1"
                          style={{ display: "none" }}
                          aria-label="Instrumental interlude"
                        >
                          {[0, 1, 2].map((di) => (
                            <span
                              key={di}
                              ref={(el) => {
                                const arr = interludeRowDotRefs.current.get(idx) ?? [
                                  null,
                                  null,
                                  null,
                                ];
                                arr[di] = el;
                                interludeRowDotRefs.current.set(idx, arr);
                              }}
                              className={`w-3 h-3 rounded-full bg-white transition-transform duration-300 ${
                                isPlaying ? "np-interlude-dot" : ""
                              }`}
                              style={{
                                opacity: 0.28,
                                transform: "scale(0.86)",
                                animationDelay: `${di * 0.26}s`,
                              }}
                            />
                          ))}
                        </span>
                        <span
                          ref={(el) => {
                            if (el) interludeRowFallbackRefs.current.set(idx, el);
                            else interludeRowFallbackRefs.current.delete(idx);
                          }}
                          className="inline-flex items-center gap-1.5 text-lg opacity-45"
                        >
                          • • •
                        </span>
                      </>
                    ) : wordGroups ? (
                      wordGroups.map((group, gi) => {
                        const inner = group.tokens.map((word, wi) => {
                          const innerLeading = wi > 0 ? word.leadingSpace : "";
                          const innerTrailing =
                            wi < group.tokens.length - 1 ? word.trailingSpace : "";
                          return (
                            <span key={word.key}>
                              {innerLeading}
                              <span
                                ref={(el) => {
                                  const mapKey = `${idx}:${word.key}`;
                                  if (el) wordSpanRefs.current.set(mapKey, el);
                                  else wordSpanRefs.current.delete(mapKey);
                                }}
                                role="button"
                                tabIndex={0}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  clearScrollPause();
                                  onSeek(
                                    Math.max(0, word.seekSec - totalOffsetRef.current),
                                  );
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    clearScrollPause();
                                    onSeek(
                                      Math.max(0, word.seekSec - totalOffsetRef.current),
                                    );
                                  }
                                }}
                                className={`lyric-word ${word.isBackground ? "lyric-word-bg" : ""}`}
                              >
                                {word.coreText}
                              </span>
                              {innerTrailing}
                            </span>
                          );
                        });

                        return (
                          <span key={gi}>
                            {group.leadingSpace}
                            <span
                              ref={(el) => {
                                const groupKey = `${idx}:g:${gi}`;
                                if (el) groupSpanRefs.current.set(groupKey, el);
                                else groupSpanRefs.current.delete(groupKey);
                              }}
                              className={`lyric-word-group ${group.tokens.length > 1 ? "whitespace-nowrap" : ""}`}
                            >
                              {inner}
                            </span>
                            {group.trailingSpace}
                          </span>
                        );
                      })
                    ) : (
                      line.text
                    )}
                  </div>

                  {hasPostInterludeGap && (
                    <div
                      ref={(el) => {
                        if (el) postWrapRefs.current.set(idx, el);
                        else postWrapRefs.current.delete(idx);
                      }}
                      data-visible="false"
                      className={`np-interlude-wrap ${isDuetRight ? "flex justify-end" : ""}`}
                    >
                      <span
                        className="inline-flex items-center gap-2.5 py-1"
                        aria-label="Instrumental interlude"
                      >
                        {[0, 1, 2].map((di) => (
                          <span
                            key={di}
                            ref={(el) => {
                              const arr = postDotRefs.current.get(idx) ?? [null, null, null];
                              arr[di] = el;
                              postDotRefs.current.set(idx, arr);
                            }}
                            className={`w-2 h-2 rounded-full bg-white transition-transform duration-300 ${
                              isPlaying ? "np-interlude-dot" : ""
                            }`}
                            style={{
                              opacity: 0.28,
                              transform: "scale(0.86)",
                              animationDelay: `${di * 0.26}s`,
                            }}
                          />
                        ))}
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
});

interface LrclibCandidate {
  id?: number;
  trackName?: string;
  artistName?: string;
  albumName?: string;
  duration?: number;
  syncedLyrics?: string | null;
  plainLyrics?: string | null;
}

interface FetchedLrclibState {
  content: string;
  isSynced: boolean;
  subtitle: string;
}

function parseRgbTriplet(rgb: string, fallback: [number, number, number]): [number, number, number] {
  const parts = rgb.split(",").map((s) => Number.parseFloat(s.trim()));
  if (parts.length >= 3 && parts.slice(0, 3).every((n) => Number.isFinite(n))) {
    return [parts[0], parts[1], parts[2]];
  }
  return fallback;
}

const LivingArtworkCanvas = memo(function LivingArtworkCanvas({
  coverPath,
  accentRgb,
  accentRgb2,
  accentRgb3,
  isPlaying,
  open,
}: {
  coverPath?: string | null;
  accentRgb: string;
  accentRgb2: string;
  accentRgb3: string;
  isPlaying: boolean;
  open: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const startLoopRef = useRef<() => void>(() => {});
  const animStateRef = useRef({
    from: [
      parseRgbTriplet(accentRgb, [250, 45, 72]),
      parseRgbTriplet(accentRgb2, [185, 55, 242]),
      parseRgbTriplet(accentRgb3, [99, 102, 241]),
    ],
    cur: [
      parseRgbTriplet(accentRgb, [250, 45, 72]),
      parseRgbTriplet(accentRgb2, [185, 55, 242]),
      parseRgbTriplet(accentRgb3, [99, 102, 241]),
    ],
    target: [
      parseRgbTriplet(accentRgb, [250, 45, 72]),
      parseRgbTriplet(accentRgb2, [185, 55, 242]),
      parseRgbTriplet(accentRgb3, [99, 102, 241]),
    ],
    fadeStartMs: 0,
    phase: 0,
    lastFrameMs: 0,
  });

  const artStateRef = useRef<{
    currentImg: CanvasImageSource | null;
    prevImg: CanvasImageSource | null;
    currentIsBitmap: boolean;
    prevIsBitmap: boolean;
    artFadeStartMs: number;
    loadedUrl: string | null;
  }>({
    currentImg: null,
    prevImg: null,
    currentIsBitmap: false,
    prevIsBitmap: false,
    artFadeStartMs: 0,
    loadedUrl: null,
  });

  useEffect(() => {
    const st = animStateRef.current;
    st.from = [
      [...st.cur[0]],
      [...st.cur[1]],
      [...st.cur[2]],
    ];
    st.target = [
      parseRgbTriplet(accentRgb, [250, 45, 72]),
      parseRgbTriplet(accentRgb2, [185, 55, 242]),
      parseRgbTriplet(accentRgb3, [99, 102, 241]),
    ];
    st.fadeStartMs = performance.now();
    startLoopRef.current();
  }, [accentRgb, accentRgb2, accentRgb3]);

  useEffect(() => {
    const resolved = coverSrc(coverPath);
    const art = artStateRef.current;
    if (resolved === art.loadedUrl) return;
    let cancelled = false;

    const promoteSource = (src: CanvasImageSource | null, isBitmap: boolean) => {
      if (cancelled) {
        if (isBitmap && src && "close" in src) {
          (src as ImageBitmap).close();
        }
        return;
      }
      if (art.prevIsBitmap && art.prevImg && "close" in art.prevImg) {
        (art.prevImg as ImageBitmap).close();
      }
      art.prevImg = art.currentImg;
      art.prevIsBitmap = art.currentIsBitmap;
      art.currentImg = src;
      art.currentIsBitmap = isBitmap;
      art.artFadeStartMs = performance.now();
      art.loadedUrl = resolved;
      startLoopRef.current();
    };

    if (!resolved) {
      promoteSource(null, false);
      return;
    }

    const loadArtwork = async () => {
      try {
        const res = await fetch(resolved);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        if (typeof createImageBitmap === "function") {
          const bmp = await createImageBitmap(blob, {
            resizeWidth: 160,
            resizeHeight: 160,
            resizeQuality: "medium",
          });
          promoteSource(bmp, true);
          return;
        }
      } catch {
        // Fallback to HTMLImageElement below
      }
      if (cancelled) return;
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => promoteSource(img, false);
      img.onerror = () => promoteSource(null, false);
      img.src = resolved;
    };

    void loadArtwork();
    return () => {
      cancelled = true;
    };
  }, [coverPath]);

  useEffect(() => {
    return () => {
      const art = artStateRef.current;
      if (art.currentIsBitmap && art.currentImg && "close" in art.currentImg) {
        (art.currentImg as ImageBitmap).close();
      }
      if (art.prevIsBitmap && art.prevImg && "close" in art.prevImg) {
        (art.prevImg as ImageBitmap).close();
      }
      art.currentImg = null;
      art.prevImg = null;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      startLoopRef.current = () => {};
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let rafId = 0;
    let alive = true;
    let lastDrawMs = 0;

    const drawRotatingCover = (
      img: CanvasImageSource,
      alpha: number,
      angleA: number,
      angleB: number,
      scaleA: number,
      scaleB: number,
      w: number,
      h: number,
    ) => {
      if (alpha <= 0.005) return;
      const cx = w * 0.5;
      const cy = h * 0.5;
      const dim = Math.max(w, h);

      ctx.save();
      ctx.filter = "blur(26px) saturate(1.65)";

      ctx.save();
      ctx.globalAlpha = alpha * 0.86;
      ctx.translate(cx, cy);
      ctx.rotate(angleA);
      ctx.scale(scaleA, scaleA);
      ctx.drawImage(img, -dim * 0.5, -dim * 0.5, dim, dim);
      ctx.restore();

      ctx.save();
      ctx.globalAlpha = alpha * 0.56;
      ctx.globalCompositeOperation = "screen";
      ctx.translate(cx, cy);
      ctx.rotate(angleB);
      ctx.scale(scaleB, scaleB);
      ctx.drawImage(img, -dim * 0.5, -dim * 0.5, dim, dim);
      ctx.restore();

      ctx.restore();
    };

    const drawBlobMesh = (alpha: number, w: number, h: number, c1: number[], c2: number[], c3: number[], p: number) => {
      if (alpha <= 0.005) return;
      ctx.save();
      ctx.filter = "none";
      ctx.globalAlpha = alpha;

      const baseGrad = ctx.createLinearGradient(0, 0, w, h);
      baseGrad.addColorStop(
        0,
        `rgb(${Math.round(c1[0] * 0.16)}, ${Math.round(c1[1] * 0.16)}, ${Math.round(c1[2] * 0.16)})`,
      );
      baseGrad.addColorStop(
        0.55,
        `rgb(${Math.round(c2[0] * 0.12)}, ${Math.round(c2[1] * 0.12)}, ${Math.round(c2[2] * 0.12)})`,
      );
      baseGrad.addColorStop(
        1,
        `rgb(${Math.round(c3[0] * 0.14)}, ${Math.round(c3[1] * 0.14)}, ${Math.round(c3[2] * 0.14)})`,
      );
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = baseGrad;
      ctx.fillRect(0, 0, w, h);

      ctx.globalCompositeOperation = "screen";
      const blobs = [
        {
          x: w * (0.28 + Math.sin(p) * 0.16),
          y: h * (0.32 + Math.cos(p * 0.82) * 0.18),
          r: w * 0.56,
          c: c1,
          a: 0.44,
        },
        {
          x: w * (0.74 + Math.cos(p * 0.71) * 0.17),
          y: h * (0.68 + Math.sin(p * 0.94) * 0.16),
          r: w * 0.58,
          c: c2,
          a: 0.38,
        },
        {
          x: w * (0.65 + Math.sin(p * 1.13 + 1.5) * 0.2),
          y: h * (0.25 + Math.cos(p * 0.67 + 2.1) * 0.15),
          r: w * 0.48,
          c: c3,
          a: 0.34,
        },
        {
          x: w * (0.25 + Math.cos(p * 0.6 + 3.0) * 0.15),
          y: h * (0.78 + Math.sin(p * 0.85 + 1.0) * 0.14),
          r: w * 0.45,
          c: c2,
          a: 0.24,
        },
      ];

      for (const b of blobs) {
        const rg = ctx.createRadialGradient(b.x, b.y, 0, b.x, b.y, b.r);
        const rgbStr = `${Math.round(b.c[0])}, ${Math.round(b.c[1])}, ${Math.round(b.c[2])}`;
        rg.addColorStop(0, `rgba(${rgbStr}, ${b.a})`);
        rg.addColorStop(0.55, `rgba(${rgbStr}, ${(b.a * 0.38).toFixed(3)})`);
        rg.addColorStop(1, `rgba(${rgbStr}, 0)`);
        ctx.fillStyle = rg;
        ctx.fillRect(0, 0, w, h);
      }
      ctx.restore();
    };

    const draw = (nowMs: number, force = false) => {
      rafId = 0;
      if (!alive) return;
      const st = animStateRef.current;
      const art = artStateRef.current;
      const elapsedFade = nowMs - st.fadeStartMs;
      const colorFading = st.fadeStartMs > 0 && elapsedFade < 1450;
      const elapsedArtFade = nowMs - art.artFadeStartMs;
      const artFading = art.artFadeStartMs > 0 && elapsedArtFade < 1450;

      // Throttle to ~28fps when playing/fading; pause completely once settled while paused
      if (!force && !isPlaying && !colorFading && !artFading) {
        return;
      }
      if (!force && nowMs - lastDrawMs < 34) {
        rafId = requestAnimationFrame((t) => draw(t));
        return;
      }
      lastDrawMs = nowMs;

      if (colorFading) {
        const rawT = Math.min(1, Math.max(0, elapsedFade / 1400));
        const ease = 1 - (1 - rawT) ** 3;
        for (let i = 0; i < 3; i++) {
          for (let c = 0; c < 3; c++) {
            st.cur[i][c] = st.from[i][c] + (st.target[i][c] - st.from[i][c]) * ease;
          }
        }
      } else {
        for (let i = 0; i < 3; i++) {
          for (let c = 0; c < 3; c++) {
            st.cur[i][c] = st.target[i][c];
          }
        }
      }

      const dt = st.lastFrameMs > 0 ? Math.min(0.08, (nowMs - st.lastFrameMs) / 1000) : 0.033;
      st.lastFrameMs = nowMs;
      if (isPlaying) {
        st.phase += dt * 0.28;
      }

      const w = canvas.width;
      const h = canvas.height;
      const [c1, c2, c3] = st.cur;
      const p = st.phase;

      ctx.save();
      ctx.filter = "none";
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = "#08080c";
      ctx.fillRect(0, 0, w, h);
      ctx.restore();

      const artFade = art.artFadeStartMs > 0 ? Math.min(1, Math.max(0, elapsedArtFade / 1400)) : 1;
      const angleA = p * 0.34;
      const angleB = -p * 0.25 + 1.1;
      const scaleA = 1.44 + Math.sin(p * 0.5) * 0.08;
      const scaleB = 1.62 + Math.cos(p * 0.4) * 0.1;

      if (art.prevImg && artFade < 1) {
        drawRotatingCover(art.prevImg, 1 - artFade, angleA, angleB, scaleA, scaleB, w, h);
      } else if (!art.prevImg && !art.currentImg) {
        drawBlobMesh(1, w, h, c1, c2, c3, p);
      } else if (!art.prevImg && art.currentImg && artFade < 1) {
        drawBlobMesh(1 - artFade, w, h, c1, c2, c3, p);
      }

      if (art.currentImg) {
        drawRotatingCover(art.currentImg, artFade, angleA, angleB, scaleA, scaleB, w, h);
      } else if (art.prevImg && artFade < 1) {
        drawBlobMesh(artFade, w, h, c1, c2, c3, p);
      }

      // Soft vignette for crisp legibility across album covers
      ctx.save();
      ctx.filter = "none";
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
      const vig = ctx.createRadialGradient(w * 0.5, h * 0.45, w * 0.14, w * 0.5, h * 0.5, w * 0.78);
      vig.addColorStop(0, "rgba(6, 7, 12, 0.24)");
      vig.addColorStop(1, "rgba(5, 5, 8, 0.64)");
      ctx.fillStyle = vig;
      ctx.fillRect(0, 0, w, h);
      ctx.restore();

      if (artFade >= 1 && art.prevImg) {
        if (art.prevIsBitmap && "close" in art.prevImg) {
          (art.prevImg as ImageBitmap).close();
        }
        art.prevImg = null;
        art.prevIsBitmap = false;
      }

      if (isPlaying || colorFading || artFading) {
        rafId = requestAnimationFrame((t) => draw(t));
      }
    };

    const ensureStart = () => {
      if (!alive || rafId !== 0) return;
      animStateRef.current.lastFrameMs = performance.now();
      rafId = requestAnimationFrame((t) => draw(t, true));
    };

    startLoopRef.current = ensureStart;
    animStateRef.current.lastFrameMs = performance.now();
    draw(performance.now(), true);

    return () => {
      alive = false;
      startLoopRef.current = () => {};
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };
  }, [open, isPlaying]);

  return (
    <canvas
      ref={canvasRef}
      width={180}
      height={180}
      aria-hidden="true"
      className="absolute inset-0 w-full h-full object-cover pointer-events-none select-none saturate-[1.16] contrast-[1.04]"
    />
  );
});

async function fetchLrclibForTrack(track: Track): Promise<FetchedLrclibState | null> {
  const cleanTitle = track.title.trim();
  const cleanArtist = track.artist.trim();
  if (!cleanTitle) return null;

  const pickBest = (item: LrclibCandidate): FetchedLrclibState | null => {
    const synced = item.syncedLyrics?.trim();
    const plain = item.plainLyrics?.trim();
    if (!synced && !plain) return null;
    const labelParts = [item.trackName, item.artistName].filter(Boolean);
    return {
      content: synced || plain || "",
      isSynced: Boolean(synced),
      subtitle: labelParts.length > 0 ? labelParts.join(" — ") : cleanTitle,
    };
  };

  try {
    const getParams = new URLSearchParams({
      track_name: cleanTitle,
      artist_name: cleanArtist,
    });
    if (track.album.trim()) {
      getParams.set("album_name", track.album.trim());
    }
    if (track.durationSec > 0) {
      getParams.set("duration", String(Math.round(track.durationSec)));
    }
    const resp = await fetch(`https://lrclib.net/api/get?${getParams.toString()}`);
    if (resp.ok) {
      const data = (await resp.json()) as LrclibCandidate;
      const direct = pickBest(data);
      if (direct) return direct;
    }
  } catch {
    // Fall through to search endpoint cleanly
  }

  try {
    const searchParams = new URLSearchParams({
      track_name: cleanTitle,
    });
    if (cleanArtist && cleanArtist.toLowerCase() !== "unknown artist") {
      searchParams.set("artist_name", cleanArtist);
    }
    const resp = await fetch(`https://lrclib.net/api/search?${searchParams.toString()}`);
    if (resp.ok) {
      const items = (await resp.json()) as LrclibCandidate[];
      if (Array.isArray(items) && items.length > 0) {
        const syncedMatch = items.find((c) => Boolean(c.syncedLyrics?.trim()));
        if (syncedMatch) {
          const picked = pickBest(syncedMatch);
          if (picked) return picked;
        }
        for (const item of items) {
          const picked = pickBest(item);
          if (picked) return picked;
        }
      }
    }
  } catch {
    return null;
  }

  return null;
}

function NowPlayingSeekBar({ duration }: { duration: number }) {
  const positionSec = usePlaybackPosition();
  const seekBarRef = useRef<HTMLDivElement>(null);
  const [draggingPos, setDraggingPos] = useState<number | null>(null);

  const calcSec = (clientX: number) => {
    const el = seekBarRef.current;
    if (!el || duration <= 0) return 0;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) * duration;
  };

  const displayPos = draggingPos ?? positionSec;
  const pct = duration > 0 ? Math.min(100, Math.max(0, (displayPos / duration) * 100)) : 0;

  return (
    <div className="space-y-1.5">
      <div
        ref={seekBarRef}
        role="slider"
        tabIndex={0}
        aria-label="Seek position"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(displayPos)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") {
            e.preventDefault();
            void playerActions.seek(Math.max(0, displayPos - 5));
          } else if (e.key === "ArrowRight") {
            e.preventDefault();
            void playerActions.seek(Math.min(duration, displayPos + 5));
          }
        }}
        onPointerDown={(e) => {
          if (duration <= 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          setDraggingPos(calcSec(e.clientX));
        }}
        onPointerMove={(e) => {
          if (draggingPos !== null) setDraggingPos(calcSec(e.clientX));
        }}
        onPointerUp={(e) => {
          if (draggingPos !== null) {
            const sec = calcSec(e.clientX);
            setDraggingPos(null);
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
            void playerActions.seek(sec);
          }
        }}
        onPointerCancel={(e) => {
          setDraggingPos(null);
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
        }}
        className="group h-5 flex items-center cursor-pointer touch-none focus:outline-none"
      >
        <div className="relative w-full h-1.5 group-hover:h-2 transition-all rounded-full bg-white/20 overflow-visible">
          <div
            className="h-full rounded-full bg-white/95 relative transition-[width] duration-75"
            style={{
              width: `${pct}%`,
              boxShadow: "0 0 12px rgba(255,255,255,0.45)",
            }}
          >
            <span className="absolute right-0 top-1/2 -translate-y-1/2 translate-x-1/2 w-3 h-3 rounded-full bg-white shadow-md scale-0 group-hover:scale-100 transition-transform" />
          </div>
        </div>
      </div>
      <div className="flex justify-between text-[11px] font-medium tabular-nums text-white/60">
        <span>{formatTime(displayPos)}</span>
        <span>-{formatTime(Math.max(0, duration - displayPos))}</span>
      </div>
    </div>
  );
}

function StampTimeLabel({ mode }: { mode: "line" | "word" }) {
  const pos = usePlaybackPosition();
  return <>{mode === "line" ? formatLrcStamp(pos) : formatLrcWordStamp(pos)}</>;
}

function EditorLivePreview({
  draftPreview,
  globalLyricsOffset,
}: {
  draftPreview: ReturnType<typeof parseLrcDraft> | null;
  globalLyricsOffset: number;
}) {
  const positionSec = usePlaybackPosition();
  const previewClockPos = Math.max(0, positionSec + globalLyricsOffset);

  const draftActiveTimestamp = useMemo(() => {
    if (!draftPreview || !draftPreview.isSynced) return null;
    let activeTs: number | null = null;
    for (const line of draftPreview.lines) {
      if (line.timeSec !== null && line.timeSec <= previewClockPos) {
        activeTs = line.timeSec;
      }
    }
    return activeTs;
  }, [draftPreview, previewClockPos]);

  return (
    <div className="flex flex-col min-h-0 gap-1.5">
      <div className="flex items-center justify-between px-1 text-[11px] text-white/50">
        <span className="font-semibold uppercase tracking-wider">Interactive Live Preview</span>
        <span>
          {draftPreview?.isSynced
            ? `${draftPreview.lines.length} timed lines`
            : "Plain lyrics"}
        </span>
      </div>
      <div className="flex-1 rounded-2xl bg-black/30 border border-white/10 p-3.5 overflow-y-auto space-y-1.5">
        {!draftPreview || draftPreview.lines.length === 0 ? (
          <div className="h-full flex items-center justify-center text-xs text-white/40">
            Start typing or pasting LRC lines to preview sync timing...
          </div>
        ) : (
          draftPreview.lines.map((line, i) => {
            const isLiveActive =
              draftActiveTimestamp !== null &&
              line.timeSec !== null &&
              Math.abs(line.timeSec - draftActiveTimestamp) < 0.005;
            const hasWords = Boolean(line.words && line.words.length > 0);

            return (
              <div
                key={`${i}-${line.timeSec ?? "p"}`}
                onClick={() => {
                  if (line.timeSec !== null) {
                    void playerActions.seek(line.timeSec);
                  }
                }}
                className={`w-full flex items-baseline gap-2.5 text-left px-2.5 py-1.5 rounded-xl transition ${
                  line.timeSec !== null
                    ? "cursor-pointer hover:bg-white/10"
                    : "cursor-default"
                } ${
                  isLiveActive
                    ? "bg-[rgba(var(--accent-rgb),0.22)] text-white font-semibold"
                    : "text-white/80"
                }`}
              >
                {line.timeSec !== null && (
                  <span
                    className={`text-[11px] font-mono tabular-nums px-1.5 py-0.5 rounded-md shrink-0 ${
                      isLiveActive
                        ? "bg-[var(--accent)] text-[var(--accent-on)]"
                        : "bg-white/10 text-white/55"
                    }`}
                  >
                    {formatTime(line.timeSec)}
                  </span>
                )}
                <span className="text-sm leading-snug">
                  {hasWords && line.words ? (
                    line.words.map((w, wi) => {
                      const nextWTime = line.words?.[wi + 1]?.timeSec ?? null;
                      const wStart = w.timeSec ?? line.timeSec ?? 0;
                      const wActive =
                        isLiveActive &&
                        previewClockPos >= wStart &&
                        (nextWTime === null || previewClockPos < nextWTime);
                      return (
                        <span
                          key={wi}
                          onClick={(e) => {
                            const targetTs = w.timeSec ?? line.timeSec;
                            if (targetTs !== null) {
                              e.stopPropagation();
                              void playerActions.seek(targetTs);
                            }
                          }}
                          className={
                            wActive
                              ? "text-white underline decoration-[var(--accent)] decoration-2 underline-offset-4"
                              : w.timeSec !== null
                                ? "hover:text-white"
                                : undefined
                          }
                          title={
                            w.timeSec !== null ? `Word @ ${formatTime(w.timeSec)}` : undefined
                          }
                        >
                          {w.text}
                        </span>
                      );
                    })
                  ) : (
                    line.text || <span className="opacity-50 italic">Interlude</span>
                  )}
                </span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

export function NowPlayingModal() {
  const open = usePlayerStore((s) => s.nowPlayingOpen);
  const nowPlayingTab = usePlayerStore((s) => s.nowPlayingTab);
  const trackMap = useTrackMap();
  const queues = usePlayerStore((s) => s.queues);
  const player = usePlayerStore((s) => s.player);
  const settings = usePlayerStore((s) => s.settings);
  const accentRgb = usePlayerStore((s) => s.accentRgb);
  const accentRgb2 = usePlayerStore((s) => s.accentRgb2);
  const accentRgb3 = usePlayerStore((s) => s.accentRgb3);

  const currentTrack = player.currentTrackId ? (trackMap.get(player.currentTrackId) ?? null) : null;
  const globalLyricsOffset = settings.lyricsOffsetSec ?? 0;

  const [lyrics, setLyrics] = useState<LyricsData | null>(null);
  const [loadingLyrics, setLoadingLyrics] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [unsavedWarning, setUnsavedWarning] = useState(false);
  const [showVinylDisc, setShowVinylDisc] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("musicolet_np_vinyl") === "1";
    } catch {
      return false;
    }
  });
  const [fetchingLrclib, setFetchingLrclib] = useState(false);
  const [fetchedLrclib, setFetchedLrclib] = useState<FetchedLrclibState | null>(null);

  const editorRef = useRef<HTMLTextAreaElement>(null);
  const volumeBarRef = useRef<HTMLDivElement>(null);
  const volumeDraggingRef = useRef(false);
  const unsavedTimerRef = useRef<number | null>(null);

  const duration = currentTrack ? Math.max(player.durationSec, currentTrack.durationSec) : 0;

  // Non-reactive clock anchor for precise .lrc time stamping without 15fps parent re-renders
  const initialPosSec = getPlaybackPositionSec();
  const editorClockRef = useRef({
    rawPos: initialPosSec,
    timeMs: performance.now(),
    playing: player.isPlaying,
    speed: player.speed,
  });

  useEffect(() => {
    const syncClock = (pos: number) => {
      editorClockRef.current = {
        rawPos: pos,
        timeMs: performance.now(),
        playing: player.isPlaying,
        speed: player.speed,
      };
    };
    syncClock(getPlaybackPositionSec());
    return subscribePlaybackPosition(syncClock);
  }, [player.currentTrackId, player.isPlaying, player.speed]);

  const getLiveEditorPosSec = useCallback(() => {
    const c = editorClockRef.current;
    const elapsed = c.playing
      ? Math.min(0.25, Math.max(0, (performance.now() - c.timeMs) / 1000))
      : 0;
    const predicted = c.rawPos + elapsed * c.speed;
    return duration > 0 ? Math.min(duration, Math.max(0, predicted)) : Math.max(0, predicted);
  }, [duration]);

  const normalizedSavedContent = useMemo(
    () => (lyrics?.rawContent ?? "").replace(/\r\n/g, "\n"),
    [lyrics?.rawContent],
  );
  const hasUnsavedChanges = editing && draft !== normalizedSavedContent;

  const handleAdjustGlobalOffset = useCallback((nextVal: number) => {
    const clamped = Math.max(-2, Math.min(2, Math.round(nextVal * 100) / 100));
    void playerActions.updateSettings({ lyricsOffsetSec: clamped });
  }, []);

  const handleStageSeek = useCallback((targetSec: number) => {
    void playerActions.seek(targetSec);
  }, []);

  // Load lyrics whenever modal opens or track changes
  useEffect(() => {
    if (!open || !currentTrack) {
      return;
    }
    let cancelled = false;
    setEditing(false);
    setLyrics(null);
    setDraft("");
    setLoadingLyrics(true);
    setUnsavedWarning(false);
    setFetchedLrclib(null);

    void api
      .getLyrics(currentTrack.id)
      .then((data) => {
        if (!cancelled) {
          setLyrics(data);
          setDraft(data.rawContent.replace(/\r\n/g, "\n"));
        }
      })
      .catch((err) => {
        if (!cancelled) {
          showToast(String(err), "error");
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingLyrics(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [open, currentTrack?.id]);

  useEffect(() => {
    return () => {
      if (unsavedTimerRef.current !== null) window.clearTimeout(unsavedTimerRef.current);
    };
  }, []);

  // Escape handling with modal stacking & editing safeguards
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;

      const snap = getStoreSnapshot();
      if (snap.tagEditorTrackId !== null || snap.sleepTimerOpen || snap.folderManagerOpen) {
        return;
      }

      e.preventDefault();
      if (editing) {
        if (!hasUnsavedChanges) {
          setEditing(false);
          setUnsavedWarning(false);
        } else {
          const active = document.activeElement as HTMLElement | null;
          if (active && (active.tagName === "TEXTAREA" || active.tagName === "INPUT")) {
            active.blur();
          }
          setUnsavedWarning(true);
          if (unsavedTimerRef.current !== null) window.clearTimeout(unsavedTimerRef.current);
          unsavedTimerRef.current = window.setTimeout(() => setUnsavedWarning(false), 3000);
        }
        return;
      }

      playerActions.setNowPlayingOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, editing, hasUnsavedChanges]);

  // Live preview parsed data for split .lrc editor
  const draftPreview = useMemo(() => {
    if (!editing) return null;
    return parseLrcDraft(draft);
  }, [editing, draft]);

  if (!open || !currentTrack) return null;

  const toggleVinylDisc = () => {
    setShowVinylDisc((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem("musicolet_np_vinyl", next ? "1" : "0");
      } catch {
        // Ignore storage errors
      }
      return next;
    });
  };

  const handleFetchLrclib = async () => {
    if (fetchingLrclib || !currentTrack) return;
    const targetId = currentTrack.id;
    setFetchingLrclib(true);
    setFetchedLrclib(null);
    try {
      const res = await fetchLrclibForTrack(currentTrack);
      if (getStoreSnapshot().player.currentTrackId !== targetId) return;
      if (res) {
        setFetchedLrclib(res);
        playerActions.setNowPlayingTab("lyrics");
        showToast(
          res.isSynced ? "Found synced lyrics on LRCLIB" : "Found plain lyrics on LRCLIB",
        );
      } else {
        showToast("No matching lyrics found on LRCLIB", "info");
      }
    } finally {
      setFetchingLrclib(false);
    }
  };

  const handleSaveFetchedLrclib = async () => {
    if (!fetchedLrclib || !currentTrack || saving) return;
    setSaving(true);
    try {
      const saved = await api.saveLyrics(currentTrack.id, fetchedLrclib.content);
      setLyrics(saved);
      setDraft(saved.rawContent.replace(/\r\n/g, "\n"));
      playerActions.markTrackHasLyrics(currentTrack.id, true);
      setFetchedLrclib(null);
      setEditing(false);
      showToast("Saved synced .lrc lyrics");
    } catch (err) {
      showToast(String(err), "error");
    } finally {
      setSaving(false);
    }
  };

  const calcVol = (clientX: number) => {
    const el = volumeBarRef.current;
    if (!el) return player.volume;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return player.volume;
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  };

  const handleStampCurrentTime = () => {
    const stamp = formatLrcStamp(getLiveEditorPosSec());
    const el = editorRef.current;
    if (!el) {
      setDraft((prev) => `${prev ? `${prev}\n` : ""}${stamp} `);
      return;
    }

    const normalized = draft.replace(/\r\n/g, "\n");
    const start = Math.min(el.selectionStart ?? normalized.length, normalized.length);
    const lineStart = start === 0 ? 0 : normalized.lastIndexOf("\n", start - 1) + 1;
    const nextNewline = normalized.indexOf("\n", lineStart);
    const lineEnd = nextNewline === -1 ? normalized.length : nextNewline;
    const currentLine = normalized.slice(lineStart, lineEnd);

    const strippedLine = currentLine.replace(/^(\[\d{1,3}:\d{2}(?:[.,:]\d{1,3})?\]\s*)+/, "");
    const updatedLine = `${stamp} ${strippedLine}`;
    const nextDraft = normalized.slice(0, lineStart) + updatedLine + normalized.slice(lineEnd);
    setDraft(nextDraft);

    window.setTimeout(() => {
      if (!editorRef.current) return;
      const newLineEnd = lineStart + updatedLine.length;
      const targetPos = nextNewline === -1 ? newLineEnd : newLineEnd + 1;
      editorRef.current.focus();
      editorRef.current.setSelectionRange(targetPos, targetPos);
    }, 10);
  };

  const handleStampWordTime = () => {
    const wordStamp = formatLrcWordStamp(getLiveEditorPosSec());
    const el = editorRef.current;
    if (!el) {
      setDraft((prev) => `${prev}${wordStamp}`);
      return;
    }

    const normalized = draft.replace(/\r\n/g, "\n");
    let start = Math.min(el.selectionStart ?? normalized.length, normalized.length);
    const lineStart = start === 0 ? 0 : normalized.lastIndexOf("\n", start - 1) + 1;
    const nextNewline = normalized.indexOf("\n", lineStart);
    const lineEnd = nextNewline === -1 ? normalized.length : nextNewline;
    const currentLine = normalized.slice(lineStart, lineEnd);

    // If cursor sits inside or before the line's [mm:ss.xx] prefix, jump past the prefix first
    const prefixMatch = currentLine.match(/^(\[\d{1,3}:\d{2}(?:[.,:]\d{1,3})?\]\s*)+/);
    const lyricTextOffset = prefixMatch ? lineStart + prefixMatch[0].length : lineStart;
    if (start < lyricTextOffset) {
      start = lyricTextOffset;
    }

    // Replace existing <mm:ss.xx> tag immediately at or right before cursor to avoid stacking
    const lineRel = start - lineStart;
    const beforeCursorInLine = currentLine.slice(0, lineRel);
    const afterCursorInLine = currentLine.slice(lineRel);
    const trailingWordTag = beforeCursorInLine.match(/<\d{1,3}:\d{2}(?:[.,:]\d{1,3})?>$/);
    const leadingWordTag = afterCursorInLine.match(/^<\d{1,3}:\d{2}(?:[.,:]\d{1,3})?>/);

    let replaceFrom = start;
    let replaceTo = start;
    if (trailingWordTag) {
      replaceFrom = start - trailingWordTag[0].length;
    } else if (leadingWordTag) {
      replaceTo = start + leadingWordTag[0].length;
    }

    const isMidWord =
      replaceFrom > lyricTextOffset &&
      replaceTo < lineEnd &&
      !/[\s>\]]/.test(normalized[replaceFrom - 1]) &&
      !/\s/.test(normalized[replaceTo]);

    const nextDraft =
      normalized.slice(0, replaceFrom) + wordStamp + normalized.slice(replaceTo);
    setDraft(nextDraft);

    const afterStampPos = replaceFrom + wordStamp.length;
    let nextCursorPos = afterStampPos;
    if (!isMidWord) {
      // Advance past the current word + trailing spaces to position right before the next word
      const nextLineEnd = nextDraft.indexOf("\n", afterStampPos);
      const scanLimit = nextLineEnd === -1 ? nextDraft.length : nextLineEnd;
      let idx = afterStampPos;
      while (idx < scanLimit && !/\s/.test(nextDraft[idx])) idx += 1;
      while (idx < scanLimit && nextDraft[idx] !== "\n" && /\s/.test(nextDraft[idx])) idx += 1;
      if (idx >= scanLimit && nextLineEnd !== -1) {
        // Advance to the start of lyrics on the following line
        const followingStart = nextLineEnd + 1;
        const followingEnd = nextDraft.indexOf("\n", followingStart);
        const followingLine = nextDraft.slice(
          followingStart,
          followingEnd === -1 ? nextDraft.length : followingEnd,
        );
        const m = followingLine.match(/^(\[\d{1,3}:\d{2}(?:[.,:]\d{1,3})?\]\s*)+/);
        nextCursorPos = followingStart + (m ? m[0].length : 0);
      } else {
        nextCursorPos = idx;
      }
    }

    window.setTimeout(() => {
      if (!editorRef.current) return;
      editorRef.current.focus();
      editorRef.current.setSelectionRange(nextCursorPos, nextCursorPos);
    }, 10);
  };

  const handleSaveLyrics = async () => {
    setSaving(true);
    try {
      const saved = await api.saveLyrics(currentTrack.id, draft);
      setLyrics(saved);
      setDraft(saved.rawContent.replace(/\r\n/g, "\n"));
      playerActions.markTrackHasLyrics(currentTrack.id, Boolean(draft.trim()));
      setEditing(false);
      setUnsavedWarning(false);
      showToast("Saved synced .lrc lyrics");
    } catch (err) {
      showToast(String(err), "error");
    } finally {
      setSaving(false);
    }
  };

  const handleDiscardEdits = () => {
    setDraft(normalizedSavedContent);
    setEditing(false);
    setUnsavedWarning(false);
  };

  const handleToggleEditor = () => {
    if (nowPlayingTab !== "lyrics") {
      playerActions.setNowPlayingTab("lyrics");
    }
    setEditing((v) => !v);
    setUnsavedWarning(false);
  };

  return (
    <div
      className="fixed inset-0 z-40 flex flex-col bg-[#07070c] overflow-hidden text-white np-modal-enter"
      role="dialog"
      aria-modal="true"
      aria-label="Now Playing"
    >
      {/* Fluid Living Artwork Canvas Backdrop (smooth 1.4s crossfade, low GPU cost) */}
      <LivingArtworkCanvas
        coverPath={currentTrack.coverPath}
        accentRgb={accentRgb}
        accentRgb2={accentRgb2}
        accentRgb3={accentRgb3}
        isPlaying={player.isPlaying}
        open={open}
      />
      <div className="absolute inset-0 bg-gradient-to-b from-black/32 via-black/44 to-black/80 pointer-events-none" />

      {/* Header */}
      <header className="relative z-10 flex flex-wrap items-center justify-between gap-3 px-7 py-4">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => {
              if (editing && hasUnsavedChanges) {
                setUnsavedWarning(true);
                if (unsavedTimerRef.current !== null) window.clearTimeout(unsavedTimerRef.current);
                unsavedTimerRef.current = window.setTimeout(() => setUnsavedWarning(false), 3000);
                return;
              }
              playerActions.setNowPlayingOpen(false);
            }}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-white/10 hover:bg-white/18 border border-white/10 text-xs font-medium text-white/92 backdrop-blur-md transition active:scale-95"
            title="Collapse (Esc)"
          >
            <ChevronDown size={15} />
            Library
          </button>

          <span className="hidden sm:inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/[0.08] border border-white/10 text-[11px] font-medium text-white/75 tabular-nums backdrop-blur-md">
            <Sparkles size={11} className="text-[var(--accent)]" />
            {currentTrack.format}
            {currentTrack.bitDepth ? ` · ${currentTrack.bitDepth}-bit` : ""}
            {currentTrack.sampleRate
              ? ` · ${(currentTrack.sampleRate / 1000).toFixed(1)} kHz`
              : ""}
            {currentTrack.bitrateKbps ? ` · ${currentTrack.bitrateKbps} kbps` : ""}
            {` · ${formatFileSize(currentTrack.fileSizeBytes)}`}
          </span>
        </div>

        {/* Center Segmented Tab Pill */}
        {!editing && (
          <div className="inline-flex items-center p-1 rounded-full bg-white/[0.08] border border-white/12 backdrop-blur-xl">
            <button
              type="button"
              onClick={() => playerActions.setNowPlayingTab("lyrics")}
              className={`inline-flex items-center gap-1.5 px-4 py-1 rounded-full text-xs font-semibold transition-all ${
                nowPlayingTab === "lyrics"
                  ? "bg-white text-black shadow-md"
                  : "text-white/75 hover:text-white"
              }`}
            >
              <Music2 size={12} />
              Lyrics
            </button>
            <button
              type="button"
              onClick={() => playerActions.setNowPlayingTab("queue")}
              className={`inline-flex items-center gap-1.5 px-4 py-1 rounded-full text-xs font-semibold transition-all ${
                nowPlayingTab === "queue"
                  ? "bg-white text-black shadow-md"
                  : "text-white/75 hover:text-white"
              }`}
            >
              <ListMusic size={12} />
              Playing Next
            </button>
            <button
              type="button"
              onClick={() => playerActions.setNowPlayingTab("info")}
              className={`inline-flex items-center gap-1.5 px-4 py-1 rounded-full text-xs font-semibold transition-all ${
                nowPlayingTab === "info"
                  ? "bg-white text-black shadow-md"
                  : "text-white/75 hover:text-white"
              }`}
            >
              <Info size={12} />
              Track Info
            </button>
          </div>
        )}

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={toggleVinylDisc}
            className={`hidden md:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium border transition active:scale-95 ${
              showVinylDisc
                ? "bg-white/20 border-white/25 text-white shadow-sm"
                : "bg-white/10 hover:bg-white/18 border-white/10 text-white/80 backdrop-blur-md"
            }`}
            title="Toggle Vinyl Disc behind cover artwork"
          >
            <Disc3 size={13} className={showVinylDisc && player.isPlaying ? "np-vinyl-spin" : ""} />
            Vinyl
          </button>

          {!editing && (
            <button
              type="button"
              disabled={fetchingLrclib}
              onClick={() => void handleFetchLrclib()}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-medium bg-white/10 hover:bg-white/18 border border-white/10 text-white backdrop-blur-md disabled:opacity-50 transition active:scale-95"
              title="Fetch synced lyrics from LRCLIB"
            >
              <CloudDownload size={13} className={fetchingLrclib ? "animate-pulse" : ""} />
              {fetchingLrclib ? "Fetching..." : "Fetch Synced Lyrics"}
            </button>
          )}

          <button
            type="button"
            onClick={() => playerActions.setTagEditorTrackId(currentTrack.id)}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-medium bg-white/10 hover:bg-white/18 border border-white/10 text-white backdrop-blur-md transition active:scale-95"
          >
            <Tag size={13} />
            Edit Tags
          </button>

          <button
            type="button"
            onClick={handleToggleEditor}
            className={`inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full text-xs font-semibold border transition active:scale-95 ${
              editing
                ? "bg-[var(--accent)] border-white/20 text-[var(--accent-on)] shadow-[0_8px_24px_rgba(var(--accent-rgb),0.45)]"
                : "bg-white/10 hover:bg-white/18 border-white/10 text-white backdrop-blur-md"
            }`}
          >
            <Pencil size={13} />
            {editing ? "Preview View" : "Edit .lrc"}
          </button>
        </div>
      </header>

      {/* Main Content */}
      <div className="relative z-10 flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[430px_1fr] gap-8 lg:gap-12 px-7 lg:px-12 pb-8 pt-1 overflow-hidden">
        {/* Left: Cover Glow & Vinyl Depth + Track Info + Full Seek & Transport */}
        <div className="flex flex-col items-center justify-center gap-6">
          <div className="relative flex items-center justify-center">
            <div
              className={`absolute -inset-6 rounded-[36px] blur-3xl pointer-events-none transition-all duration-700 ${
                player.isPlaying ? "opacity-65 scale-100" : "opacity-30 scale-90"
              }`}
              style={{
                background:
                  "radial-gradient(circle at 40% 35%, rgba(var(--accent-rgb), 0.55), rgba(var(--accent-2-rgb), 0.35), transparent 72%)",
              }}
            />

            {showVinylDisc && (
              <div
                aria-hidden="true"
                className={`hidden sm:flex items-center justify-center w-[308px] h-[308px] rounded-full absolute transition-all duration-700 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                  player.isPlaying ? "translate-x-10 opacity-90" : "translate-x-3 opacity-55"
                }`}
                style={{
                  background:
                    "repeating-radial-gradient(circle, #18181f 0px, #18181f 3px, #101016 4px, #23232c 6px)",
                  boxShadow:
                    "0 20px 50px rgba(0, 0, 0, 0.75), inset 0 0 0 1px rgba(255,255,255,0.12)",
                }}
              >
                <div
                  className={`w-full h-full rounded-full flex items-center justify-center ${
                    player.isPlaying ? "np-vinyl-spin" : ""
                  }`}
                  style={{
                    background:
                      "conic-gradient(from 40deg, transparent 0deg, rgba(255,255,255,0.09) 35deg, transparent 70deg, transparent 180deg, rgba(255,255,255,0.07) 215deg, transparent 250deg)",
                  }}
                >
                  <div className="w-24 h-24 rounded-full bg-[var(--accent)]/80 ring-4 ring-black/60 flex items-center justify-center">
                    <div className="w-5 h-5 rounded-full bg-[#09090d] ring-1 ring-white/25" />
                  </div>
                </div>
              </div>
            )}

            <div
              className={`relative transition-all duration-700 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                player.isPlaying
                  ? "scale-100 shadow-[0_34px_85px_-10px_rgba(0,0,0,0.82)]"
                  : "scale-[0.93] opacity-95 shadow-[0_18px_45px_rgba(0,0,0,0.55)]"
              }`}
            >
              <CoverArt
                coverPath={currentTrack.coverPath}
                alt={currentTrack.title}
                className="w-[310px] h-[310px] sm:w-[326px] sm:h-[326px] rounded-[24px] ring-1 ring-white/20"
                iconSize={88}
              />
              <div
                aria-hidden="true"
                className="absolute inset-0 rounded-[24px] pointer-events-none ring-1 ring-inset ring-white/15 bg-gradient-to-br from-white/[0.12] via-transparent to-black/25"
              />
            </div>
          </div>

          <div className="w-full max-w-[336px] space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 className="text-xl font-bold text-white tracking-[-0.025em] truncate">
                  {currentTrack.title}
                </h2>
                <p className="text-sm text-white/75 truncate mt-0.5 flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => playerActions.navigateToArtist(currentTrack.artist)}
                    className="truncate hover:text-white hover:underline transition"
                  >
                    {currentTrack.artist || "Unknown Artist"}
                  </button>
                  <span className="opacity-50 shrink-0">—</span>
                  <button
                    type="button"
                    onClick={() => {
                      const alb = currentTrack.album.trim() || "Unknown Album";
                      const aa =
                        currentTrack.albumArtist.trim() ||
                        currentTrack.artist.trim() ||
                        "Unknown Artist";
                      playerActions.navigateToAlbum(`${alb}|||${aa}`);
                    }}
                    className="truncate hover:text-white hover:underline transition"
                  >
                    {currentTrack.album || "Unknown Album"}
                  </button>
                </p>
              </div>
              <button
                type="button"
                onClick={() => void playerActions.toggleFavorite(currentTrack.id)}
                className={`p-2.5 rounded-full shrink-0 border transition active:scale-90 ${
                  currentTrack.isFavorite
                    ? "bg-rose-500/20 border-rose-400/35 text-rose-400 shadow-[0_0_20px_rgba(244,63,94,0.28)]"
                    : "bg-white/10 border-white/10 text-white/75 hover:text-white hover:bg-white/16"
                }`}
                title={currentTrack.isFavorite ? "Remove from Favorites" : "Add to Favorites"}
              >
                <Heart size={17} fill={currentTrack.isFavorite ? "currentColor" : "none"} />
              </button>
            </div>

            {/* Interactive Seekbar */}
            <NowPlayingSeekBar duration={duration} />

            {/* Transport */}
            <div className="flex items-center justify-between px-2">
              <button
                type="button"
                onClick={() => void playerActions.toggleShuffle()}
                className={`p-2 rounded-full transition active:scale-90 ${
                  player.shuffle
                    ? "text-[var(--accent)] bg-white/14"
                    : "text-white/65 hover:text-white hover:bg-white/10"
                }`}
                title="Shuffle"
              >
                <Shuffle size={17} />
              </button>
              <button
                type="button"
                onClick={() => void playerActions.prev()}
                className="p-2.5 rounded-full text-white hover:bg-white/12 transition active:scale-90"
                title="Previous"
              >
                <SkipBack size={24} fill="currentColor" />
              </button>
              <button
                type="button"
                onClick={() => void playerActions.togglePause()}
                className="w-14 h-14 rounded-full bg-white text-black flex items-center justify-center shadow-[0_12px_32px_rgba(255,255,255,0.28)] hover:scale-105 active:scale-95 transition"
                title={player.isPlaying ? "Pause" : "Play"}
              >
                {player.isPlaying ? (
                  <Pause size={24} fill="currentColor" />
                ) : (
                  <Play size={24} fill="currentColor" className="ml-0.5" />
                )}
              </button>
              <button
                type="button"
                onClick={() => void playerActions.next()}
                className="p-2.5 rounded-full text-white hover:bg-white/12 transition active:scale-90"
                title="Next"
              >
                <SkipForward size={24} fill="currentColor" />
              </button>
              <button
                type="button"
                onClick={() => void playerActions.cycleRepeat()}
                className={`p-2 rounded-full transition active:scale-90 ${
                  player.repeatMode !== "off"
                    ? "text-[var(--accent)] bg-white/14"
                    : "text-white/65 hover:text-white hover:bg-white/10"
                }`}
                title={`Repeat: ${player.repeatMode}`}
              >
                {player.repeatMode === "one" ? <Repeat1 size={17} /> : <Repeat size={17} />}
              </button>
            </div>

            {/* Translucent Apple Music Volume Slider */}
            <div className="flex items-center gap-3 px-2 pt-1">
              <button
                type="button"
                onClick={() => void playerActions.toggleMute()}
                className="p-1.5 rounded-full text-white/70 hover:text-white hover:bg-white/10 transition active:scale-90 shrink-0"
                title="Mute / Unmute (M)"
              >
                {player.volume <= 0.005 ? (
                  <VolumeX size={15} />
                ) : player.volume < 0.45 ? (
                  <Volume1 size={15} />
                ) : (
                  <Volume2 size={15} />
                )}
              </button>
              <div
                ref={volumeBarRef}
                role="slider"
                tabIndex={0}
                aria-label="Volume"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(player.volume * 100)}
                onPointerDown={(e) => {
                  e.preventDefault();
                  e.currentTarget.setPointerCapture(e.pointerId);
                  volumeDraggingRef.current = true;
                  void playerActions.setVolume(calcVol(e.clientX));
                }}
                onPointerMove={(e) => {
                  if (!volumeDraggingRef.current) return;
                  void playerActions.setVolume(calcVol(e.clientX));
                }}
                onPointerUp={(e) => {
                  if (!volumeDraggingRef.current) return;
                  volumeDraggingRef.current = false;
                  void playerActions.setVolume(calcVol(e.clientX));
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
                }}
                onWheel={(e) => {
                  e.preventDefault();
                  const step = e.deltaY < 0 ? 0.04 : -0.04;
                  void playerActions.setVolume(Math.min(1, Math.max(0, player.volume + step)));
                }}
                className="group relative flex-1 h-5 flex items-center cursor-pointer touch-none focus:outline-none"
                title={`Volume: ${Math.round(player.volume * 100)}%`}
              >
                <div className="w-full h-1.5 group-hover:h-2 rounded-full bg-white/18 overflow-hidden transition-[height] duration-150">
                  <div
                    className="h-full rounded-full bg-white/90"
                    style={{ width: `${Math.round(player.volume * 100)}%` }}
                  />
                </div>
              </div>
              <span className="text-[10.5px] font-medium tabular-nums text-white/60 w-8 text-right shrink-0">
                {Math.round(player.volume * 100)}%
              </span>
            </div>
          </div>
        </div>

        {/* Right: Apple Music Sing Per-Word Lyrics / Split .lrc Editor / Track Info */}
        <div className="min-h-0 flex flex-col overflow-hidden relative">
          {editing ? (
            <div className="flex-1 min-h-0 flex flex-col rounded-3xl bg-black/42 border border-white/14 backdrop-blur-2xl p-5 gap-4 shadow-2xl">
              {unsavedWarning && (
                <div className="px-3.5 py-2 rounded-xl bg-amber-500/18 border border-amber-400/35 text-amber-200 text-xs flex items-center justify-between">
                  <span>You have unsaved .lrc changes. Click Save or Discard to exit editor.</span>
                  <button
                    type="button"
                    onClick={handleDiscardEdits}
                    className="font-semibold underline hover:text-white ml-3 shrink-0"
                  >
                    Discard
                  </button>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-xs text-white/60 shrink-0">Target:</span>
                  <span
                    className="text-xs text-white/90 font-mono truncate max-w-[230px]"
                    title={lyrics?.lrcPath}
                  >
                    {lyrics?.lrcPath || "Sidecar .lrc"}
                  </span>
                  {hasUnsavedChanges && (
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-400/20 text-amber-300 border border-amber-400/30 shrink-0">
                      Unsaved
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex items-center rounded-full bg-white/10 border border-white/10 p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setDraft((d) => shiftLrcDraftTimestamps(d, -0.5))}
                      className="px-2.5 py-1 rounded-full text-white/80 hover:text-white hover:bg-white/10 transition"
                      title="Shift all line & word timestamps -0.5s"
                    >
                      -0.5s
                    </button>
                    <button
                      type="button"
                      onClick={() => setDraft((d) => shiftLrcDraftTimestamps(d, 0.5))}
                      className="px-2.5 py-1 rounded-full text-white/80 hover:text-white hover:bg-white/10 transition"
                      title="Shift all line & word timestamps +0.5s"
                    >
                      +0.5s
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={handleStampCurrentTime}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-white/15 hover:bg-white/25 border border-white/10 text-white transition active:scale-95 tabular-nums"
                    title="Stamp line timestamp [mm:ss.xx] (Ctrl+Space)"
                  >
                    <Clock size={13} />
                    + Stamp <StampTimeLabel mode="line" />
                  </button>

                  <button
                    type="button"
                    onClick={handleStampWordTime}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-[rgba(var(--accent-rgb),0.24)] hover:bg-[rgba(var(--accent-rgb),0.38)] border border-[rgba(var(--accent-rgb),0.42)] text-white transition active:scale-95 tabular-nums"
                    title="Insert word timestamp <mm:ss.xx> and advance to next word (Alt+W / Ctrl+Shift+Space)"
                  >
                    <Type size={13} />
                    + Stamp Word <StampTimeLabel mode="word" />
                  </button>

                  <button
                    type="button"
                    onClick={handleDiscardEdits}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-white/8 hover:bg-white/16 text-white/80 hover:text-white transition"
                  >
                    <Undo2 size={13} />
                    Discard
                  </button>

                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleSaveLyrics()}
                    className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full text-xs font-semibold bg-[var(--accent)] text-[var(--accent-on)] hover:opacity-92 disabled:opacity-50 shadow-lg transition active:scale-95"
                  >
                    <Save size={13} />
                    {saving ? "Saving..." : "Save .lrc"}
                  </button>
                </div>
              </div>

              <div className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="flex flex-col min-h-0 gap-1.5">
                  <div className="flex items-center justify-between px-1 text-[11px] text-white/50">
                    <span className="font-semibold uppercase tracking-wider">LRC Source</span>
                    <span>Ctrl+Space: Line · Alt+W: Word</span>
                  </div>
                  <textarea
                    ref={editorRef}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === "Space") {
                        e.preventDefault();
                        handleStampWordTime();
                      } else if ((e.ctrlKey || e.metaKey) && e.code === "Space") {
                        e.preventDefault();
                        handleStampCurrentTime();
                      } else if (e.altKey && e.key.toLowerCase() === "w") {
                        e.preventDefault();
                        handleStampWordTime();
                      }
                    }}
                    placeholder="[00:12.40] <00:12.40>Word <00:12.85>by <00:13.20>word lyrics..."
                    className="flex-1 w-full resize-none rounded-2xl bg-black/50 border border-white/14 p-4 text-[13px] font-mono text-white placeholder:text-white/35 focus:border-[var(--accent)] focus:ring-2 focus:ring-[rgba(var(--accent-rgb),0.25)] focus:outline-none leading-relaxed"
                  />
                </div>

                <EditorLivePreview
                  draftPreview={draftPreview}
                  globalLyricsOffset={globalLyricsOffset}
                />
              </div>
            </div>
          ) : nowPlayingTab === "queue" ? (
            (() => {
              const activeQueue =
                queues.find((q) => q.id === player.activeQueueId) ?? queues[0] ?? null;
              const qItems = (activeQueue?.trackIds ?? [])
                .map((id, idx) => {
                  const t = trackMap.get(id);
                  return t ? { track: t, index: idx } : null;
                })
                .filter((x): x is { track: Track; index: number } => Boolean(x));

              return (
                <div className="flex-1 min-h-0 flex flex-col rounded-3xl bg-black/38 border border-white/12 backdrop-blur-2xl p-5 gap-4 shadow-2xl">
                  <div className="flex items-center justify-between gap-3 border-b border-white/10 pb-3.5">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-9 h-9 rounded-2xl bg-[rgba(var(--accent-rgb),0.22)] border border-[rgba(var(--accent-rgb),0.36)] flex items-center justify-center text-[var(--accent)] shrink-0">
                        <ListMusic size={17} />
                      </div>
                      <div className="min-w-0">
                        <h3 className="text-sm font-bold text-white truncate">
                          Playing Next · {activeQueue?.name ?? "Queue"}
                        </h3>
                        <p className="text-[11px] text-white/60 tabular-nums">
                          {qItems.length} {qItems.length === 1 ? "track" : "tracks"}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        playerActions.setNowPlayingOpen(false);
                        playerActions.setQueueDrawerOpen(true);
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-white/12 hover:bg-white/20 text-white transition shrink-0"
                    >
                      Manage Queues
                    </button>
                  </div>

                  {qItems.length === 0 ? (
                    <div className="flex-1 flex flex-col items-center justify-center text-white/55 text-xs">
                      This queue is empty.
                    </div>
                  ) : (
                    <div className="flex-1 min-h-0 overflow-y-auto pr-1 space-y-1">
                      {qItems.map(({ track: qt, index: qIdx }) => {
                        const isCur = qIdx === player.currentIndex;
                        return (
                          <button
                            key={`${qt.id}-${qIdx}`}
                            type="button"
                            onClick={() => {
                              if (isCur) {
                                void playerActions.togglePause();
                              } else {
                                void playerActions.playIndex(qIdx);
                              }
                            }}
                            className={`w-full flex items-center gap-3 px-3 py-2 rounded-2xl text-left transition ${
                              isCur
                                ? "bg-white/16 border border-white/20 shadow-md"
                                : "hover:bg-white/[0.08] border border-transparent"
                            }`}
                          >
                            <div className="w-6 text-center shrink-0 flex items-center justify-center">
                              {isCur && player.isPlaying ? (
                                <PlayingBars className="h-3.5 text-[var(--accent)]" />
                              ) : (
                                <span
                                  className={`text-[11px] tabular-nums ${
                                    isCur ? "text-[var(--accent)] font-bold" : "text-white/55"
                                  }`}
                                >
                                  {qIdx + 1}
                                </span>
                              )}
                            </div>
                            <CoverArt
                              coverPath={qt.coverPath}
                              alt={qt.title}
                              className="w-10 h-10 rounded-xl shadow shrink-0"
                              iconSize={16}
                            />
                            <div className="min-w-0 flex-1">
                              <div
                                className={`text-xs font-semibold truncate ${
                                  isCur ? "text-[var(--accent)]" : "text-white"
                                }`}
                              >
                                {qt.title}
                              </div>
                              <div className="text-[11px] text-white/60 truncate">
                                {qt.artist} · {qt.album}
                              </div>
                            </div>
                            <span className="text-[11px] tabular-nums text-white/55 shrink-0">
                              {formatTime(qt.durationSec)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })()
          ) : nowPlayingTab === "info" ? (
            <div className="flex-1 min-h-0 overflow-y-auto flex items-center justify-center py-4">
              <div className="w-full max-w-2xl rounded-3xl bg-black/38 border border-white/12 backdrop-blur-2xl p-6 space-y-5 shadow-2xl">
                <div className="flex items-center justify-between gap-4 border-b border-white/10 pb-4">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-2xl bg-[rgba(var(--accent-rgb),0.2)] border border-[rgba(var(--accent-rgb),0.35)] flex items-center justify-center text-[var(--accent)]">
                      <FileAudio size={20} />
                    </div>
                    <div>
                      <h3 className="text-base font-bold text-white">Audio & Metadata Details</h3>
                      <p className="text-xs text-white/60">
                        Lossless & local tag inspection for this file
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => playerActions.setTagEditorTrackId(currentTrack.id)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-semibold bg-white/12 hover:bg-white/20 text-white transition"
                  >
                    <Tag size={13} />
                    Edit Tags
                  </button>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
                  {[
                    { label: "Title", value: currentTrack.title },
                    { label: "Artist", value: currentTrack.artist },
                    { label: "Album", value: currentTrack.album },
                    {
                      label: "Album Artist",
                      value: currentTrack.albumArtist || currentTrack.artist,
                    },
                    { label: "Genre", value: currentTrack.genre || "Unknown" },
                    {
                      label: "Year / Track #",
                      value: `${currentTrack.year ?? "—"} · #${currentTrack.trackNumber ?? "—"}`,
                    },
                    { label: "Format", value: currentTrack.format },
                    {
                      label: "Sample Rate",
                      value: currentTrack.sampleRate
                        ? `${(currentTrack.sampleRate / 1000).toFixed(1)} kHz`
                        : "—",
                    },
                    {
                      label: "Bitrate",
                      value: currentTrack.bitrateKbps ? `${currentTrack.bitrateKbps} kbps` : "—",
                    },
                    { label: "Duration", value: formatTime(currentTrack.durationSec) },
                    { label: "File Size", value: formatFileSize(currentTrack.fileSizeBytes) },
                    {
                      label: "Plays / Lyrics",
                      value: `${currentTrack.playCount} plays · ${
                        lyrics?.source === "lrc"
                          ? "Sidecar .lrc"
                          : lyrics?.source === "embedded"
                            ? "Embedded"
                            : currentTrack.hasLyrics
                              ? "Present"
                              : "None"
                      }`,
                    },
                  ].map((item) => (
                    <div
                      key={item.label}
                      className="p-3 rounded-2xl bg-white/[0.05] border border-white/[0.08]"
                    >
                      <div className="text-[10px] uppercase tracking-wider text-white/45 font-semibold">
                        {item.label}
                      </div>
                      <div
                        className="text-xs font-semibold text-white/95 truncate mt-1 tabular-nums"
                        title={item.value}
                      >
                        {item.value}
                      </div>
                    </div>
                  ))}
                </div>

                <div className="p-3.5 rounded-2xl bg-black/35 border border-white/10 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[10px] uppercase tracking-wider text-white/45 font-semibold">
                      File Location
                    </div>
                    <div
                      className="text-xs font-mono text-white/80 truncate mt-0.5"
                      title={currentTrack.filePath}
                    >
                      {currentTrack.filePath}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void playerActions.revealInExplorer(currentTrack.filePath)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold bg-white/12 hover:bg-white/20 text-white shrink-0 transition"
                  >
                    <ExternalLink size={13} />
                    Reveal
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex-1 min-h-0 flex flex-col gap-3">
              {fetchedLrclib && (
                <div className="rounded-2xl bg-black/48 border border-white/16 backdrop-blur-2xl p-4 space-y-2.5 shadow-xl shrink-0">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-[rgba(var(--accent-rgb),0.22)] text-[var(--accent)] border border-[rgba(var(--accent-rgb),0.36)]">
                          {fetchedLrclib.isSynced ? "Synced LRCLIB" : "Plain LRCLIB"}
                        </span>
                        <span className="text-xs font-semibold text-white truncate">
                          {fetchedLrclib.subtitle}
                        </span>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          setDraft(fetchedLrclib.content);
                          setEditing(true);
                        }}
                        className="px-3 py-1 rounded-full text-[11px] font-medium bg-white/12 hover:bg-white/20 text-white transition"
                      >
                        Open in Editor
                      </button>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void handleSaveFetchedLrclib()}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1 rounded-full text-[11px] font-semibold bg-[var(--accent)] text-[var(--accent-on)] hover:opacity-92 disabled:opacity-50 shadow-lg transition"
                      >
                        <Save size={12} />
                        {saving ? "Saving..." : "Save .lrc"}
                      </button>
                      <button
                        type="button"
                        onClick={() => setFetchedLrclib(null)}
                        className="px-2.5 py-1 rounded-full text-[11px] text-white/60 hover:text-white transition"
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                  <pre className="max-h-28 overflow-y-auto text-[11px] leading-relaxed font-mono text-white/80 whitespace-pre-wrap rounded-xl bg-black/30 p-2.5 border border-white/10">
                    {fetchedLrclib.content}
                  </pre>
                </div>
              )}

              <SyncedLyricsStage
                lyrics={lyrics}
                loadingLyrics={loadingLyrics}
                trackId={currentTrack.id}
                durationSec={duration}
                isPlaying={player.isPlaying}
                speed={player.speed}
                globalOffsetSec={globalLyricsOffset}
                fetchingLyrics={fetchingLrclib}
                onFetchLyrics={() => void handleFetchLrclib()}
                onAdjustGlobalOffset={handleAdjustGlobalOffset}
                onSeek={handleStageSeek}
                onStartEditing={() => setEditing(true)}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
