import { useSyncExternalStore } from "react";
import { api, coverSrc, pickMusicFolders } from "../api";
import type {
  AppSettings,
  EqConfig,
  NavSection,
  PlayerState,
  Playlist,
  Queue,
  RepeatMode,
  ScanProgressPayload,
  SortDir,
  SortKey,
  TagUpdatePayload,
  ThemeMode,
  Track,
} from "../types";
import {
  computeContrastTextHex,
  deriveHarmonicAccent,
  extractVibrantAccent,
  invalidateAccentCache,
} from "../utils/color";

export interface ToastNotice {
  id: number;
  message: string;
  kind: "info" | "error";
}

export interface ContextMenuState {
  x: number;
  y: number;
  track: Track;
  contextTrackIds?: string[];
  contextIndex?: number;
}

export interface StoreState {
  bootstrapped: boolean;
  tracks: Track[];
  trackMap: Map<string, Track>;
  folders: string[];
  queues: Queue[];
  playlists: Playlist[];
  eq: EqConfig;
  player: PlayerState;
  settings: AppSettings;
  scanProgress: ScanProgressPayload | null;
  activeNav: NavSection;
  searchQuery: string;
  sortKey: SortKey;
  sortDir: SortDir;
  queueDrawerOpen: boolean;
  nowPlayingOpen: boolean;
  nowPlayingTab: "lyrics" | "info" | "queue";
  tagEditorTrackId: string | null;
  sleepTimerOpen: boolean;
  folderManagerOpen: boolean;
  contextMenu: ContextMenuState | null;
  accentHex: string;
  accentRgb: string;
  accentRgb2: string;
  accentRgb3: string;
  toast: ToastNotice | null;
  lastNonZeroVolume: number;
}

function buildTrackMap(tracks: Track[]): Map<string, Track> {
  const map = new Map<string, Track>();
  for (const t of tracks) {
    map.set(t.id, t);
  }
  return map;
}

const initialState: StoreState = {
  bootstrapped: false,
  tracks: [],
  trackMap: new Map(),
  folders: [],
  queues: [],
  playlists: [],
  eq: {
    enabled: true,
    presetName: "Flat",
    preampDb: 0,
    bassBoost: 0,
    bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  },
  player: {
    activeQueueId: "main",
    currentTrackId: null,
    currentIndex: 0,
    isPlaying: false,
    positionSec: 0,
    durationSec: 0,
    volume: 0.85,
    speed: 1.0,
    shuffle: false,
    repeatMode: "off",
    loopA: null,
    loopB: null,
    sleepTimerRemainingSec: null,
    sleepAfterTrack: false,
  },
  settings: {
    theme: "dark",
    useDynamicAccent: true,
    customAccent: "#fa2d48",
    lyricsOffsetSec: 0,
    crossfadeSec: 0,
    soundCheck: false,
  },
  scanProgress: null,
  activeNav: "songs",
  searchQuery: "",
  sortKey: "artist",
  sortDir: "asc",
  queueDrawerOpen: true,
  nowPlayingOpen: false,
  nowPlayingTab: "lyrics",
  tagEditorTrackId: null,
  sleepTimerOpen: false,
  folderManagerOpen: false,
  contextMenu: null,
  accentHex: "#fa2d48",
  accentRgb: "250, 45, 72",
  accentRgb2: "185, 55, 242",
  accentRgb3: "99, 102, 241",
  toast: null,
  lastNonZeroVolume: 0.85,
};

let state: StoreState = initialState;
const listeners = new Set<() => void>();
const spectrumListeners = new Set<(bars: number[]) => void>();
let latestSpectrum: number[] = new Array(32).fill(0);
let playbackPositionSec = 0;
const positionListeners = new Set<() => void>();
const positionValueListeners = new Set<(posSec: number) => void>();

let settingsSaveTimer: number | null = null;
let pendingSettingsToSave: AppSettings | null = null;

function flushPendingSettingsSave() {
  if (settingsSaveTimer !== null) {
    window.clearTimeout(settingsSaveTimer);
    settingsSaveTimer = null;
  }
  if (pendingSettingsToSave) {
    const toSave = pendingSettingsToSave;
    pendingSettingsToSave = null;
    void api.saveAppSettings(toSave).catch((err) => showToast(String(err), "error"));
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", flushPendingSettingsSave);
}

function setPlaybackPosition(pos: number) {
  const clean = Number.isFinite(pos) ? Math.max(0, pos) : 0;
  if (Math.abs(clean - playbackPositionSec) > 1e-6) {
    playbackPositionSec = clean;
    for (const cb of positionListeners) cb();
    for (const cb of positionValueListeners) cb(clean);
  }
}

// Toast timer & strictly monotonic IDs
let toastTimer: number | null = null;
let nextToastId = 1;

// Event listener lifecycle guards (prevents StrictMode duplicate listeners)
let listenersEpoch = 0;
let activeListenersCleanup: (() => void) | null = null;

// Sync & concurrency epochs
let tickSeq = 0;
let bootstrapEpoch = 0;
let confirmedActiveQueueId: string | null = null;
let queueSwitchEpoch = 0;
let playbackEpoch = 0;
let libraryOpEpoch = 0;
let rescanInFlight: Promise<void> | null = null;
const queueMutEpochs = new Map<string, number>();

// Per-parameter in-flight guards to prevent stale IPC replies / ticks from snapping controls back
let volumeEpoch = 0;
let pendingVolumeOps = 0;
let seekEpoch = 0;
let pendingSeekOps = 0;
let speedEpoch = 0;
let pendingSpeedOps = 0;
let shuffleEpoch = 0;
let pendingShuffleOps = 0;
let repeatEpoch = 0;
let pendingRepeatOps = 0;
let abLoopEpoch = 0;
let pendingAbLoopOps = 0;
let sleepEpoch = 0;
let pendingSleepOps = 0;

// Dynamic accent extraction race guards
let accentEpoch = 0;
let accentAbortController: AbortController | null = null;
let lastAccentCoverKey = "";

function emitChange() {
  for (const l of listeners) l();
}

function setState(updater: Partial<StoreState> | ((prev: StoreState) => StoreState)) {
  const prev = state;
  const next = typeof updater === "function" ? updater(prev) : { ...prev, ...updater };
  if (next.tracks !== prev.tracks) {
    next.trackMap = buildTrackMap(next.tracks);
  }
  if (next.player !== prev.player && next.player.positionSec !== prev.player.positionSec) {
    setPlaybackPosition(next.player.positionSec);
  }
  state = next;
  emitChange();
}

function nextQueueMutEpoch(queueId: string): number {
  const next = (queueMutEpochs.get(queueId) ?? 0) + 1;
  queueMutEpochs.set(queueId, next);
  return next;
}

function applyThemeAndAccentToDom(
  theme: ThemeMode,
  hex: string,
  rgb: string,
  rgb2 = "185, 55, 242",
  rgb3 = "99, 102, 241",
) {
  document.documentElement.setAttribute("data-theme", theme);
  document.documentElement.style.setProperty("--accent", hex);
  document.documentElement.style.setProperty("--accent-on", computeContrastTextHex(hex));
  document.documentElement.style.setProperty("--accent-rgb", rgb);
  document.documentElement.style.setProperty("--accent-2-rgb", rgb2);
  document.documentElement.style.setProperty("--accent-3-rgb", rgb3);
}

function syncActiveQueueCursor(queues: Queue[], player: PlayerState): Queue[] {
  let changed = false;
  const next = queues.map((q) => {
    if (q.id !== player.activeQueueId) return q;
    if (
      q.currentIndex === player.currentIndex &&
      Math.abs(q.savedPositionSec - player.positionSec) < 0.01
    ) {
      return q;
    }
    changed = true;
    return { ...q, currentIndex: player.currentIndex, savedPositionSec: player.positionSec };
  });
  return changed ? next : queues;
}

function mergeAuthoritativePlayer(prevPlayer: PlayerState, incoming: PlayerState): PlayerState {
  return {
    ...incoming,
    volume: pendingVolumeOps > 0 ? prevPlayer.volume : incoming.volume,
    speed: pendingSpeedOps > 0 ? prevPlayer.speed : incoming.speed,
    shuffle: pendingShuffleOps > 0 ? prevPlayer.shuffle : incoming.shuffle,
    repeatMode: pendingRepeatOps > 0 ? prevPlayer.repeatMode : incoming.repeatMode,
    positionSec:
      pendingSeekOps > 0 && incoming.currentTrackId === prevPlayer.currentTrackId
        ? prevPlayer.positionSec
        : incoming.positionSec,
    loopA: pendingAbLoopOps > 0 ? prevPlayer.loopA : incoming.loopA,
    loopB: pendingAbLoopOps > 0 ? prevPlayer.loopB : incoming.loopB,
    sleepTimerRemainingSec:
      pendingSleepOps > 0 ? prevPlayer.sleepTimerRemainingSec : incoming.sleepTimerRemainingSec,
    sleepAfterTrack:
      pendingSleepOps > 0 ? prevPlayer.sleepAfterTrack : incoming.sleepAfterTrack,
  };
}

function clampSeekPosition(positionSec: number, durationSec: number): number {
  const safe = Number.isFinite(positionSec) ? Math.max(0, positionSec) : 0;
  return durationSec > 0 ? Math.min(safe, durationSec) : safe;
}

async function refreshDynamicAccentIfNeeded(force = false) {
  const { settings, player, trackMap } = state;

  if (!settings.useDynamicAccent) {
    const key = `custom:${settings.theme}:${settings.customAccent}`;
    if (!force && key === lastAccentCoverKey) return;
    accentEpoch += 1;
    accentAbortController?.abort();
    accentAbortController = null;
    lastAccentCoverKey = key;

    const palette = deriveHarmonicAccent(settings.customAccent, settings.theme);
    const rgb3 = palette.rgb3 ?? "99, 102, 241";
    setState({
      accentHex: palette.hex,
      accentRgb: palette.rgb,
      accentRgb2: palette.rgb2,
      accentRgb3: rgb3,
    });
    applyThemeAndAccentToDom(settings.theme, palette.hex, palette.rgb, palette.rgb2, rgb3);
    return;
  }

  const currentTrack = player.currentTrackId ? (trackMap.get(player.currentTrackId) ?? null) : null;
  const coverUrl = coverSrc(currentTrack?.coverPath);
  const key = `${settings.theme}:${coverUrl ?? "default"}`;
  if (!force && key === lastAccentCoverKey) return;

  const mySeq = ++accentEpoch;
  accentAbortController?.abort();
  lastAccentCoverKey = key;

  if (!coverUrl) {
    accentAbortController = null;
    const palette = deriveHarmonicAccent(settings.customAccent, settings.theme);
    const rgb3 = palette.rgb3 ?? "99, 102, 241";
    setState({
      accentHex: palette.hex,
      accentRgb: palette.rgb,
      accentRgb2: palette.rgb2,
      accentRgb3: rgb3,
    });
    applyThemeAndAccentToDom(settings.theme, palette.hex, palette.rgb, palette.rgb2, rgb3);
    return;
  }

  const controller = new AbortController();
  accentAbortController = controller;

  const extracted = await extractVibrantAccent(coverUrl, settings.theme, controller.signal);
  if (mySeq !== accentEpoch || controller.signal.aborted) return;
  accentAbortController = null;

  if (extracted) {
    const rgb3 = extracted.rgb3 ?? "99, 102, 241";
    setState({
      accentHex: extracted.hex,
      accentRgb: extracted.rgb,
      accentRgb2: extracted.rgb2,
      accentRgb3: rgb3,
    });
    applyThemeAndAccentToDom(
      state.settings.theme,
      extracted.hex,
      extracted.rgb,
      extracted.rgb2,
      rgb3,
    );
  } else {
    const palette = deriveHarmonicAccent(state.settings.customAccent, state.settings.theme);
    const rgb3 = palette.rgb3 ?? "99, 102, 241";
    setState({
      accentHex: palette.hex,
      accentRgb: palette.rgb,
      accentRgb2: palette.rgb2,
      accentRgb3: rgb3,
    });
    applyThemeAndAccentToDom(
      state.settings.theme,
      palette.hex,
      palette.rgb,
      palette.rgb2,
      rgb3,
    );
  }
}

export function dismissToast() {
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (state.toast !== null) {
    setState({ toast: null });
  }
}

export function showToast(message: string, kind: "info" | "error" = "info") {
  const id = nextToastId++;
  setState({ toast: { id, message, kind } });
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
    toastTimer = null;
  }
  const timeoutMs = kind === "error" ? 4500 : 3200;
  toastTimer = window.setTimeout(() => {
    toastTimer = null;
    if (state.toast?.id === id) {
      setState({ toast: null });
    }
  }, timeoutMs);
}

export const playerActions = {
  dismissToast,

  async bootstrap() {
    const myBootSeq = ++bootstrapEpoch;
    const startTickSeq = tickSeq;
    try {
      const data = await api.getLibraryBootstrap();
      if (myBootSeq !== bootstrapEpoch) return;

      const resolvedActiveQueueId =
        data.activeQueueId || data.player.activeQueueId || data.queues[0]?.id || "main";
      confirmedActiveQueueId = resolvedActiveQueueId;

      const palette = deriveHarmonicAccent(data.settings.customAccent, data.settings.theme);
      const rgb3 = palette.rgb3 ?? "99, 102, 241";

      setState((prev) => {
        // Preserve fresher live tick fields if `player://tick` arrived while bootstrap was awaiting.
        const receivedNewerTick = tickSeq > startTickSeq;
        const basePlayer: PlayerState = {
          ...data.player,
          activeQueueId: resolvedActiveQueueId,
        };
        const mergedPlayer: PlayerState = receivedNewerTick
          ? {
              ...basePlayer,
              positionSec: prev.player.positionSec,
              durationSec: prev.player.durationSec || basePlayer.durationSec,
              isPlaying: prev.player.isPlaying,
              currentTrackId: prev.player.currentTrackId ?? basePlayer.currentTrackId,
              currentIndex:
                prev.player.currentTrackId !== null
                  ? prev.player.currentIndex
                  : basePlayer.currentIndex,
              sleepTimerRemainingSec: prev.player.sleepTimerRemainingSec,
              sleepAfterTrack: prev.player.sleepAfterTrack,
              loopA: prev.player.loopA,
              loopB: prev.player.loopB,
            }
          : basePlayer;

        const nextPlayer = mergeAuthoritativePlayer(prev.player, mergedPlayer);
        return {
          ...prev,
          bootstrapped: true,
          tracks: data.tracks,
          folders: data.folders,
          queues: syncActiveQueueCursor(data.queues, nextPlayer),
          playlists: data.playlists,
          eq: data.eq,
          player: nextPlayer,
          settings: data.settings,
          accentHex: palette.hex,
          accentRgb: palette.rgb,
          accentRgb2: palette.rgb2,
          accentRgb3: rgb3,
          lastNonZeroVolume: nextPlayer.volume > 0.005 ? nextPlayer.volume : 0.85,
        };
      });

      applyThemeAndAccentToDom(
        data.settings.theme,
        palette.hex,
        palette.rgb,
        palette.rgb2,
        rgb3,
      );
      lastAccentCoverKey = "";
      void refreshDynamicAccentIfNeeded(true);
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async initEventListeners() {
    const epoch = ++listenersEpoch;
    activeListenersCleanup?.();
    activeListenersCleanup = null;

    const [unlistenTick, unlistenSpec, unlistenScan, unlistenPlayed] = await Promise.all([
      api.onTick((tick) => {
        tickSeq += 1;

        // Ignore out-of-order ticks emitted from an old queue right around a queue switch.
        if (confirmedActiveQueueId !== null && tick.activeQueueId !== confirmedActiveQueueId) {
          return;
        }

        const prevPlayer = state.player;
        const prevTrackId = prevPlayer.currentTrackId;
        const trackChanged = tick.currentTrackId !== prevTrackId;
        const sameTrack = tick.currentTrackId === prevTrackId;
        const nextPosition =
          pendingSeekOps > 0 && sameTrack ? playbackPositionSec : tick.positionSec;

        setPlaybackPosition(nextPosition);

        const nextLoopA = pendingAbLoopOps > 0 ? prevPlayer.loopA : tick.loopA;
        const nextLoopB = pendingAbLoopOps > 0 ? prevPlayer.loopB : tick.loopB;
        const rawSleepRem =
          pendingSleepOps > 0 ? prevPlayer.sleepTimerRemainingSec : tick.sleepTimerRemainingSec;
        const nextSleepAfter =
          pendingSleepOps > 0 ? prevPlayer.sleepAfterTrack : tick.sleepAfterTrack;

        const prevSleepSec =
          prevPlayer.sleepTimerRemainingSec !== null
            ? Math.ceil(prevPlayer.sleepTimerRemainingSec)
            : null;
        const nextSleepSec = rawSleepRem !== null ? Math.ceil(rawSleepRem) : null;

        const structuralChanged =
          trackChanged ||
          prevPlayer.durationSec !== tick.durationSec ||
          prevPlayer.isPlaying !== tick.isPlaying ||
          prevPlayer.currentIndex !== tick.currentIndex ||
          prevPlayer.activeQueueId !== tick.activeQueueId ||
          prevSleepSec !== nextSleepSec ||
          prevPlayer.sleepAfterTrack !== nextSleepAfter ||
          prevPlayer.loopA !== nextLoopA ||
          prevPlayer.loopB !== nextLoopB ||
          Math.abs(prevPlayer.speed - tick.speed) > 1e-4;

        if (structuralChanged) {
          setState((prev) => ({
            ...prev,
            player: {
              ...prev.player,
              positionSec: nextPosition,
              durationSec: tick.durationSec,
              isPlaying: tick.isPlaying,
              currentTrackId: tick.currentTrackId,
              currentIndex: tick.currentIndex,
              activeQueueId: tick.activeQueueId,
              sleepTimerRemainingSec: nextSleepSec,
              sleepAfterTrack: nextSleepAfter,
              loopA: nextLoopA,
              loopB: nextLoopB,
              speed: tick.speed,
            },
          }));
        }

        if (trackChanged) {
          void refreshDynamicAccentIfNeeded();
        }
      }),

      api.onSpectrum((payload) => {
        latestSpectrum = payload.bars;
        for (const cb of spectrumListeners) {
          cb(payload.bars);
        }
      }),

      api.onScanProgress((progress) => {
        if (progress.done) {
          setState({ scanProgress: null });
          return;
        }
        setState((prev) => {
          if (
            prev.scanProgress &&
            prev.scanProgress.total === progress.total &&
            progress.scanned < prev.scanProgress.scanned
          ) {
            return prev;
          }
          return { ...prev, scanProgress: progress };
        });
      }),

      api.onTrackPlayed((trackId) => {
        const nowSec = Math.floor(Date.now() / 1000);
        setState((prev) => ({
          ...prev,
          tracks: prev.tracks.map((t) =>
            t.id === trackId
              ? { ...t, playCount: t.playCount + 1, lastPlayedAt: nowSec }
              : t,
          ),
        }));
      }),
    ]);

    const cleanupAll = () => {
      unlistenTick();
      unlistenSpec();
      unlistenScan();
      unlistenPlayed();
    };

    if (epoch !== listenersEpoch) {
      cleanupAll();
      return () => {};
    }

    activeListenersCleanup = cleanupAll;
    return () => {
      if (epoch === listenersEpoch) {
        cleanupAll();
        activeListenersCleanup = null;
      }
    };
  },

  setActiveNav(nav: NavSection) {
    setState({ activeNav: nav });
  },

  setSearchQuery(query: string) {
    setState({ searchQuery: query });
  },

  setSort(key: SortKey, dir?: SortDir) {
    setState((prev) => ({
      ...prev,
      sortKey: key,
      sortDir: dir ?? (prev.sortKey === key && prev.sortDir === "asc" ? "desc" : "asc"),
    }));
  },

  toggleQueueDrawer() {
    setState((prev) => ({ ...prev, queueDrawerOpen: !prev.queueDrawerOpen }));
  },

  setQueueDrawerOpen(open: boolean) {
    setState({ queueDrawerOpen: open });
  },

  setNowPlayingOpen(open: boolean, tab?: "lyrics" | "info" | "queue") {
    setState((prev) => ({
      ...prev,
      nowPlayingOpen: open,
      nowPlayingTab: tab ?? prev.nowPlayingTab,
    }));
  },

  setNowPlayingTab(tab: "lyrics" | "info" | "queue") {
    setState({ nowPlayingTab: tab });
  },

  navigateToAlbum(albumKey: string) {
    setState({ nowPlayingOpen: false, activeNav: "albums" });
    window.dispatchEvent(new CustomEvent("musicolet:navigate-album", { detail: albumKey }));
  },

  navigateToArtist(artistName: string) {
    const clean = artistName.trim() || "Unknown Artist";
    setState({ nowPlayingOpen: false, activeNav: "artists" });
    window.dispatchEvent(new CustomEvent("musicolet:navigate-artist", { detail: clean }));
  },

  setTagEditorTrackId(trackId: string | null) {
    setState({ tagEditorTrackId: trackId });
  },

  setSleepTimerOpen(open: boolean) {
    setState({ sleepTimerOpen: open });
  },

  setFolderManagerOpen(open: boolean) {
    setState({ folderManagerOpen: open });
  },

  setContextMenu(menu: ContextMenuState | null) {
    setState({ contextMenu: menu });
  },

  async updateSettings(partial: Partial<AppSettings>) {
    const next: AppSettings = { ...state.settings, ...partial };
    setState({ settings: next });

    if (!next.useDynamicAccent) {
      const palette = deriveHarmonicAccent(next.customAccent, next.theme);
      const rgb3 = palette.rgb3 ?? "99, 102, 241";
      setState({
        accentHex: palette.hex,
        accentRgb: palette.rgb,
        accentRgb2: palette.rgb2,
        accentRgb3: rgb3,
      });
      applyThemeAndAccentToDom(next.theme, palette.hex, palette.rgb, palette.rgb2, rgb3);
    } else {
      // Update data-theme immediately without flashing customAccent over dynamic album color.
      document.documentElement.setAttribute("data-theme", next.theme);
    }

    lastAccentCoverKey = "";
    void refreshDynamicAccentIfNeeded(true);

    pendingSettingsToSave = next;
    if (settingsSaveTimer !== null) {
      window.clearTimeout(settingsSaveTimer);
    }
    settingsSaveTimer = window.setTimeout(() => {
      settingsSaveTimer = null;
      const toSave = pendingSettingsToSave;
      pendingSettingsToSave = null;
      if (!toSave) return;
      void api.saveAppSettings(toSave).catch((err) => {
        showToast(String(err), "error");
      });
    }, 300);
  },

  // Library actions
  async addFoldersViaDialog() {
    let libSeq = 0;
    try {
      const picked = await pickMusicFolders();
      if (!picked || picked.length === 0) return;

      libSeq = ++libraryOpEpoch;
      const tracks = await api.addMusicFolders(picked);
      const tickBefore = tickSeq;
      const bootstrap = await api.getLibraryBootstrap();
      if (libSeq !== libraryOpEpoch) return;

      const resolvedQueueId =
        bootstrap.activeQueueId || bootstrap.player.activeQueueId || state.player.activeQueueId;
      confirmedActiveQueueId = resolvedQueueId;

      setState((prev) => {
        const trackStillExists =
          prev.player.currentTrackId !== null &&
          tracks.some((t) => t.id === prev.player.currentTrackId);
        const shouldUseBootstrapPlayer =
          !trackStillExists || tickSeq === tickBefore;
        const nextPlayer = shouldUseBootstrapPlayer
          ? mergeAuthoritativePlayer(prev.player, {
              ...bootstrap.player,
              activeQueueId: resolvedQueueId,
            })
          : prev.player;

        return {
          ...prev,
          tracks,
          folders: bootstrap.folders,
          queues: syncActiveQueueCursor(bootstrap.queues, nextPlayer),
          playlists: bootstrap.playlists,
          player: nextPlayer,
          scanProgress: null,
        };
      });

      showToast(`Library updated (${tracks.length} tracks)`);
      lastAccentCoverKey = "";
      void refreshDynamicAccentIfNeeded(true);
    } catch (err) {
      if (libSeq !== 0 && libSeq === libraryOpEpoch) {
        setState({ scanProgress: null });
      }
      showToast(String(err), "error");
    }
  },

  async removeFolder(path: string) {
    const libSeq = ++libraryOpEpoch;
    try {
      const tracks = await api.removeMusicFolder(path);
      const tickBefore = tickSeq;
      const bootstrap = await api.getLibraryBootstrap();
      if (libSeq !== libraryOpEpoch) return;

      const resolvedQueueId =
        bootstrap.activeQueueId || bootstrap.player.activeQueueId || state.player.activeQueueId;
      confirmedActiveQueueId = resolvedQueueId;

      setState((prev) => {
        const receivedNewerTick =
          tickSeq > tickBefore &&
          prev.player.currentTrackId !== null &&
          tracks.some((t) => t.id === prev.player.currentTrackId);
        const nextPlayer = receivedNewerTick
          ? prev.player
          : mergeAuthoritativePlayer(prev.player, {
              ...bootstrap.player,
              activeQueueId: resolvedQueueId,
            });
        return {
          ...prev,
          tracks,
          folders: bootstrap.folders,
          queues: syncActiveQueueCursor(bootstrap.queues, nextPlayer),
          playlists: bootstrap.playlists,
          player: nextPlayer,
        };
      });

      showToast("Folder removed from library");
      lastAccentCoverKey = "";
      void refreshDynamicAccentIfNeeded(true);
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async rescanLibrary() {
    if (rescanInFlight) {
      return rescanInFlight;
    }

    const libSeq = ++libraryOpEpoch;
    rescanInFlight = (async () => {
      try {
        const tracks = await api.rescanLibrary();
        const tickBefore = tickSeq;
        const bootstrap = await api.getLibraryBootstrap();
        if (libSeq !== libraryOpEpoch) return;

        const resolvedQueueId =
          bootstrap.activeQueueId || bootstrap.player.activeQueueId || state.player.activeQueueId;

        setState((prev) => {
          const currentMissing =
            prev.player.currentTrackId !== null &&
            !tracks.some((t) => t.id === prev.player.currentTrackId);
          const nextPlayer =
            currentMissing && tickSeq === tickBefore
              ? mergeAuthoritativePlayer(prev.player, {
                  ...bootstrap.player,
                  activeQueueId: resolvedQueueId,
                })
              : prev.player;

          return {
            ...prev,
            tracks,
            folders: bootstrap.folders,
            queues: syncActiveQueueCursor(bootstrap.queues, nextPlayer),
            playlists: bootstrap.playlists,
            player: nextPlayer,
            scanProgress: null,
          };
        });

        showToast(`Scan complete (${tracks.length} tracks)`);
        lastAccentCoverKey = "";
        void refreshDynamicAccentIfNeeded(true);
      } catch (err) {
        if (libSeq === libraryOpEpoch) {
          setState({ scanProgress: null });
        }
        showToast(String(err), "error");
      } finally {
        rescanInFlight = null;
      }
    })();

    return rescanInFlight;
  },

  async toggleFavorite(trackId: string) {
    try {
      const nextFav = await api.toggleFavorite(trackId);
      setState((prev) => ({
        ...prev,
        tracks: prev.tracks.map((t) => (t.id === trackId ? { ...t, isFavorite: nextFav } : t)),
      }));
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async revealInExplorer(filePath: string) {
    try {
      await api.revealInExplorer(filePath);
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  // Queue actions
  async createQueue(name: string) {
    const swSeq = ++queueSwitchEpoch;
    const pbSeq = ++playbackEpoch;
    try {
      const created = await api.createQueue(name);
      setState((prev) => ({
        ...prev,
        queues: prev.queues.some((q) => q.id === created.id)
          ? prev.queues
          : [...prev.queues, created],
      }));

      // If another queue switch started while creating, keep the queue but don't hijack active queue.
      if (swSeq !== queueSwitchEpoch) {
        showToast(`Created queue "${created.name}"`);
        return;
      }

      const player = await api.switchQueue(created.id);
      if (swSeq !== queueSwitchEpoch) return;

      confirmedActiveQueueId = player.activeQueueId || created.id;
      setState((prev) => {
        const nextPlayer =
          pbSeq === playbackEpoch ? mergeAuthoritativePlayer(prev.player, player) : prev.player;
        return {
          ...prev,
          player: nextPlayer,
          queues: syncActiveQueueCursor(prev.queues, nextPlayer),
        };
      });
      void refreshDynamicAccentIfNeeded();

      const tickBefore = tickSeq;
      const queues = await api.getQueues();
      if (swSeq !== queueSwitchEpoch) return;

      setState((prev) => {
        const useLiveTick =
          tickSeq > tickBefore && prev.player.activeQueueId === confirmedActiveQueueId;
        const nextPlayer =
          pbSeq !== playbackEpoch
            ? prev.player
            : useLiveTick
              ? prev.player
              : mergeAuthoritativePlayer(prev.player, player);
        return {
          ...prev,
          queues: syncActiveQueueCursor(queues, nextPlayer),
          player: nextPlayer,
        };
      });

      showToast(`Created queue "${created.name}"`);
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async switchQueue(queueId: string) {
    const swSeq = ++queueSwitchEpoch;
    const pbSeq = ++playbackEpoch;
    try {
      const player = await api.switchQueue(queueId);
      if (swSeq !== queueSwitchEpoch) return;

      confirmedActiveQueueId = player.activeQueueId || queueId;
      setState((prev) => {
        const nextPlayer =
          pbSeq === playbackEpoch ? mergeAuthoritativePlayer(prev.player, player) : prev.player;
        return {
          ...prev,
          player: nextPlayer,
          queues: syncActiveQueueCursor(prev.queues, nextPlayer),
        };
      });
      void refreshDynamicAccentIfNeeded();

      const tickBefore = tickSeq;
      const queues = await api.getQueues();
      if (swSeq !== queueSwitchEpoch) return;

      setState((prev) => {
        const useLiveTick =
          tickSeq > tickBefore && prev.player.activeQueueId === confirmedActiveQueueId;
        const nextPlayer =
          pbSeq !== playbackEpoch
            ? prev.player
            : useLiveTick
              ? prev.player
              : mergeAuthoritativePlayer(prev.player, player);
        return {
          ...prev,
          queues: syncActiveQueueCursor(queues, nextPlayer),
          player: nextPlayer,
        };
      });
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async renameQueue(queueId: string, name: string) {
    try {
      await api.renameQueue(queueId, name);
      const trimmed = name.trim();
      setState((prev) => ({
        ...prev,
        queues: prev.queues.map((q) => (q.id === queueId ? { ...q, name: trimmed } : q)),
      }));
      showToast("Queue renamed");
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async duplicateQueue(queueId: string) {
    try {
      const copy = await api.duplicateQueue(queueId);
      setState((prev) => ({
        ...prev,
        queues: prev.queues.some((q) => q.id === copy.id)
          ? prev.queues
          : [...prev.queues, copy],
      }));
      showToast(`Duplicated "${copy.name}"`);
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async deleteQueue(queueId: string) {
    const swSeq = ++queueSwitchEpoch;
    const pbSeq = ++playbackEpoch;
    try {
      const player = await api.deleteQueue(queueId);
      if (swSeq !== queueSwitchEpoch) return;

      confirmedActiveQueueId = player.activeQueueId;
      const tickBefore = tickSeq;
      const queues = await api.getQueues();
      if (swSeq !== queueSwitchEpoch) return;

      setState((prev) => {
        const useLiveTick =
          tickSeq > tickBefore && prev.player.activeQueueId === confirmedActiveQueueId;
        const nextPlayer =
          pbSeq !== playbackEpoch
            ? prev.player
            : useLiveTick
              ? prev.player
              : mergeAuthoritativePlayer(prev.player, player);
        return {
          ...prev,
          queues: syncActiveQueueCursor(queues, nextPlayer),
          player: nextPlayer,
        };
      });
      void refreshDynamicAccentIfNeeded();
      showToast("Queue deleted");
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async playTrackList(trackIds: string[], startIndex: number, queueId?: string) {
    const targetQueueId = queueId ?? state.player.activeQueueId;
    const qSeq = nextQueueMutEpoch(targetQueueId);
    const isTargetingActive = targetQueueId === state.player.activeQueueId;
    const pbSeq = isTargetingActive ? ++playbackEpoch : playbackEpoch;
    const swSeq = queueSwitchEpoch;
    try {
      const [updatedQueue, player] = await api.setQueueTracks(
        targetQueueId,
        trackIds,
        startIndex,
        true,
      );
      setState((prev) => {
        const nextQueues =
          qSeq === queueMutEpochs.get(targetQueueId)
            ? prev.queues.map((q) => (q.id === updatedQueue.id ? updatedQueue : q))
            : prev.queues;
        const shouldApplyPlayer =
          isTargetingActive && pbSeq === playbackEpoch && swSeq === queueSwitchEpoch;
        const nextPlayer = shouldApplyPlayer
          ? mergeAuthoritativePlayer(prev.player, player)
          : prev.player;
        return {
          ...prev,
          queues: nextQueues,
          player: nextPlayer,
        };
      });
      void refreshDynamicAccentIfNeeded();
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async enqueueTracks(queueId: string, trackIds: string[], mode: "next" | "last") {
    const qSeq = nextQueueMutEpoch(queueId);
    try {
      const updated = await api.enqueueTracks(queueId, trackIds, mode);
      if (qSeq === queueMutEpochs.get(queueId)) {
        setState((prev) => ({
          ...prev,
          queues: prev.queues.map((q) => (q.id === updated.id ? updated : q)),
        }));
      }
      const targetName = state.queues.find((q) => q.id === queueId)?.name ?? "Queue";
      showToast(
        mode === "next"
          ? `Playing next in ${targetName}`
          : `Added ${trackIds.length} track(s) to ${targetName}`,
      );
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async reorderQueueTrack(queueId: string, fromIndex: number, toIndex: number) {
    if (fromIndex === toIndex) return;
    const qSeq = nextQueueMutEpoch(queueId);
    try {
      const updated = await api.reorderQueueTrack(queueId, fromIndex, toIndex);
      if (qSeq !== queueMutEpochs.get(queueId)) return;
      setState((prev) => ({
        ...prev,
        queues: prev.queues.map((q) => (q.id === updated.id ? updated : q)),
        player:
          prev.player.activeQueueId === updated.id
            ? { ...prev.player, currentIndex: updated.currentIndex }
            : prev.player,
      }));
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async removeQueueTrack(queueId: string, index: number) {
    const qSeq = nextQueueMutEpoch(queueId);
    const isTargetingActive = queueId === state.player.activeQueueId;
    const pbSeq = isTargetingActive ? ++playbackEpoch : playbackEpoch;
    const swSeq = queueSwitchEpoch;
    try {
      const [updated, player] = await api.removeQueueTrack(queueId, index);
      setState((prev) => {
        const nextQueues =
          qSeq === queueMutEpochs.get(queueId)
            ? prev.queues.map((q) => (q.id === updated.id ? updated : q))
            : prev.queues;
        const shouldApplyPlayer =
          isTargetingActive && pbSeq === playbackEpoch && swSeq === queueSwitchEpoch;
        const nextPlayer = shouldApplyPlayer
          ? mergeAuthoritativePlayer(prev.player, player)
          : prev.player;
        return {
          ...prev,
          queues: nextQueues,
          player: nextPlayer,
        };
      });
      void refreshDynamicAccentIfNeeded();
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async clearQueue(queueId: string) {
    const qSeq = nextQueueMutEpoch(queueId);
    const isTargetingActive = queueId === state.player.activeQueueId;
    const pbSeq = isTargetingActive ? ++playbackEpoch : playbackEpoch;
    const swSeq = queueSwitchEpoch;
    try {
      const [updated, player] = await api.clearQueue(queueId);
      setState((prev) => {
        const nextQueues =
          qSeq === queueMutEpochs.get(queueId)
            ? prev.queues.map((q) => (q.id === updated.id ? updated : q))
            : prev.queues;
        const shouldApplyPlayer =
          isTargetingActive && pbSeq === playbackEpoch && swSeq === queueSwitchEpoch;
        const nextPlayer = shouldApplyPlayer
          ? mergeAuthoritativePlayer(prev.player, player)
          : prev.player;
        return {
          ...prev,
          queues: nextQueues,
          player: nextPlayer,
        };
      });
      void refreshDynamicAccentIfNeeded();
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  // Playback & DSP
  async playIndex(index: number) {
    const pbSeq = ++playbackEpoch;
    const swSeq = queueSwitchEpoch;
    try {
      const player = await api.playerPlayIndex(index);
      if (pbSeq !== playbackEpoch || swSeq !== queueSwitchEpoch) return;
      setState((prev) => {
        const nextPlayer = mergeAuthoritativePlayer(prev.player, player);
        return {
          ...prev,
          player: nextPlayer,
          queues: syncActiveQueueCursor(prev.queues, nextPlayer),
        };
      });
      void refreshDynamicAccentIfNeeded();
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async togglePause() {
    const pbSeq = ++playbackEpoch;
    const swSeq = queueSwitchEpoch;
    try {
      const player = await api.playerTogglePause();
      if (pbSeq !== playbackEpoch || swSeq !== queueSwitchEpoch) return;
      const trackChanged = player.currentTrackId !== state.player.currentTrackId;
      setState((prev) => {
        const nextPlayer = mergeAuthoritativePlayer(prev.player, player);
        return {
          ...prev,
          player: nextPlayer,
          queues: syncActiveQueueCursor(prev.queues, nextPlayer),
        };
      });
      if (trackChanged) {
        void refreshDynamicAccentIfNeeded();
      }
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async next() {
    const pbSeq = ++playbackEpoch;
    const swSeq = queueSwitchEpoch;
    try {
      const player = await api.playerNext();
      if (pbSeq !== playbackEpoch || swSeq !== queueSwitchEpoch) return;
      setState((prev) => {
        const nextPlayer = mergeAuthoritativePlayer(prev.player, player);
        return {
          ...prev,
          player: nextPlayer,
          queues: syncActiveQueueCursor(prev.queues, nextPlayer),
        };
      });
      void refreshDynamicAccentIfNeeded();
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async prev() {
    const pbSeq = ++playbackEpoch;
    const swSeq = queueSwitchEpoch;
    try {
      const player = await api.playerPrev();
      if (pbSeq !== playbackEpoch || swSeq !== queueSwitchEpoch) return;
      setState((prev) => {
        const nextPlayer = mergeAuthoritativePlayer(prev.player, player);
        return {
          ...prev,
          player: nextPlayer,
          queues: syncActiveQueueCursor(prev.queues, nextPlayer),
        };
      });
      void refreshDynamicAccentIfNeeded();
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async seek(positionSec: number) {
    const sSeq = ++seekEpoch;
    const pbSeq = playbackEpoch;
    const swSeq = queueSwitchEpoch;
    pendingSeekOps += 1;

    const curTrack = state.player.currentTrackId
      ? state.trackMap.get(state.player.currentTrackId)
      : undefined;
    const maxDur = Math.max(state.player.durationSec, curTrack?.durationSec ?? 0);
    const clamped = clampSeekPosition(positionSec, maxDur);

    setState((prev) => {
      const nextPlayer = { ...prev.player, positionSec: clamped };
      return {
        ...prev,
        player: nextPlayer,
        queues: syncActiveQueueCursor(prev.queues, nextPlayer),
      };
    });

    try {
      const player = await api.playerSeek(clamped);
      if (sSeq === seekEpoch && pbSeq === playbackEpoch && swSeq === queueSwitchEpoch) {
        setState((prev) => {
          const nextPlayer: PlayerState = {
            ...prev.player,
            positionSec: player.positionSec,
            durationSec: player.durationSec || prev.player.durationSec,
            isPlaying: player.isPlaying,
          };
          return {
            ...prev,
            player: nextPlayer,
            queues: syncActiveQueueCursor(prev.queues, nextPlayer),
          };
        });
      }
    } catch (err) {
      showToast(String(err), "error");
    } finally {
      pendingSeekOps = Math.max(0, pendingSeekOps - 1);
    }
  },

  async jump(deltaSec: number) {
    const sSeq = ++seekEpoch;
    const pbSeq = playbackEpoch;
    const swSeq = queueSwitchEpoch;
    pendingSeekOps += 1;

    const curTrack = state.player.currentTrackId
      ? state.trackMap.get(state.player.currentTrackId)
      : undefined;
    const maxDur = Math.max(state.player.durationSec, curTrack?.durationSec ?? 0);
    const optimistic = clampSeekPosition(playbackPositionSec + deltaSec, maxDur);

    setState((prev) => {
      const nextPlayer = { ...prev.player, positionSec: optimistic };
      return {
        ...prev,
        player: nextPlayer,
        queues: syncActiveQueueCursor(prev.queues, nextPlayer),
      };
    });

    try {
      const player = await api.playerJump(deltaSec);
      if (sSeq === seekEpoch && pbSeq === playbackEpoch && swSeq === queueSwitchEpoch) {
        setState((prev) => {
          const nextPlayer: PlayerState = {
            ...prev.player,
            positionSec: player.positionSec,
            durationSec: player.durationSec || prev.player.durationSec,
            isPlaying: player.isPlaying,
          };
          return {
            ...prev,
            player: nextPlayer,
            queues: syncActiveQueueCursor(prev.queues, nextPlayer),
          };
        });
      }
    } catch (err) {
      showToast(String(err), "error");
    } finally {
      pendingSeekOps = Math.max(0, pendingSeekOps - 1);
    }
  },

  async setVolume(volume: number) {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : state.player.volume));
    const prevVolume = state.player.volume;
    const volSeq = ++volumeEpoch;
    pendingVolumeOps += 1;

    setState((prev) => ({
      ...prev,
      lastNonZeroVolume: clamped > 0.005 ? clamped : prev.lastNonZeroVolume,
      player: { ...prev.player, volume: clamped },
    }));

    try {
      const player = await api.playerSetVolume(clamped);
      if (volSeq === volumeEpoch) {
        setState((prev) => ({
          ...prev,
          lastNonZeroVolume:
            player.volume > 0.005 ? player.volume : prev.lastNonZeroVolume,
          player: { ...prev.player, volume: player.volume },
        }));
      }
    } catch (err) {
      if (volSeq === volumeEpoch) {
        setState((prev) => ({
          ...prev,
          player: { ...prev.player, volume: prevVolume },
        }));
      }
      showToast(String(err), "error");
    } finally {
      pendingVolumeOps = Math.max(0, pendingVolumeOps - 1);
    }
  },

  async toggleMute() {
    if (state.player.volume > 0.005) {
      await playerActions.setVolume(0);
    } else {
      const restore = state.lastNonZeroVolume > 0.005 ? state.lastNonZeroVolume : 0.85;
      await playerActions.setVolume(restore);
    }
  },

  async setSpeed(speed: number) {
    const clamped = Math.max(0.5, Math.min(2.0, Number.isFinite(speed) ? speed : 1.0));
    const spSeq = ++speedEpoch;
    pendingSpeedOps += 1;

    setState((prev) => ({
      ...prev,
      player: { ...prev.player, speed: clamped },
    }));

    try {
      const player = await api.playerSetSpeed(clamped);
      if (spSeq === speedEpoch) {
        setState((prev) => ({
          ...prev,
          player: { ...prev.player, speed: player.speed },
        }));
      }
    } catch (err) {
      showToast(String(err), "error");
    } finally {
      pendingSpeedOps = Math.max(0, pendingSpeedOps - 1);
    }
  },

  async toggleShuffle() {
    const nextEnabled = !state.player.shuffle;
    const shSeq = ++shuffleEpoch;
    pendingShuffleOps += 1;

    setState((prev) => ({
      ...prev,
      player: { ...prev.player, shuffle: nextEnabled },
    }));

    try {
      const player = await api.playerSetShuffle(nextEnabled);
      if (shSeq === shuffleEpoch) {
        setState((prev) => ({
          ...prev,
          player: { ...prev.player, shuffle: player.shuffle },
        }));
      }
    } catch (err) {
      showToast(String(err), "error");
    } finally {
      pendingShuffleOps = Math.max(0, pendingShuffleOps - 1);
    }
  },

  async cycleRepeat() {
    const order: RepeatMode[] = ["off", "all", "one"];
    const idx = order.indexOf(state.player.repeatMode);
    const next = order[(idx + 1) % order.length];
    const rpSeq = ++repeatEpoch;
    pendingRepeatOps += 1;

    setState((prev) => ({
      ...prev,
      player: { ...prev.player, repeatMode: next },
    }));

    try {
      const player = await api.playerSetRepeat(next);
      if (rpSeq === repeatEpoch) {
        setState((prev) => ({
          ...prev,
          player: { ...prev.player, repeatMode: player.repeatMode },
        }));
      }
    } catch (err) {
      showToast(String(err), "error");
    } finally {
      pendingRepeatOps = Math.max(0, pendingRepeatOps - 1);
    }
  },

  async setAbLoop(pointA: number | null, pointB: number | null) {
    const abSeq = ++abLoopEpoch;
    pendingAbLoopOps += 1;

    setState((prev) => ({
      ...prev,
      player: { ...prev.player, loopA: pointA, loopB: pointB },
    }));

    try {
      const player = await api.playerSetAbLoop(pointA, pointB);
      if (abSeq === abLoopEpoch) {
        setState((prev) => ({
          ...prev,
          player: { ...prev.player, loopA: player.loopA, loopB: player.loopB },
        }));
      }
    } catch (err) {
      showToast(String(err), "error");
    } finally {
      pendingAbLoopOps = Math.max(0, pendingAbLoopOps - 1);
    }
  },

  async setEq(config: EqConfig) {
    setState({ eq: config });
    try {
      await api.playerSetEq(config);
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async setSleepTimer(minutes: number | null, stopAfterTrack: boolean) {
    const slSeq = ++sleepEpoch;
    pendingSleepOps += 1;
    try {
      const player = await api.playerSetSleepTimer(minutes, stopAfterTrack);
      if (slSeq === sleepEpoch) {
        setState((prev) => ({
          ...prev,
          player: {
            ...prev.player,
            sleepTimerRemainingSec: player.sleepTimerRemainingSec,
            sleepAfterTrack: player.sleepAfterTrack,
          },
        }));
      }
      if (stopAfterTrack) {
        showToast("Sleep timer: Stop after current track");
      } else if (minutes) {
        showToast(`Sleep timer set for ${minutes} min`);
      } else {
        showToast("Sleep timer cancelled");
      }
    } catch (err) {
      showToast(String(err), "error");
    } finally {
      pendingSleepOps = Math.max(0, pendingSleepOps - 1);
    }
  },

  // Playlists & Tags
  async createPlaylist(name: string): Promise<Playlist | null> {
    try {
      const pl = await api.createPlaylist(name);
      setState((prev) => ({
        ...prev,
        playlists: prev.playlists.some((p) => p.id === pl.id)
          ? prev.playlists
          : [...prev.playlists, pl],
        activeNav: `playlist:${pl.id}`,
      }));
      showToast(`Created playlist "${pl.name}"`);
      return pl;
    } catch (err) {
      showToast(String(err), "error");
      return null;
    }
  },

  async renamePlaylist(id: string, name: string) {
    try {
      await api.renamePlaylist(id, name);
      const trimmed = name.trim();
      setState((prev) => ({
        ...prev,
        playlists: prev.playlists.map((p) => (p.id === id ? { ...p, name: trimmed } : p)),
      }));
      showToast("Playlist renamed");
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async deletePlaylist(id: string) {
    try {
      await api.deletePlaylist(id);
      setState((prev) => ({
        ...prev,
        playlists: prev.playlists.filter((p) => p.id !== id),
        activeNav: prev.activeNav === `playlist:${id}` ? "songs" : prev.activeNav,
      }));
      showToast("Playlist deleted");
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async addToPlaylist(playlistId: string, trackIds: string[]) {
    try {
      await api.addToPlaylist(playlistId, trackIds);
      setState((prev) => ({
        ...prev,
        playlists: prev.playlists.map((p) => {
          if (p.id !== playlistId) return p;
          const merged = Array.from(new Set([...p.trackIds, ...trackIds]));
          return { ...p, trackIds: merged };
        }),
      }));
      const plName = state.playlists.find((p) => p.id === playlistId)?.name ?? "Playlist";
      showToast(`Added to ${plName}`);
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async removeFromPlaylist(playlistId: string, trackId: string) {
    try {
      await api.removeFromPlaylist(playlistId, trackId);
      setState((prev) => ({
        ...prev,
        playlists: prev.playlists.map((p) =>
          p.id === playlistId
            ? { ...p, trackIds: p.trackIds.filter((id) => id !== trackId) }
            : p,
        ),
      }));
    } catch (err) {
      showToast(String(err), "error");
    }
  },

  async updateTrackTags(payload: TagUpdatePayload) {
    const oldTrack = state.tracks.find((t) => t.id === payload.trackId);
    const oldCoverUrl = coverSrc(oldTrack?.coverPath);
    try {
      const updated = await api.updateTrackTags(payload);
      setState((prev) => ({
        ...prev,
        tracks: prev.tracks.map((t) => (t.id === updated.id ? updated : t)),
      }));
      if (oldCoverUrl) invalidateAccentCache(oldCoverUrl);
      const newCoverUrl = coverSrc(updated.coverPath);
      if (newCoverUrl) invalidateAccentCache(newCoverUrl);
      lastAccentCoverKey = "";
      void refreshDynamicAccentIfNeeded(true);
      showToast(`Saved tags for "${updated.title}"`);
      return updated;
    } catch (err) {
      showToast(String(err), "error");
      throw err;
    }
  },

  markTrackHasLyrics(trackId: string, hasLyrics: boolean) {
    setState((prev) => ({
      ...prev,
      tracks: prev.tracks.map((t) => (t.id === trackId ? { ...t, hasLyrics } : t)),
    }));
  },
};

export function subscribeSpectrum(cb: (bars: number[]) => void): () => void {
  spectrumListeners.add(cb);
  cb(latestSpectrum);
  return () => {
    spectrumListeners.delete(cb);
  };
}

export function getStoreSnapshot(): StoreState {
  return state;
}

export function getPlaybackPositionSec(): number {
  return playbackPositionSec;
}

export function subscribePlaybackPosition(cb: (posSec: number) => void): () => void {
  positionValueListeners.add(cb);
  cb(playbackPositionSec);
  return () => {
    positionValueListeners.delete(cb);
  };
}

export function usePlaybackPosition(): number {
  return useSyncExternalStore(
    (cb) => {
      positionListeners.add(cb);
      return () => positionListeners.delete(cb);
    },
    () => playbackPositionSec,
  );
}

export function useTrackMap(): Map<string, Track> {
  return usePlayerStore((s) => s.trackMap);
}

export function usePlayerStore<T>(selector: (s: StoreState) => T): T {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => selector(state),
  );
}
