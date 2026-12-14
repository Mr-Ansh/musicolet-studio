import {
  ArrowLeft,
  ChevronRight,
  Disc3,
  Folder,
  FolderOpen,
  FolderPlus,
  Heart,
  Home,
  ListMusic,
  ListPlus,
  MoreHorizontal,
  Music2,
  Pause,
  Play,
  RefreshCw,
  SearchX,
  Shuffle,
  Sliders,
  Sparkles,
  Tag,
  Trash2,
} from "lucide-react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { coverSrc } from "../api";
import {
  getStoreSnapshot,
  playerActions,
  usePlayerStore,
  useTrackMap,
} from "../store/usePlayerStore";
import type { SortDir, SortKey, Track } from "../types";
import { formatTime } from "../utils/format";
import {
  folderPathKey,
  getFolderBaseName,
  getRelativePathSegments,
  isPathUnderFolder,
  joinPathChild,
  normalizeFolderPath,
} from "../utils/path";
import { CollageCover, CoverArt } from "./CoverArt";
import { PlayingBars } from "./PlayingBars";

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

const LOSSLESS_FORMATS = new Set([
  "FLAC",
  "ALAC",
  "WAV",
  "AIFF",
  "AIF",
  "APE",
  "WV",
  "DSD",
  "DFF",
  "DSF",
  "PCM",
]);

function isLosslessFormat(format: string | null | undefined): boolean {
  if (!format) return false;
  return LOSSLESS_FORMATS.has(format.trim().toUpperCase());
}

function formatSampleRate(sampleRate: number | null | undefined): string | null {
  if (!sampleRate || !Number.isFinite(sampleRate) || sampleRate <= 0) return null;
  const khz = sampleRate / 1000;
  return `${Number.isInteger(khz) ? khz.toFixed(0) : khz.toFixed(1)} kHz`;
}

function formatHumanDuration(totalSec: number): string {
  if (!Number.isFinite(totalSec) || totalSec <= 0) return "0 min";
  const mins = Math.round(totalSec / 60);
  if (mins < 1) return `${Math.max(1, Math.round(totalSec))} sec`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs > 0) {
    return remMins > 0 ? `${hrs} hr ${remMins} min` : `${hrs} hr`;
  }
  return `${mins} min`;
}

// Cross-platform folder path helpers live in ../utils/path

function getArtistName(t: Track): string {
  return t.artist.trim() || "Unknown Artist";
}

function getAlbumArtistName(t: Track): string {
  return (t.albumArtist || t.artist).trim() || "Unknown Artist";
}

function getAlbumName(t: Track): string {
  return t.album.trim() || "Unknown Album";
}

function getAlbumKey(t: Track): string {
  return `${getAlbumName(t)}|||${getAlbumArtistName(t)}`;
}

function sortTracks(list: Track[], sortKey: SortKey, sortDir: SortDir): Track[] {
  const dir = sortDir === "asc" ? 1 : -1;
  return [...list].sort((a, b) => {
    let cmp = 0;
    if (sortKey === "title") {
      cmp = collator.compare(a.title, b.title);
    } else if (sortKey === "artist") {
      cmp =
        collator.compare(getArtistName(a), getArtistName(b)) ||
        collator.compare(getAlbumName(a), getAlbumName(b)) ||
        (a.trackNumber ?? 9999) - (b.trackNumber ?? 9999) ||
        collator.compare(a.title, b.title);
    } else if (sortKey === "album") {
      cmp =
        collator.compare(getAlbumName(a), getAlbumName(b)) ||
        (a.trackNumber ?? 9999) - (b.trackNumber ?? 9999) ||
        collator.compare(a.title, b.title);
    } else if (sortKey === "duration") {
      cmp = a.durationSec - b.durationSec || collator.compare(a.title, b.title);
    } else if (sortKey === "addedAt") {
      cmp = a.addedAt - b.addedAt || collator.compare(a.title, b.title);
    } else if (sortKey === "playCount") {
      cmp = a.playCount - b.playCount || collator.compare(a.title, b.title);
    }
    return cmp * dir;
  });
}

function filterBySearch(list: Track[], q: string): Track[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return list;
  return list.filter(
    (t) =>
      t.title.toLowerCase().includes(needle) ||
      t.artist.toLowerCase().includes(needle) ||
      t.album.toLowerCase().includes(needle) ||
      t.albumArtist.toLowerCase().includes(needle) ||
      t.genre.toLowerCase().includes(needle) ||
      t.fileName.toLowerCase().includes(needle) ||
      t.format.toLowerCase().includes(needle),
  );
}

function QualityBadge({ tracks }: { tracks: Track[] }) {
  const losslessTracks = tracks.filter((t) => isLosslessFormat(t.format));
  if (losslessTracks.length === 0) {
    const firstFmt = tracks[0]?.format?.trim().toUpperCase();
    if (!firstFmt) return null;
    return (
      <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[10px] font-semibold tracking-wider text-[var(--text-secondary)]">
        {firstFmt}
      </span>
    );
  }
  let maxDepth = 0;
  let maxSr = 0;
  for (const t of losslessTracks) {
    if ((t.bitDepth ?? 0) > maxDepth) maxDepth = t.bitDepth ?? 0;
    if ((t.sampleRate ?? 0) > maxSr) maxSr = t.sampleRate ?? 0;
  }
  const hasHiRes = maxSr > 48000 || maxDepth > 16;
  const parts: string[] = [];
  if (maxDepth > 0) parts.push(`${maxDepth}-bit`);
  const srLabel = formatSampleRate(maxSr);
  if (srLabel) parts.push(srLabel);
  const specText = parts.length > 0 ? `${parts.join(" / ")} ` : "";
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[rgba(var(--accent-rgb),0.12)] border border-[rgba(var(--accent-rgb),0.26)] text-[10px] font-bold tracking-[0.06em] uppercase text-[var(--accent)] tabular-nums">
      <Sparkles size={10} />
      {specText}
      {hasHiRes ? "Hi-Res Lossless" : "Lossless"}
    </span>
  );
}

function EmptyViewState({
  icon,
  title,
  description,
  actionLabel,
  onAction,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 backdrop-blur-xl py-14 px-6 text-center shadow-[var(--shadow-card)]">
      <div className="w-12 h-12 rounded-2xl bg-[rgba(var(--accent-rgb),0.12)] border border-[rgba(var(--accent-rgb),0.22)] text-[var(--accent)] flex items-center justify-center mx-auto mb-3.5">
        {icon}
      </div>
      <div className="text-[15px] font-semibold text-[var(--text-primary)]">{title}</div>
      <p className="text-xs text-[var(--text-secondary)] max-w-sm mx-auto mt-1.5 leading-relaxed">
        {description}
      </p>
      {actionLabel && onAction && (
        <button
          type="button"
          onClick={onAction}
          className="mt-4 inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold text-[var(--accent-on)] bg-[var(--accent)] hover:opacity-90 shadow-[0_6px_18px_rgba(var(--accent-rgb),0.32)] transition"
        >
          {actionLabel}
        </button>
      )}
    </div>
  );
}

interface TrackTableProps {
  tracks: Track[];
  playlistIdToRemove?: string;
  showTrackNumbers?: boolean;
  emptyTitle?: string;
  emptyDescription?: string;
  onArtistClick?: (artist: string) => void;
  onAlbumClick?: (albumKey: string) => void;
}

function TrackTable({
  tracks,
  playlistIdToRemove,
  showTrackNumbers = false,
  emptyTitle,
  emptyDescription,
  onArtistClick,
  onAlbumClick,
}: TrackTableProps) {
  const currentTrackId = usePlayerStore((s) => s.player.currentTrackId);
  const isPlaying = usePlayerStore((s) => s.player.isPlaying);
  const searchQuery = usePlayerStore((s) => s.searchQuery);
  const orderedIds = useMemo(() => tracks.map((t) => t.id), [tracks]);
  const tableWrapRef = useRef<HTMLDivElement>(null);
  const [scrollElement, setScrollElement] = useState<HTMLElement | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);

  useLayoutEffect(() => {
    const wrap = tableWrapRef.current;
    if (!wrap) return;
    const mainEl = wrap.closest("main") as HTMLElement | null;
    if (!mainEl) return;
    setScrollElement(mainEl);

    const updateMargin = () => {
      const mRect = mainEl.getBoundingClientRect();
      const wRect = wrap.getBoundingClientRect();
      const next = Math.max(0, Math.round(wRect.top - mRect.top + mainEl.scrollTop));
      setScrollMargin((prev) => (Math.abs(prev - next) >= 1 ? next : prev));
    };

    updateMargin();
    const ro = new ResizeObserver(updateMargin);
    ro.observe(mainEl);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [tracks.length]);

  const rowVirtualizer = useVirtualizer({
    count: tracks.length,
    getScrollElement: () => scrollElement,
    estimateSize: () => 58,
    overscan: 10,
    scrollMargin,
    getItemKey: (idx) => tracks[idx]?.id ?? idx,
  });

  if (tracks.length === 0) {
    if (searchQuery.trim()) {
      return (
        <EmptyViewState
          icon={<SearchX size={20} />}
          title="No matching songs"
          description={`Nothing matched "${searchQuery.trim()}". Try a different title, artist, album, or format.`}
          actionLabel="Clear Search"
          onAction={() => playerActions.setSearchQuery("")}
        />
      );
    }
    return (
      <EmptyViewState
        icon={<Music2 size={20} />}
        title={emptyTitle ?? "No songs here yet"}
        description={emptyDescription ?? "Songs matching this view will show up here."}
      />
    );
  }

  const narrowGridCols = playlistIdToRemove
    ? "grid-cols-[32px_minmax(0,2.1fr)_minmax(0,1fr)_44px_82px]"
    : "grid-cols-[32px_minmax(0,2.4fr)_minmax(0,1fr)_44px_56px]";

  return (
    <div className="@container rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] backdrop-blur-xl overflow-hidden shadow-[var(--shadow-card)]">
      <div
        className={`grid ${narrowGridCols} @[680px]:grid-cols-[40px_minmax(0,2.2fr)_minmax(0,1.15fr)_minmax(0,1.15fr)_56px_92px] gap-2 @[680px]:gap-3 px-3 @[680px]:px-4 py-2.5 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)] border-b border-[var(--border-subtle)]`}
      >
        <span className="text-center">#</span>
        <span>Song</span>
        <span>Artist</span>
        <span className="hidden @[680px]:block">Album</span>
        <span className="text-right">Time</span>
        <span className="text-right"></span>
      </div>

      <div ref={tableWrapRef} className="p-1.5">
        <div
          style={{
            height: `${rowVirtualizer.getTotalSize()}px`,
            width: "100%",
            position: "relative",
          }}
        >
          {rowVirtualizer.getVirtualItems().map((vRow) => {
            const idx = vRow.index;
            const track = tracks[idx];
            if (!track) return null;
            const isCurrent = track.id === currentTrackId;
            const lossless = isLosslessFormat(track.format);
            const srLabel = formatSampleRate(track.sampleRate);
            const artistName = getArtistName(track);
            const albumName = getAlbumName(track);
            const displayNum = showTrackNumbers ? (track.trackNumber ?? idx + 1) : idx + 1;

            return (
              <div
                key={vRow.key}
                data-index={idx}
                ref={rowVirtualizer.measureElement}
                className="pb-0.5"
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  transform: `translateY(${vRow.start - rowVirtualizer.options.scrollMargin}px)`,
                }}
              >
                <div
                  onDoubleClick={() => void playerActions.playTrackList(orderedIds, idx)}
              onContextMenu={(e) => {
                e.preventDefault();
                playerActions.setContextMenu({
                  x: e.clientX,
                  y: e.clientY,
                  track,
                  contextTrackIds: orderedIds,
                  contextIndex: idx,
                });
              }}
              className={`group grid ${narrowGridCols} @[680px]:grid-cols-[40px_minmax(0,2.2fr)_minmax(0,1.15fr)_minmax(0,1.15fr)_56px_92px] gap-2 @[680px]:gap-3 items-center px-2 @[680px]:px-2.5 py-2 rounded-xl text-[13px] transition-colors ${
                isCurrent
                  ? "bg-[rgba(var(--accent-rgb),0.14)] shadow-[inset_0_0_0_1px_rgba(var(--accent-rgb),0.24)]"
                  : "hover:bg-[var(--bg-hover)]"
              }`}
            >
              {/* Index / Play-Pause */}
              <div className="flex items-center justify-center">
                <button
                  type="button"
                  onClick={() => {
                    if (isCurrent) {
                      void playerActions.togglePause();
                    } else {
                      void playerActions.playTrackList(orderedIds, idx);
                    }
                  }}
                  className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--accent-on)] hover:bg-[var(--accent)] transition"
                  title={isCurrent && isPlaying ? "Pause" : "Play"}
                >
                  {isCurrent ? (
                    <>
                      <PlayingBars
                        paused={!isPlaying}
                        className="h-3.5 text-[var(--accent)] group-hover:hidden"
                      />
                      <span className="hidden group-hover:flex items-center justify-center">
                        {isPlaying ? (
                          <Pause size={13} fill="currentColor" />
                        ) : (
                          <Play size={13} fill="currentColor" className="ml-0.5" />
                        )}
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="text-xs tabular-nums text-[var(--text-muted)] group-hover:hidden">
                        {displayNum}
                      </span>
                      <Play
                        size={13}
                        fill="currentColor"
                        className="hidden group-hover:block ml-0.5"
                      />
                    </>
                  )}
                </button>
              </div>

              {/* Cover + Title + Quality Pills */}
              <div className="flex items-center gap-2.5 @[680px]:gap-3 min-w-0 overflow-hidden">
                <CoverArt
                  coverPath={track.coverPath}
                  alt={track.title}
                  className="w-9 h-9 @[680px]:w-10 @[680px]:h-10 rounded-lg shadow-sm"
                  iconSize={16}
                />
                <div className="min-w-0 flex-1 overflow-hidden">
                  <div
                    className={`font-semibold truncate ${
                      isCurrent ? "text-[var(--accent)]" : "text-[var(--text-primary)]"
                    }`}
                  >
                    {track.title || track.fileName}
                  </div>
                  <div className="flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)] mt-0.5 min-w-0 overflow-hidden whitespace-nowrap">
                    <span
                      className={`shrink-0 px-1.5 py-px rounded font-semibold uppercase tracking-wider ${
                        lossless
                          ? "bg-[rgba(var(--accent-rgb),0.12)] text-[var(--accent)]"
                          : "bg-[var(--bg-elevated)] text-[var(--text-secondary)]"
                      }`}
                    >
                      {track.format || "AUDIO"}
                    </span>
                    {lossless && srLabel ? (
                      <span className="shrink-0 tabular-nums">{srLabel}</span>
                    ) : (
                      track.bitrateKbps && (
                        <span className="shrink-0 tabular-nums">{track.bitrateKbps} kbps</span>
                      )
                    )}
                    {track.hasLyrics && (
                      <span className="shrink-0 px-1.5 py-px rounded bg-[rgba(var(--accent-rgb),0.14)] text-[var(--accent)] text-[9px] font-bold tracking-wider">
                        LYRICS
                      </span>
                    )}
                    <span className="@[680px]:hidden truncate min-w-0 opacity-80">· {albumName}</span>
                  </div>
                </div>
              </div>

              {/* Artist */}
              <div className="min-w-0">
                <button
                  type="button"
                  onClick={() => onArtistClick?.(artistName)}
                  className="text-left text-[var(--text-secondary)] hover:text-[var(--accent)] truncate max-w-full transition"
                >
                  {artistName}
                </button>
              </div>

              {/* Album (visible on >= 680px container) */}
              <div className="min-w-0 hidden @[680px]:block">
                <button
                  type="button"
                  onClick={() => onAlbumClick?.(getAlbumKey(track))}
                  className="text-left text-[var(--text-secondary)] hover:text-[var(--accent)] truncate max-w-full transition"
                >
                  {albumName}
                </button>
              </div>

              {/* Duration */}
              <div className="text-right tabular-nums text-xs text-[var(--text-secondary)]">
                {formatTime(track.durationSec)}
              </div>

              {/* Row Actions */}
              <div className="flex items-center justify-end gap-0.5">
                <button
                  type="button"
                  onClick={() => void playerActions.toggleFavorite(track.id)}
                  className={`p-1.5 rounded-full transition ${
                    track.isFavorite
                      ? "text-rose-500 hover:scale-110"
                      : "text-[var(--text-muted)] opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:text-[var(--text-primary)]"
                  }`}
                  title={track.isFavorite ? "Remove Favorite" : "Add to Favorites"}
                >
                  <Heart size={14} fill={track.isFavorite ? "currentColor" : "none"} />
                </button>
                {playlistIdToRemove && (
                  <button
                    type="button"
                    onClick={() =>
                      void playerActions.removeFromPlaylist(playlistIdToRemove, track.id)
                    }
                    className="p-1.5 rounded-full text-[var(--text-muted)] hover:text-rose-400 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition"
                    title="Remove from Playlist"
                  >
                    <Trash2 size={14} />
                  </button>
                )}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    const rect = e.currentTarget.getBoundingClientRect();
                    playerActions.setContextMenu({
                      x: rect.right - 246,
                      y: rect.bottom + 6,
                      track,
                      contextTrackIds: orderedIds,
                      contextIndex: idx,
                    });
                  }}
                  className="p-1.5 rounded-full text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-active)] transition"
                  title="Track Actions"
                >
                  <MoreHorizontal size={15} />
                </button>
              </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function LibraryView() {
  const activeNav = usePlayerStore((s) => s.activeNav);
  const tracks = usePlayerStore((s) => s.tracks);
  const folders = usePlayerStore((s) => s.folders);
  const playlists = usePlayerStore((s) => s.playlists);
  const searchQuery = usePlayerStore((s) => s.searchQuery);
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const trackMap = useTrackMap();
  const sortKey = usePlayerStore((s) => s.sortKey);
  const sortDir = usePlayerStore((s) => s.sortDir);
  const activeQueueId = usePlayerStore((s) => s.player.activeQueueId);
  const currentTrackId = usePlayerStore((s) => s.player.currentTrackId);
  const scanProgress = usePlayerStore((s) => s.scanProgress);

  const [selectedAlbumKey, setSelectedAlbumKey] = useState<string | null>(null);
  const [selectedArtist, setSelectedArtist] = useState<string | null>(null);
  const [selectedGenre, setSelectedGenre] = useState<string | null>(null);
  const [currentFolderPath, setCurrentFolderPath] = useState<string | null>(null);

  const pendingTargetRef = useRef<{ nav: string; album?: string; artist?: string } | null>(null);
  const viewAnchorRef = useRef<HTMLDivElement>(null);

  const scrollMainToTop = () => {
    const main = viewAnchorRef.current?.closest("main");
    if (main) {
      main.scrollTop = 0;
    }
  };

  useEffect(() => {
    const pending = pendingTargetRef.current;
    if (pending && pending.nav === activeNav) {
      pendingTargetRef.current = null;
      setSelectedAlbumKey(pending.album ?? null);
      setSelectedArtist(pending.artist ?? null);
      setSelectedGenre(null);
      setCurrentFolderPath(null);
      scrollMainToTop();
      return;
    }
    setSelectedAlbumKey(null);
    setSelectedArtist(null);
    setSelectedGenre(null);
    setCurrentFolderPath(null);
    scrollMainToTop();
  }, [activeNav]);

  useEffect(() => {
    scrollMainToTop();
  }, [selectedAlbumKey, selectedArtist, selectedGenre, currentFolderPath]);

  useEffect(() => {
    const onReset = () => {
      if (pendingTargetRef.current) return;
      setSelectedAlbumKey(null);
      setSelectedArtist(null);
      setSelectedGenre(null);
      setCurrentFolderPath(null);
      scrollMainToTop();
    };
    const onNavAlbum = (ev: Event) => {
      const albumKey = (ev as CustomEvent<string>).detail;
      if (!albumKey) return;
      if (getStoreSnapshot().activeNav === "albums") {
        pendingTargetRef.current = null;
        setSelectedAlbumKey(albumKey);
        setSelectedArtist(null);
        setSelectedGenre(null);
        scrollMainToTop();
      } else {
        pendingTargetRef.current = { nav: "albums", album: albumKey };
      }
    };
    const onNavArtist = (ev: Event) => {
      const artist = (ev as CustomEvent<string>).detail;
      if (!artist) return;
      if (getStoreSnapshot().activeNav === "artists") {
        pendingTargetRef.current = null;
        setSelectedArtist(artist);
        setSelectedAlbumKey(null);
        setSelectedGenre(null);
        scrollMainToTop();
      } else {
        pendingTargetRef.current = { nav: "artists", artist };
      }
    };
    window.addEventListener("musicolet:reset-drilldown", onReset);
    window.addEventListener("musicolet:navigate-album", onNavAlbum);
    window.addEventListener("musicolet:navigate-artist", onNavArtist);
    return () => {
      window.removeEventListener("musicolet:reset-drilldown", onReset);
      window.removeEventListener("musicolet:navigate-album", onNavAlbum);
      window.removeEventListener("musicolet:navigate-artist", onNavArtist);
    };
  }, []);

  // Validate currentFolderPath when folders change (e.g. root folder removed)
  useEffect(() => {
    if (!currentFolderPath) return;
    const stillValid = folders.some((r) => isPathUnderFolder(currentFolderPath, r));
    if (!stillValid) {
      setCurrentFolderPath(null);
    }
  }, [folders, currentFolderPath]);

  const jumpToArtist = (artist: string) => {
    const normalized = artist.trim() || "Unknown Artist";
    if (activeNav === "artists") {
      setSelectedArtist(normalized);
      return;
    }
    pendingTargetRef.current = { nav: "artists", artist: normalized };
    playerActions.setActiveNav("artists");
  };

  const jumpToAlbum = (albumKey: string) => {
    if (activeNav === "albums") {
      setSelectedAlbumKey(albumKey);
      return;
    }
    pendingTargetRef.current = { nav: "albums", album: albumKey };
    playerActions.setActiveNav("albums");
  };

  const playShuffled = (list: Track[]) => {
    if (list.length === 0) return;
    const ids = list.map((t) => t.id);
    const startIdx = Math.floor(Math.random() * ids.length);
    void (async () => {
      await playerActions.playTrackList(ids, startIdx);
      const snap = getStoreSnapshot();
      if (!snap.player.shuffle) {
        await playerActions.toggleShuffle();
      }
    })();
  };

  const folderViewData = useMemo(() => {
    if (activeNav !== "folders" || tracks.length === 0) return null;

    const seenRoots = new Set<string>();
    const normalizedRoots: string[] = [];
    for (const r of folders) {
      const n = normalizeFolderPath(r);
      const key = folderPathKey(n);
      if (n && !seenRoots.has(key)) {
        seenRoots.add(key);
        normalizedRoots.push(n);
      }
    }

    const validCurrent =
      currentFolderPath && normalizedRoots.some((r) => isPathUnderFolder(currentFolderPath, r))
        ? normalizeFolderPath(currentFolderPath)
        : null;

    const activeRoot =
      validCurrent ?? (normalizedRoots.length === 1 ? normalizedRoots[0] : null);

    const needle = deferredSearchQuery.trim().toLowerCase();
    const hasSearch = Boolean(needle);

    interface FolderEntry {
      path: string;
      name: string;
      tracks: Track[];
      covers: (string | null)[];
    }

    let childFolders: FolderEntry[] = [];
    const directTracks: Track[] = [];
    let subtreeTracks: Track[] = [];

    if (!activeRoot) {
      childFolders = normalizedRoots
        .map((root) => {
          const folderTracks = tracks.filter((t) => isPathUnderFolder(t.folderPath, root));
          const matching = hasSearch
            ? filterBySearch(folderTracks, deferredSearchQuery)
            : folderTracks;
          return {
            path: root,
            name: getFolderBaseName(root),
            tracks: matching,
            covers: matching.map((t) => t.coverPath).filter(Boolean),
          };
        })
        .filter(
          (cf) =>
            !hasSearch || cf.tracks.length > 0 || cf.name.toLowerCase().includes(needle),
        )
        .sort((a, b) => collator.compare(a.name, b.name));
      subtreeTracks = tracks;
    } else {
      const folderMap = new Map<string, FolderEntry>();
      const activeKey = folderPathKey(activeRoot);

      for (const t of tracks) {
        const tf = normalizeFolderPath(t.folderPath);
        if (!isPathUnderFolder(tf, activeRoot)) continue;
        subtreeTracks.push(t);

        if (folderPathKey(tf) === activeKey) {
          directTracks.push(t);
        } else {
          const relSegs = getRelativePathSegments(tf, activeRoot);
          const firstSeg = relSegs[0];
          if (firstSeg) {
            const childPath = joinPathChild(activeRoot, firstSeg);
            const key = folderPathKey(childPath);
            let entry = folderMap.get(key);
            if (!entry) {
              entry = { path: childPath, name: firstSeg, tracks: [], covers: [] };
              folderMap.set(key, entry);
            }
            entry.tracks.push(t);
            if (t.coverPath) entry.covers.push(t.coverPath);
          }
        }
      }

      childFolders = Array.from(folderMap.values())
        .map((cf) => {
          const matching = hasSearch
            ? filterBySearch(cf.tracks, deferredSearchQuery)
            : cf.tracks;
          return {
            ...cf,
            tracks: matching,
            covers: matching.map((t) => t.coverPath).filter(Boolean),
          };
        })
        .filter(
          (cf) =>
            !hasSearch || cf.tracks.length > 0 || cf.name.toLowerCase().includes(needle),
        )
        .sort((a, b) => collator.compare(a.name, b.name));
    }

    const filteredDirect = sortTracks(
      filterBySearch(directTracks, deferredSearchQuery),
      sortKey,
      sortDir,
    );
    const filteredSubtree = sortTracks(
      filterBySearch(subtreeTracks, deferredSearchQuery),
      sortKey,
      sortDir,
    );

    const breadcrumbs: { label: string; path: string | null }[] = [];
    if (normalizedRoots.length > 1) {
      breadcrumbs.push({ label: "All Folders", path: null });
    }
    if (activeRoot) {
      const matchedRoot =
        normalizedRoots.find((r) => isPathUnderFolder(activeRoot, r)) ?? activeRoot;
      breadcrumbs.push({ label: getFolderBaseName(matchedRoot), path: matchedRoot });
      if (folderPathKey(activeRoot) !== folderPathKey(matchedRoot)) {
        const relSegs = getRelativePathSegments(activeRoot, matchedRoot);
        let acc = matchedRoot;
        for (const seg of relSegs) {
          acc = joinPathChild(acc, seg);
          breadcrumbs.push({ label: seg, path: acc });
        }
      }
    }

    const canGoUp = breadcrumbs.length > 1;
    const parentBreadcrumb = canGoUp ? breadcrumbs[breadcrumbs.length - 2] : null;
    const folderSubtreeDur = filteredSubtree.reduce((s, t) => s + t.durationSec, 0);

    return {
      hasSearch,
      childFolders,
      filteredDirect,
      filteredSubtree,
      breadcrumbs,
      canGoUp,
      parentBreadcrumb,
      folderSubtreeDur,
    };
  }, [activeNav, tracks, folders, currentFolderPath, deferredSearchQuery, sortKey, sortDir]);

  const albumGroupsMap = useMemo(() => {
    const map = new Map<
      string,
      {
        key: string;
        album: string;
        artist: string;
        coverPath: string | null;
        year: number | null;
        genre: string;
        tracks: Track[];
        latestAddedAt: number;
        totalPlays: number;
        totalDuration: number;
      }
    >();
    for (const t of tracks) {
      const albumName = getAlbumName(t);
      const aa = getAlbumArtistName(t);
      const key = `${albumName}|||${aa}`;
      const existing = map.get(key);
      if (existing) {
        existing.tracks.push(t);
        if (!existing.coverPath && t.coverPath) existing.coverPath = t.coverPath;
        if (!existing.year && t.year) existing.year = t.year;
        if (!existing.genre && t.genre) existing.genre = t.genre;
        if (t.addedAt > existing.latestAddedAt) existing.latestAddedAt = t.addedAt;
        existing.totalPlays += t.playCount;
        existing.totalDuration += t.durationSec;
      } else {
        map.set(key, {
          key,
          album: albumName,
          artist: aa,
          coverPath: t.coverPath,
          year: t.year,
          genre: t.genre,
          tracks: [t],
          latestAddedAt: t.addedAt,
          totalPlays: t.playCount,
          totalDuration: t.durationSec,
        });
      }
    }
    return map;
  }, [tracks]);

  const albumViewData = useMemo(() => {
    if (activeNav !== "albums" || tracks.length === 0) return null;
    if (selectedAlbumKey && albumGroupsMap.has(selectedAlbumKey)) {
      const grp = albumGroupsMap.get(selectedAlbumKey)!;
      const ordered = [...grp.tracks].sort(
        (a, b) =>
          (a.discNumber ?? 1) - (b.discNumber ?? 1) ||
          (a.trackNumber ?? 9999) - (b.trackNumber ?? 9999) ||
          collator.compare(a.title, b.title),
      );
      const filteredAlbumTracks = filterBySearch(ordered, deferredSearchQuery);
      const discMap = new Map<number, Track[]>();
      for (const t of filteredAlbumTracks) {
        const disc = Math.max(1, t.discNumber ?? 1);
        const list = discMap.get(disc);
        if (list) list.push(t);
        else discMap.set(disc, [t]);
      }
      const discSections = Array.from(discMap.entries())
        .sort(([a], [b]) => a - b)
        .map(([discNumber, discTracks]) => ({ discNumber, tracks: discTracks }));
      const totalDur = ordered.reduce((s, t) => s + t.durationSec, 0);
      const heroUrl = coverSrc(grp.coverPath);
      return {
        detail: { grp, ordered, filteredAlbumTracks, discSections, totalDur, heroUrl },
        albums: [] as (typeof grp)[],
      };
    }

    const q = deferredSearchQuery.trim().toLowerCase();
    const dir = sortDir === "asc" ? 1 : -1;
    const albums = Array.from(albumGroupsMap.values())
      .filter(
        (a) =>
          !q ||
          a.album.toLowerCase().includes(q) ||
          a.artist.toLowerCase().includes(q) ||
          a.genre.toLowerCase().includes(q),
      )
      .sort((a, b) => {
        let cmp = 0;
        if (sortKey === "artist") {
          cmp = collator.compare(a.artist, b.artist) || collator.compare(a.album, b.album);
        } else if (sortKey === "addedAt") {
          cmp = a.latestAddedAt - b.latestAddedAt || collator.compare(a.album, b.album);
        } else if (sortKey === "playCount") {
          cmp = a.totalPlays - b.totalPlays || collator.compare(a.album, b.album);
        } else if (sortKey === "duration") {
          cmp = a.totalDuration - b.totalDuration || collator.compare(a.album, b.album);
        } else {
          cmp = collator.compare(a.album, b.album);
        }
        return cmp * dir;
      });
    return { detail: null, albums };
  }, [activeNav, tracks.length, albumGroupsMap, selectedAlbumKey, deferredSearchQuery, sortKey, sortDir]);

  const artistMap = useMemo(() => {
    const map = new Map<string, Track[]>();
    for (const t of tracks) {
      const name = getArtistName(t);
      const list = map.get(name);
      if (list) list.push(t);
      else map.set(name, [t]);
    }
    return map;
  }, [tracks]);

  const artistViewData = useMemo(() => {
    if (activeNav !== "artists" || tracks.length === 0) return null;
    if (selectedArtist && artistMap.has(selectedArtist)) {
      const rawArtistTracks = artistMap.get(selectedArtist)!;
      const artistTracks = sortTracks(
        filterBySearch(rawArtistTracks, deferredSearchQuery),
        sortKey,
        sortDir,
      );
      const artistAlbumsMap = new Map<
        string,
        { key: string; album: string; coverPath: string | null; year: number | null; tracks: Track[] }
      >();
      for (const t of rawArtistTracks) {
        const key = getAlbumKey(t);
        const existing = artistAlbumsMap.get(key);
        if (existing) {
          existing.tracks.push(t);
          if (!existing.coverPath && t.coverPath) existing.coverPath = t.coverPath;
          if (!existing.year && t.year) existing.year = t.year;
        } else {
          artistAlbumsMap.set(key, {
            key,
            album: getAlbumName(t),
            coverPath: t.coverPath,
            year: t.year,
            tracks: [t],
          });
        }
      }
      const artistAlbums = Array.from(artistAlbumsMap.values()).sort((a, b) =>
        collator.compare(a.album, b.album),
      );
      const artistCover = rawArtistTracks.find((t) => t.coverPath)?.coverPath ?? null;
      const artistHeroBg = coverSrc(artistCover);
      const artistDur = rawArtistTracks.reduce((s, t) => s + t.durationSec, 0);
      return {
        artists: [] as [string, Track[]][],
        detail: {
          rawArtistTracks,
          artistTracks,
          artistAlbums,
          artistCover,
          artistHeroBg,
          artistDur,
        },
      };
    }

    const q = deferredSearchQuery.trim().toLowerCase();
    const dir = sortDir === "asc" ? 1 : -1;
    const artists = Array.from(artistMap.entries())
      .filter(([name]) => !q || name.toLowerCase().includes(q))
      .sort(([nameA, listA], [nameB, listB]) => {
        let cmp = 0;
        if (sortKey === "playCount") {
          const playsA = listA.reduce((s, t) => s + t.playCount, 0);
          const playsB = listB.reduce((s, t) => s + t.playCount, 0);
          cmp = playsA - playsB || collator.compare(nameA, nameB);
        } else if (sortKey === "addedAt") {
          const addA = Math.max(...listA.map((t) => t.addedAt));
          const addB = Math.max(...listB.map((t) => t.addedAt));
          cmp = addA - addB || collator.compare(nameA, nameB);
        } else if (sortKey === "duration") {
          const durA = listA.reduce((s, t) => s + t.durationSec, 0);
          const durB = listB.reduce((s, t) => s + t.durationSec, 0);
          cmp = durA - durB || collator.compare(nameA, nameB);
        } else {
          cmp = collator.compare(nameA, nameB);
        }
        return cmp * dir;
      });
    return { artists, detail: null };
  }, [activeNav, tracks.length, artistMap, selectedArtist, deferredSearchQuery, sortKey, sortDir]);

  const genreMap = useMemo(() => {
    const map = new Map<string, Track[]>();
    for (const t of tracks) {
      const g = t.genre.trim() || "Unknown Genre";
      const list = map.get(g);
      if (list) list.push(t);
      else map.set(g, [t]);
    }
    return map;
  }, [tracks]);

  const genreViewData = useMemo(() => {
    if (activeNav !== "genres" || tracks.length === 0) return null;
    if (selectedGenre && genreMap.has(selectedGenre)) {
      const rawGenreTracks = genreMap.get(selectedGenre)!;
      const gTracks = sortTracks(
        filterBySearch(rawGenreTracks, deferredSearchQuery),
        sortKey,
        sortDir,
      );
      const genreCovers = rawGenreTracks.map((t) => t.coverPath).filter(Boolean);
      const genreHeroBg = coverSrc(genreCovers[0]);
      const genreDur = rawGenreTracks.reduce((s, t) => s + t.durationSec, 0);
      return {
        genres: [] as [string, Track[]][],
        detail: { rawGenreTracks, gTracks, genreCovers, genreHeroBg, genreDur },
      };
    }

    const q = deferredSearchQuery.trim().toLowerCase();
    const dir = sortDir === "asc" ? 1 : -1;
    const genres = Array.from(genreMap.entries())
      .filter(([g]) => !q || g.toLowerCase().includes(q))
      .sort(([gA, listA], [gB, listB]) => {
        let cmp = 0;
        if (sortKey === "playCount") {
          const pA = listA.reduce((s, t) => s + t.playCount, 0);
          const pB = listB.reduce((s, t) => s + t.playCount, 0);
          cmp = pA - pB || collator.compare(gA, gB);
        } else if (sortKey === "duration") {
          const dA = listA.reduce((s, t) => s + t.durationSec, 0);
          const dB = listB.reduce((s, t) => s + t.durationSec, 0);
          cmp = dA - dB || collator.compare(gA, gB);
        } else {
          cmp = collator.compare(gA, gB);
        }
        return cmp * dir;
      });
    return { genres, detail: null };
  }, [activeNav, tracks.length, genreMap, selectedGenre, deferredSearchQuery, sortKey, sortDir]);

  const songViewData = useMemo(() => {
    if (
      activeNav === "folders" ||
      activeNav === "albums" ||
      activeNav === "artists" ||
      activeNav === "genres" ||
      activeNav === "equalizer" ||
      tracks.length === 0
    ) {
      return null;
    }

    let heading = "Songs";
    let eyebrow = "Musicolet Library";
    let baseList: Track[] = tracks;
    let playlistIdToRemove: string | undefined;
    let orderHint: string | null = null;
    let emptyTitle = "No songs in this view";
    let emptyDescription = "Add songs to build your collection.";

    if (activeNav === "favorites") {
      heading = "Favorites";
      eyebrow = "Smart Mix";
      baseList = tracks.filter((t) => t.isFavorite);
      emptyTitle = "No favorite songs yet";
      emptyDescription = "Click the heart icon on any track to keep your favorites right here.";
    } else if (activeNav === "recent") {
      heading = "Recently Added";
      eyebrow = "Smart Mix";
      baseList = [...tracks].sort(
        (a, b) => b.addedAt - a.addedAt || collator.compare(a.title, b.title),
      );
      orderHint = "Newest First";
    } else if (activeNav === "most_played") {
      heading = "Most Played";
      eyebrow = "Smart Mix";
      baseList = tracks
        .filter((t) => t.playCount > 0)
        .sort((a, b) => b.playCount - a.playCount || collator.compare(a.title, b.title));
      orderHint = "Top Rotation";
      emptyTitle = "No play history yet";
      emptyDescription = "Play songs in your library and your top tracks will appear here automatically.";
    } else if (activeNav.startsWith("playlist:")) {
      const pid = activeNav.slice("playlist:".length);
      const pl = playlists.find((p) => p.id === pid);
      heading = pl?.name ?? "Playlist";
      eyebrow = "Playlist";
      playlistIdToRemove = pid;
      baseList = (pl?.trackIds ?? [])
        .map((id) => trackMap.get(id))
        .filter((t): t is Track => Boolean(t));
      orderHint = "Playlist Order";
      emptyTitle = "This playlist is empty";
      emptyDescription = "Right-click any song in your library and select Add to Playlist.";
    }

    const preserveCustomOrder =
      activeNav === "recent" ||
      activeNav === "most_played" ||
      activeNav.startsWith("playlist:");

    const displayed = preserveCustomOrder
      ? filterBySearch(baseList, deferredSearchQuery)
      : sortTracks(filterBySearch(baseList, deferredSearchQuery), sortKey, sortDir);

    const totalDur = displayed.reduce((acc, t) => acc + t.durationSec, 0);

    const orderedForCollage = [...displayed];
    if (currentTrackId) {
      const idx = orderedForCollage.findIndex((t) => t.id === currentTrackId);
      if (idx > 0) {
        const [cur] = orderedForCollage.splice(idx, 1);
        orderedForCollage.unshift(cur);
      }
    }
    const collagePaths = orderedForCollage.map((t) => t.coverPath).filter(Boolean);
    const heroBg = coverSrc(collagePaths[0]);

    return {
      heading,
      eyebrow,
      playlistIdToRemove,
      orderHint,
      emptyTitle,
      emptyDescription,
      displayed,
      totalDur,
      collagePaths,
      heroBg,
    };
  }, [
    activeNav,
    tracks,
    playlists,
    trackMap,
    deferredSearchQuery,
    sortKey,
    sortDir,
    currentTrackId,
  ]);

  // ---- Welcome / Empty Library State ----
  if (tracks.length === 0) {
    const hasFolders = folders.length > 0;
    return (
      <div ref={viewAnchorRef} className="h-full flex items-center justify-center p-6">
        <div className="relative max-w-2xl w-full rounded-[30px] bg-[var(--bg-surface)] backdrop-blur-2xl border border-[var(--border-subtle)] p-10 text-center space-y-7 shadow-[var(--shadow-card)] overflow-hidden">
          <div
            className="absolute -top-24 left-1/2 -translate-x-1/2 w-[420px] h-[220px] rounded-full blur-3xl opacity-25 pointer-events-none"
            style={{
              background:
                "radial-gradient(circle, rgba(var(--accent-rgb), 0.7) 0%, rgba(var(--accent-2-rgb), 0.4) 60%, transparent 100%)",
            }}
          />

          <div
            className="relative w-20 h-20 rounded-[24px] mx-auto flex items-center justify-center text-white ring-1 ring-inset ring-white/25 overflow-hidden"
            style={{
              background:
                "linear-gradient(145deg, rgba(var(--accent-rgb), 0.96) 0%, var(--accent) 52%, rgba(var(--accent-2-rgb), 0.96) 100%)",
              boxShadow: "0 20px 44px rgba(var(--accent-rgb), 0.42)",
            }}
          >
            <div className="absolute inset-0 bg-gradient-to-b from-white/25 via-transparent to-black/20 pointer-events-none" />
            <Music2 size={36} strokeWidth={2.2} className="relative" />
          </div>

          <div className="relative space-y-2.5 max-w-md mx-auto">
            <h1 className="text-3xl font-bold tracking-[-0.028em] text-[var(--text-primary)]">
              {hasFolders
                ? scanProgress
                  ? "Scanning Your Music Collection..."
                  : "No Audio Tracks Found Yet"
                : "Listen in Pure Studio Fidelity"}
            </h1>
            <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
              {hasFolders
                ? scanProgress
                  ? `Indexing ${scanProgress.scanned} of ${scanProgress.total} files...`
                  : `We checked ${folders.length} watched folder${folders.length === 1 ? "" : "s"}, but no supported audio files (FLAC, MP3, M4A, WAV, OGG) were found.`
                : "Add your music folders to enjoy lossless FLAC, MP3, M4A, WAV & OGG playback with independent queues, 10-band DSP EQ, and Apple-style synced lyrics."}
            </p>
          </div>

          <div className="relative grid grid-cols-1 sm:grid-cols-3 gap-3 text-left">
            <div className="p-4 rounded-2xl bg-[var(--bg-elevated)]/85 border border-[var(--border-subtle)] space-y-1.5">
              <Sparkles size={16} className="text-[var(--accent)]" />
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                Multi-Queue Memory
              </div>
              <div className="text-[11px] text-[var(--text-muted)] leading-relaxed">
                Switch queues while preserving exact timestamps.
              </div>
            </div>
            <div className="p-4 rounded-2xl bg-[var(--bg-elevated)]/85 border border-[var(--border-subtle)] space-y-1.5">
              <Sliders size={16} className="text-[var(--accent)]" />
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                10-Band Biquad EQ
              </div>
              <div className="text-[11px] text-[var(--text-muted)] leading-relaxed">
                Live FFT visualizer + zero-restart DSP filters.
              </div>
            </div>
            <div className="p-4 rounded-2xl bg-[var(--bg-elevated)]/85 border border-[var(--border-subtle)] space-y-1.5">
              <Disc3 size={16} className="text-[var(--accent)]" />
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                Synced .lrc Studio
              </div>
              <div className="text-[11px] text-[var(--text-muted)] leading-relaxed">
                Time-synced lyrics viewer, stamper & tag editor.
              </div>
            </div>
          </div>

          <div className="relative flex flex-wrap items-center justify-center gap-3">
            {hasFolders ? (
              <>
                <button
                  type="button"
                  disabled={Boolean(scanProgress)}
                  onClick={() => void playerActions.rescanLibrary()}
                  className="inline-flex items-center gap-2 px-6 py-2.5 rounded-full text-sm font-semibold text-[var(--accent-on)] bg-[var(--accent)] hover:scale-[1.02] active:scale-[0.98] disabled:opacity-50 shadow-[0_10px_28px_rgba(var(--accent-rgb),0.4)] transition"
                >
                  <RefreshCw size={16} className={scanProgress ? "animate-spin" : ""} />
                  {scanProgress ? "Scanning..." : "Rescan Library"}
                </button>
                <button
                  type="button"
                  onClick={() => playerActions.setFolderManagerOpen(true)}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full text-sm font-medium bg-[var(--bg-elevated)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-[var(--text-primary)] transition"
                >
                  <FolderOpen size={16} />
                  Manage Folders
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => void playerActions.addFoldersViaDialog()}
                className="inline-flex items-center gap-2 px-7 py-3 rounded-full text-sm font-semibold text-[var(--accent-on)] bg-[var(--accent)] hover:scale-[1.02] active:scale-[0.98] shadow-[0_10px_28px_rgba(var(--accent-rgb),0.4)] transition"
              >
                <FolderPlus size={18} />
                Choose Music Folders
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ---- Hierarchical Folder Browser ----
  if (activeNav === "folders" && folderViewData) {
    const {
      hasSearch,
      childFolders,
      filteredDirect,
      filteredSubtree,
      breadcrumbs,
      canGoUp,
      parentBreadcrumb,
      folderSubtreeDur,
    } = folderViewData;

    return (
      <div ref={viewAnchorRef} className="space-y-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-2 min-w-0">
            <div className="flex items-center gap-2.5">
              {canGoUp && parentBreadcrumb && (
                <button
                  type="button"
                  onClick={() => setCurrentFolderPath(parentBreadcrumb.path)}
                  className="p-1.5 rounded-full bg-[var(--bg-surface)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition"
                  title={`Up to ${parentBreadcrumb.label}`}
                >
                  <ArrowLeft size={14} />
                </button>
              )}
              <h1 className="text-2xl font-bold tracking-[-0.025em]">
                {breadcrumbs[breadcrumbs.length - 1]?.label ?? "Folders"}
              </h1>
              {filteredSubtree.length > 0 && (
                <span className="text-xs text-[var(--text-muted)] tabular-nums">
                  {filteredSubtree.length} {filteredSubtree.length === 1 ? "song" : "songs"} ·{" "}
                  {formatHumanDuration(folderSubtreeDur)}
                </span>
              )}
            </div>

            {breadcrumbs.length > 0 && (
              <nav aria-label="Folder breadcrumbs" className="flex flex-wrap items-center gap-1 text-xs">
                {breadcrumbs.map((b, i) => {
                  const isLast = i === breadcrumbs.length - 1;
                  return (
                    <div key={`${b.path ?? "root"}-${i}`} className="flex items-center gap-1 min-w-0">
                      {i > 0 && <ChevronRight size={13} className="text-[var(--text-muted)] shrink-0" />}
                      <button
                        type="button"
                        onClick={() => setCurrentFolderPath(b.path)}
                        className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full transition max-w-[200px] truncate ${
                          isLast
                            ? "bg-[rgba(var(--accent-rgb),0.16)] text-[var(--accent)] font-semibold border border-[rgba(var(--accent-rgb),0.26)]"
                            : "text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                        }`}
                      >
                        {i === 0 && <Home size={11} className="shrink-0" />}
                        <span className="truncate">{b.label}</span>
                      </button>
                    </div>
                  );
                })}
              </nav>
            )}
          </div>

          {filteredSubtree.length > 0 && (
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() =>
                  void playerActions.playTrackList(
                    filteredSubtree.map((t) => t.id),
                    0,
                  )
                }
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold text-[var(--accent-on)] bg-[var(--accent)] hover:opacity-90 shadow-[0_8px_20px_rgba(var(--accent-rgb),0.36)] transition"
              >
                <Play size={14} fill="currentColor" />
                Play Folder ({filteredSubtree.length})
              </button>
              <button
                type="button"
                onClick={() => playShuffled(filteredSubtree)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-semibold bg-[var(--bg-surface)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-[var(--text-primary)] transition"
              >
                <Shuffle size={14} />
                Shuffle
              </button>
              <button
                type="button"
                onClick={() =>
                  void playerActions.enqueueTracks(
                    activeQueueId,
                    filteredSubtree.map((t) => t.id),
                    "last",
                  )
                }
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-medium bg-[var(--bg-surface)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-[var(--text-primary)] transition"
              >
                <ListPlus size={14} />
                Add to Queue
              </button>
            </div>
          )}
        </div>

        {childFolders.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3.5">
            {childFolders.map((cf) => {
              const sortedCfTracks = sortTracks(cf.tracks, sortKey, sortDir);
              return (
                <div
                  key={cf.path}
                  onClick={() => setCurrentFolderPath(cf.path)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setCurrentFolderPath(cf.path);
                    }
                  }}
                  className="group relative flex items-center gap-3.5 p-3.5 rounded-2xl bg-[var(--bg-surface)] backdrop-blur-xl border border-[var(--border-subtle)] hover:border-[rgba(var(--accent-rgb),0.4)] hover:bg-[var(--bg-elevated)]/90 text-left cursor-pointer transition-all shadow-sm hover:shadow-[var(--shadow-card)]"
                >
                  {cf.covers.length > 0 ? (
                    <CollageCover
                      coverPaths={cf.covers}
                      alt={cf.name}
                      className="w-12 h-12 rounded-xl shrink-0"
                      iconSize={20}
                    />
                  ) : (
                    <div className="w-12 h-12 rounded-xl bg-[rgba(var(--accent-rgb),0.14)] border border-[rgba(var(--accent-rgb),0.22)] text-[var(--accent)] flex items-center justify-center shrink-0">
                      <Folder size={22} />
                    </div>
                  )}
                  <div className="min-w-0 flex-1 pr-2">
                    <div className="text-[13.5px] font-semibold text-[var(--text-primary)] truncate">
                      {cf.name}
                    </div>
                    <div className="text-[11px] tabular-nums text-[var(--text-muted)] mt-0.5">
                      {cf.tracks.length} {cf.tracks.length === 1 ? "song" : "songs"}
                    </div>
                  </div>
                  {sortedCfTracks.length > 0 && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void playerActions.playTrackList(
                          sortedCfTracks.map((t) => t.id),
                          0,
                        );
                      }}
                      className="w-8 h-8 rounded-full bg-[var(--accent)] text-[var(--accent-on)] flex items-center justify-center shadow-lg opacity-0 scale-90 group-hover:opacity-100 group-hover:scale-100 hover:brightness-110 transition-all shrink-0"
                      title={`Play ${cf.name}`}
                    >
                      <Play size={13} fill="currentColor" className="ml-0.5" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {filteredDirect.length > 0 ? (
          <div className="space-y-2.5">
            <h2 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">
              Songs in Folder
            </h2>
            <TrackTable
              tracks={filteredDirect}
              onArtistClick={jumpToArtist}
              onAlbumClick={jumpToAlbum}
            />
          </div>
        ) : hasSearch && filteredSubtree.length > 0 ? (
          <div className="space-y-2.5">
            <h2 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">
              Matching Songs in Subfolders ({filteredSubtree.length})
            </h2>
            <TrackTable
              tracks={filteredSubtree}
              onArtistClick={jumpToArtist}
              onAlbumClick={jumpToAlbum}
            />
          </div>
        ) : childFolders.length === 0 ? (
          hasSearch ? (
            <EmptyViewState
              icon={<SearchX size={20} />}
              title="No matching folders or songs"
              description={`Nothing in this folder matched "${searchQuery.trim()}".`}
              actionLabel="Clear Search"
              onAction={() => playerActions.setSearchQuery("")}
            />
          ) : (
            <EmptyViewState
              icon={<FolderOpen size={20} />}
              title="This folder has no direct songs"
              description="Open a subfolder or manage your connected folders to add more music."
              actionLabel="Manage Folders"
              onAction={() => playerActions.setFolderManagerOpen(true)}
            />
          )
        ) : null}
      </div>
    );
  }

  // ---- Albums Grid + Apple Music Detail View ----
  if (activeNav === "albums" && albumViewData) {
    if (albumViewData.detail) {
      const { grp, ordered, filteredAlbumTracks, discSections, totalDur, heroUrl } =
        albumViewData.detail;

      return (
        <div ref={viewAnchorRef} className="space-y-6">
          <button
            type="button"
            onClick={() => setSelectedAlbumKey(null)}
            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[var(--bg-surface)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition"
          >
            <ArrowLeft size={13} />
            All Albums
          </button>

          {/* Atmospheric Blurred Album Hero */}
          <div className="relative rounded-3xl overflow-hidden border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 sm:p-7 shadow-[var(--shadow-card)]">
            {heroUrl && (
              <img
                src={heroUrl}
                alt=""
                aria-hidden="true"
                className="absolute inset-0 w-full h-full object-cover scale-110 blur-3xl opacity-25 pointer-events-none select-none"
              />
            )}
            <div className="relative flex flex-wrap items-end gap-7">
              <CoverArt
                coverPath={grp.coverPath}
                alt={grp.album}
                className="w-44 h-44 rounded-2xl shadow-[0_24px_54px_rgba(0,0,0,0.48)]"
                iconSize={56}
                ambientShadow
                gloss
              />
              <div className="space-y-4 flex-1 min-w-[220px]">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[11px] font-bold uppercase tracking-[0.1em] text-[var(--accent)]">
                      {grp.genre || "Album"} {grp.year ? `· ${grp.year}` : ""}
                    </span>
                    <QualityBadge tracks={ordered} />
                  </div>
                  <h1 className="text-3xl font-bold tracking-[-0.028em] mt-1.5 text-[var(--text-primary)]">
                    {grp.album}
                  </h1>
                  <button
                    type="button"
                    onClick={() => jumpToArtist(grp.artist)}
                    className="text-base font-semibold text-[var(--accent)] hover:underline mt-0.5 block"
                  >
                    {grp.artist}
                  </button>
                  <p className="text-xs text-[var(--text-secondary)] mt-1.5 tabular-nums">
                    {ordered.length} {ordered.length === 1 ? "song" : "songs"} ·{" "}
                    {formatHumanDuration(totalDur)} ({formatTime(totalDur)})
                  </p>
                </div>

                <div className="flex flex-wrap gap-2.5">
                  <button
                    type="button"
                    onClick={() =>
                      void playerActions.playTrackList(
                        ordered.map((t) => t.id),
                        0,
                      )
                    }
                    className="inline-flex items-center gap-1.5 px-5 py-2 rounded-full text-xs font-semibold text-[var(--accent-on)] bg-[var(--accent)] hover:opacity-90 shadow-[0_8px_22px_rgba(var(--accent-rgb),0.4)] transition"
                  >
                    <Play size={14} fill="currentColor" />
                    Play
                  </button>
                  <button
                    type="button"
                    onClick={() => playShuffled(ordered)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold bg-[var(--bg-elevated)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] transition"
                  >
                    <Shuffle size={14} />
                    Shuffle
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void playerActions.enqueueTracks(
                        activeQueueId,
                        ordered.map((t) => t.id),
                        "last",
                      )
                    }
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-medium bg-[var(--bg-elevated)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] transition"
                  >
                    <ListPlus size={14} />
                    Add to Queue
                  </button>
                </div>
              </div>
            </div>
          </div>

          {discSections.length > 1 ? (
            <div className="space-y-5">
              {discSections.map((sec) => (
                <div key={sec.discNumber} className="space-y-2">
                  <div className="flex items-center gap-2 px-1">
                    <Disc3 size={14} className="text-[var(--accent)]" />
                    <h2 className="text-xs font-bold uppercase tracking-[0.09em] text-[var(--text-secondary)]">
                      Disc {sec.discNumber}
                    </h2>
                    <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
                      ({sec.tracks.length})
                    </span>
                  </div>
                  <TrackTable
                    tracks={sec.tracks}
                    showTrackNumbers
                    onArtistClick={jumpToArtist}
                    onAlbumClick={setSelectedAlbumKey}
                  />
                </div>
              ))}
            </div>
          ) : (
            <TrackTable
              tracks={filteredAlbumTracks}
              showTrackNumbers
              onArtistClick={jumpToArtist}
              onAlbumClick={setSelectedAlbumKey}
            />
          )}
        </div>
      );
    }

    const { albums } = albumViewData;

    return (
      <div ref={viewAnchorRef} className="space-y-5">
        <div className="flex items-baseline justify-between">
          <h1 className="text-2xl font-bold tracking-[-0.025em]">
            Albums{" "}
            <span className="text-sm font-normal text-[var(--text-muted)] tabular-nums">
              ({albums.length})
            </span>
          </h1>
        </div>

        {albums.length === 0 ? (
          <EmptyViewState
            icon={<SearchX size={20} />}
            title="No matching albums"
            description={`No albums matched "${searchQuery.trim()}".`}
            actionLabel="Clear Search"
            onAction={() => playerActions.setSearchQuery("")}
          />
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 gap-6">
            {albums.map((alb) => {
              const hasLossless = alb.tracks.some((t) => isLosslessFormat(t.format));
              return (
                <div
                  key={alb.key}
                  onClick={() => setSelectedAlbumKey(alb.key)}
                  className="group cursor-pointer space-y-2.5"
                >
                  <div className="relative aspect-square rounded-2xl transition-transform duration-300 ease-out group-hover:-translate-y-1">
                    <CoverArt
                      coverPath={alb.coverPath}
                      alt={alb.album}
                      className="w-full h-full rounded-2xl shadow-[0_14px_30px_rgba(0,0,0,0.3)] group-hover:shadow-[0_22px_42px_rgba(0,0,0,0.46)] transition-shadow duration-300"
                      iconSize={44}
                      ambientShadow
                      gloss
                    />
                    <div className="absolute inset-0 rounded-2xl bg-gradient-to-t from-black/55 via-black/5 to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-200 pointer-events-none" />
                    {hasLossless && (
                      <span className="absolute top-2.5 left-2.5 px-1.5 py-0.5 rounded-md bg-black/55 backdrop-blur-md border border-white/15 text-[9px] font-bold tracking-wider text-white/95 uppercase opacity-0 group-hover:opacity-100 transition-opacity">
                        Lossless
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        const ordered = [...alb.tracks].sort(
                          (a, b) =>
                            (a.trackNumber ?? 9999) - (b.trackNumber ?? 9999) ||
                            collator.compare(a.title, b.title),
                        );
                        void playerActions.playTrackList(
                          ordered.map((t) => t.id),
                          0,
                        );
                      }}
                      className="absolute bottom-3 right-3 w-10 h-10 rounded-full bg-[var(--accent)]/95 backdrop-blur-md text-[var(--accent-on)] flex items-center justify-center shadow-xl opacity-0 translate-y-1.5 group-hover:opacity-100 group-hover:translate-y-0 hover:scale-105 transition-all duration-200"
                      title="Play Album"
                    >
                      <Play size={16} fill="currentColor" className="ml-0.5" />
                    </button>
                  </div>
                  <div className="min-w-0 px-0.5">
                    <div className="text-[13.5px] font-semibold text-[var(--text-primary)] truncate group-hover:text-[var(--accent)] transition-colors">
                      {alb.album}
                    </div>
                    <div className="flex items-center justify-between gap-2 text-xs text-[var(--text-muted)] mt-0.5">
                      <span className="truncate">{alb.artist}</span>
                      {alb.year && <span className="shrink-0 tabular-nums">{alb.year}</span>}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // ---- Artists View ----
  if (activeNav === "artists" && artistViewData) {
    if (selectedArtist && artistViewData.detail) {
      const {
        rawArtistTracks,
        artistTracks,
        artistAlbums,
        artistCover,
        artistHeroBg,
        artistDur,
      } = artistViewData.detail;

      return (
        <div ref={viewAnchorRef} className="space-y-6">
          <button
            type="button"
            onClick={() => setSelectedArtist(null)}
            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[var(--bg-surface)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition"
          >
            <ArrowLeft size={13} />
            All Artists
          </button>

          {/* Atmospheric Artist Banner */}
          <div className="relative rounded-3xl overflow-hidden border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 shadow-[var(--shadow-card)]">
            {artistHeroBg && (
              <img
                src={artistHeroBg}
                alt=""
                aria-hidden="true"
                className="absolute inset-0 w-full h-full object-cover scale-110 blur-3xl opacity-20 pointer-events-none select-none"
              />
            )}
            <div className="relative flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-5 min-w-0">
                <CoverArt
                  coverPath={artistCover}
                  alt={selectedArtist}
                  className="w-20 h-20 rounded-full shadow-xl"
                  iconSize={30}
                  ambientShadow
                  gloss
                  fallbackIcon="users"
                />
                <div className="min-w-0">
                  <div className="text-[10.5px] font-bold uppercase tracking-[0.1em] text-[var(--accent)]">
                    Artist
                  </div>
                  <h1 className="text-2xl sm:text-3xl font-bold tracking-[-0.025em] truncate mt-0.5">
                    {selectedArtist}
                  </h1>
                  <p className="text-xs text-[var(--text-secondary)] mt-1 tabular-nums">
                    {artistAlbums.length} {artistAlbums.length === 1 ? "album" : "albums"} ·{" "}
                    {rawArtistTracks.length} {rawArtistTracks.length === 1 ? "song" : "songs"} ·{" "}
                    {formatHumanDuration(artistDur)}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() =>
                    void playerActions.playTrackList(
                      artistTracks.map((t) => t.id),
                      0,
                    )
                  }
                  disabled={artistTracks.length === 0}
                  className="inline-flex items-center gap-1.5 px-5 py-2 rounded-full text-xs font-semibold text-[var(--accent-on)] bg-[var(--accent)] hover:opacity-90 disabled:opacity-40 shadow-[0_8px_20px_rgba(var(--accent-rgb),0.36)] transition"
                >
                  <Play size={14} fill="currentColor" />
                  Play All
                </button>
                <button
                  type="button"
                  onClick={() => playShuffled(artistTracks)}
                  disabled={artistTracks.length === 0}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold bg-[var(--bg-elevated)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] disabled:opacity-40 transition"
                >
                  <Shuffle size={14} />
                  Shuffle
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void playerActions.enqueueTracks(
                      activeQueueId,
                      artistTracks.map((t) => t.id),
                      "last",
                    )
                  }
                  disabled={artistTracks.length === 0}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-medium bg-[var(--bg-elevated)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] disabled:opacity-40 transition"
                >
                  <ListPlus size={14} />
                  Add to Queue
                </button>
              </div>
            </div>
          </div>

          {artistAlbums.length > 0 && (
            <div className="space-y-3">
              <h2 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">
                Albums ({artistAlbums.length})
              </h2>
              <div className="flex gap-4 overflow-x-auto pb-2">
                {artistAlbums.map((alb) => (
                  <div
                    key={alb.key}
                    onClick={() => jumpToAlbum(alb.key)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        jumpToAlbum(alb.key);
                      }
                    }}
                    className="w-36 shrink-0 text-left group space-y-2 cursor-pointer"
                  >
                    <div className="relative w-36 h-36 rounded-2xl transition-transform duration-300 group-hover:-translate-y-1">
                      <CoverArt
                        coverPath={alb.coverPath}
                        alt={alb.album}
                        className="w-36 h-36 rounded-2xl shadow-md group-hover:shadow-xl transition-shadow"
                        iconSize={32}
                        ambientShadow
                        gloss
                      />
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          const ordered = [...alb.tracks].sort(
                            (a, b) => (a.trackNumber ?? 9999) - (b.trackNumber ?? 9999),
                          );
                          void playerActions.playTrackList(
                            ordered.map((t) => t.id),
                            0,
                          );
                        }}
                        className="absolute bottom-2.5 right-2.5 w-8 h-8 rounded-full bg-[var(--accent)] text-[var(--accent-on)] flex items-center justify-center shadow-lg opacity-0 translate-y-1 group-hover:opacity-100 group-hover:translate-y-0 transition-all"
                        title={`Play ${alb.album}`}
                      >
                        <Play size={13} fill="currentColor" className="ml-0.5" />
                      </button>
                    </div>
                    <div>
                      <div className="text-xs font-semibold text-[var(--text-primary)] truncate group-hover:text-[var(--accent)] transition-colors">
                        {alb.album}
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)] tabular-nums">
                        {alb.year ? `${alb.year} · ` : ""}
                        {alb.tracks.length} {alb.tracks.length === 1 ? "song" : "songs"}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <TrackTable
            tracks={artistTracks}
            onArtistClick={setSelectedArtist}
            onAlbumClick={jumpToAlbum}
          />
        </div>
      );
    }

    const { artists } = artistViewData;

    return (
      <div ref={viewAnchorRef} className="space-y-5">
        <h1 className="text-2xl font-bold tracking-[-0.025em]">
          Artists{" "}
          <span className="text-sm font-normal text-[var(--text-muted)] tabular-nums">
            ({artists.length})
          </span>
        </h1>
        {artists.length === 0 ? (
          <EmptyViewState
            icon={<SearchX size={20} />}
            title="No matching artists"
            description={`No artists matched "${searchQuery.trim()}".`}
            actionLabel="Clear Search"
            onAction={() => playerActions.setSearchQuery("")}
          />
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-5">
            {artists.map(([name, list]) => {
              const cover = list.find((t) => t.coverPath)?.coverPath ?? null;
              const albumsCount = new Set(list.map((t) => getAlbumKey(t))).size;
              return (
                <button
                  key={name}
                  type="button"
                  onClick={() => setSelectedArtist(name)}
                  className="group p-4 rounded-2xl bg-[var(--bg-surface)] backdrop-blur-xl border border-[var(--border-subtle)] hover:border-[rgba(var(--accent-rgb),0.4)] hover:-translate-y-0.5 text-center transition-all flex flex-col items-center gap-3 shadow-sm hover:shadow-[var(--shadow-card)]"
                >
                  <CoverArt
                    coverPath={cover}
                    alt={name}
                    className="w-24 h-24 rounded-full shadow-lg group-hover:scale-105 transition-transform duration-300"
                    iconSize={28}
                    ambientShadow
                    gloss
                    fallbackIcon="users"
                  />
                  <div className="min-w-0 w-full">
                    <div className="text-[13.5px] font-semibold text-[var(--text-primary)] truncate group-hover:text-[var(--accent)] transition-colors">
                      {name}
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)] mt-0.5 tabular-nums">
                      {albumsCount} {albumsCount === 1 ? "album" : "albums"} · {list.length}{" "}
                      {list.length === 1 ? "song" : "songs"}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // ---- Genres View ----
  if (activeNav === "genres" && genreViewData) {
    if (selectedGenre && genreViewData.detail) {
      const { rawGenreTracks, gTracks, genreCovers, genreHeroBg, genreDur } =
        genreViewData.detail;

      return (
        <div ref={viewAnchorRef} className="space-y-6">
          <button
            type="button"
            onClick={() => setSelectedGenre(null)}
            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[var(--bg-surface)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition"
          >
            <ArrowLeft size={13} />
            All Genres
          </button>

          <div className="relative rounded-3xl overflow-hidden border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 shadow-[var(--shadow-card)]">
            {genreHeroBg && (
              <img
                src={genreHeroBg}
                alt=""
                aria-hidden="true"
                className="absolute inset-0 w-full h-full object-cover scale-110 blur-3xl opacity-20 pointer-events-none select-none"
              />
            )}
            <div className="relative flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-4 min-w-0">
                <CollageCover
                  coverPaths={genreCovers}
                  alt={selectedGenre}
                  className="w-16 h-16 rounded-2xl shadow-lg"
                  iconSize={26}
                  ambientShadow
                  fallbackIcon="tag"
                />
                <div className="min-w-0">
                  <div className="text-[10.5px] font-bold uppercase tracking-[0.1em] text-[var(--accent)]">
                    Genre
                  </div>
                  <h1 className="text-2xl font-bold tracking-[-0.025em] truncate">
                    {selectedGenre}
                  </h1>
                  <p className="text-xs text-[var(--text-secondary)] tabular-nums mt-0.5">
                    {rawGenreTracks.length} {rawGenreTracks.length === 1 ? "song" : "songs"} ·{" "}
                    {formatHumanDuration(genreDur)}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() =>
                    void playerActions.playTrackList(
                      gTracks.map((t) => t.id),
                      0,
                    )
                  }
                  disabled={gTracks.length === 0}
                  className="inline-flex items-center gap-1.5 px-5 py-2 rounded-full text-xs font-semibold text-[var(--accent-on)] bg-[var(--accent)] hover:opacity-90 disabled:opacity-40 shadow-[0_8px_20px_rgba(var(--accent-rgb),0.36)] transition"
                >
                  <Play size={14} fill="currentColor" />
                  Play Genre
                </button>
                <button
                  type="button"
                  onClick={() => playShuffled(gTracks)}
                  disabled={gTracks.length === 0}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold bg-[var(--bg-elevated)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] disabled:opacity-40 transition"
                >
                  <Shuffle size={14} />
                  Shuffle
                </button>
              </div>
            </div>
          </div>

          <TrackTable
            tracks={gTracks}
            onArtistClick={jumpToArtist}
            onAlbumClick={jumpToAlbum}
          />
        </div>
      );
    }

    const { genres } = genreViewData;

    return (
      <div ref={viewAnchorRef} className="space-y-5">
        <h1 className="text-2xl font-bold tracking-[-0.025em]">
          Genres{" "}
          <span className="text-sm font-normal text-[var(--text-muted)] tabular-nums">
            ({genres.length})
          </span>
        </h1>
        {genres.length === 0 ? (
          <EmptyViewState
            icon={<SearchX size={20} />}
            title="No matching genres"
            description={`No genres matched "${searchQuery.trim()}".`}
            actionLabel="Clear Search"
            onAction={() => playerActions.setSearchQuery("")}
          />
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-4">
            {genres.map(([genre, list]) => {
              const genreCovers = list.map((t) => t.coverPath).filter(Boolean);
              const artistCount = new Set(list.map((t) => getArtistName(t))).size;
              return (
                <div
                  key={genre}
                  onClick={() => setSelectedGenre(genre)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedGenre(genre);
                    }
                  }}
                  className="group relative overflow-hidden p-4 rounded-2xl bg-[var(--bg-surface)] backdrop-blur-xl border border-[var(--border-subtle)] hover:border-[rgba(var(--accent-rgb),0.4)] hover:-translate-y-0.5 text-left cursor-pointer transition-all flex items-center justify-between gap-3 shadow-sm hover:shadow-[var(--shadow-card)]"
                >
                  <div
                    className="absolute inset-0 opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none"
                    style={{
                      background:
                        "linear-gradient(120deg, rgba(var(--accent-rgb), 0.08) 0%, transparent 70%)",
                    }}
                  />
                  <div className="relative min-w-0 flex-1">
                    <div className="text-[14.5px] font-semibold text-[var(--text-primary)] truncate group-hover:text-[var(--accent)] transition-colors">
                      {genre}
                    </div>
                    <div className="text-[11.5px] text-[var(--text-muted)] mt-0.5 tabular-nums">
                      {list.length} {list.length === 1 ? "song" : "songs"} · {artistCount}{" "}
                      {artistCount === 1 ? "artist" : "artists"}
                    </div>
                  </div>
                  <div className="relative shrink-0">
                    {genreCovers.length > 0 ? (
                      <CollageCover
                        coverPaths={genreCovers}
                        alt={genre}
                        className="w-14 h-14 rounded-xl shadow-md group-hover:scale-105 transition-transform duration-300"
                        iconSize={20}
                        fallbackIcon="tag"
                      />
                    ) : (
                      <div className="w-14 h-14 rounded-xl bg-[rgba(var(--accent-rgb),0.12)] border border-[rgba(var(--accent-rgb),0.2)] flex items-center justify-center">
                        <Tag size={20} className="text-[var(--accent)]" />
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        const sorted = sortTracks(list, sortKey, sortDir);
                        void playerActions.playTrackList(
                          sorted.map((t) => t.id),
                          0,
                        );
                      }}
                      className="absolute inset-0 m-auto w-8 h-8 rounded-full bg-[var(--accent)] text-[var(--accent-on)] flex items-center justify-center shadow-lg opacity-0 scale-90 group-hover:opacity-100 group-hover:scale-100 transition-all"
                      title={`Play ${genre}`}
                    >
                      <Play size={13} fill="currentColor" className="ml-0.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // ---- Songs / Smart Playlists / Custom Playlist ----
  const {
    heading,
    eyebrow,
    playlistIdToRemove,
    orderHint,
    emptyTitle,
    emptyDescription,
    displayed,
    totalDur,
    collagePaths,
    heroBg,
  } = songViewData ?? {
    heading: "Songs",
    eyebrow: "Musicolet Library",
    playlistIdToRemove: undefined,
    orderHint: null,
    emptyTitle: "No songs in this view",
    emptyDescription: "Add songs to build your collection.",
    displayed: [],
    totalDur: 0,
    collagePaths: [],
    heroBg: undefined,
  };

  return (
    <div ref={viewAnchorRef} className="space-y-5">
      {/* Apple Music-Inspired View Hero */}
      <div className="relative rounded-3xl overflow-hidden border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6 py-5 shadow-[var(--shadow-card)]">
        {heroBg && (
          <img
            src={heroBg}
            alt=""
            aria-hidden="true"
            className="absolute inset-0 w-full h-full object-cover scale-110 blur-3xl opacity-20 pointer-events-none select-none"
          />
        )}
        <div className="relative flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-4 min-w-0">
            {displayed.length > 0 ? (
              <CollageCover
                coverPaths={collagePaths}
                alt={heading}
                className="w-16 h-16 rounded-2xl shadow-lg"
                iconSize={26}
                ambientShadow
                fallbackIcon={playlistIdToRemove ? "music" : "disc"}
              />
            ) : (
              <div className="w-16 h-16 rounded-2xl bg-[rgba(var(--accent-rgb),0.14)] border border-[rgba(var(--accent-rgb),0.24)] text-[var(--accent)] flex items-center justify-center shrink-0">
                {activeNav === "favorites" ? (
                  <Heart size={24} />
                ) : playlistIdToRemove ? (
                  <ListMusic size={24} />
                ) : (
                  <Music2 size={24} />
                )}
              </div>
            )}
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[10.5px] font-bold uppercase tracking-[0.1em] text-[var(--accent)]">
                  {eyebrow}
                </span>
                {orderHint && (
                  <span className="px-2 py-0.5 rounded-full bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[10px] font-medium text-[var(--text-secondary)]">
                    {orderHint}
                  </span>
                )}
                {displayed.length > 0 && <QualityBadge tracks={displayed} />}
              </div>
              <h1 className="text-2xl font-bold tracking-[-0.025em] text-[var(--text-primary)] truncate mt-0.5">
                {heading}
              </h1>
              <p className="text-xs text-[var(--text-secondary)] tabular-nums mt-0.5">
                {displayed.length} {displayed.length === 1 ? "song" : "songs"} ·{" "}
                {formatHumanDuration(totalDur)} ({formatTime(totalDur)})
              </p>
            </div>
          </div>

          {displayed.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() =>
                  void playerActions.playTrackList(
                    displayed.map((t) => t.id),
                    0,
                  )
                }
                className="inline-flex items-center gap-1.5 px-5 py-2 rounded-full text-xs font-semibold text-[var(--accent-on)] bg-[var(--accent)] hover:opacity-90 shadow-[0_8px_20px_rgba(var(--accent-rgb),0.4)] transition"
              >
                <Play size={14} fill="currentColor" />
                Play
              </button>
              <button
                type="button"
                onClick={() => playShuffled(displayed)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold bg-[var(--bg-elevated)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-[var(--text-primary)] transition"
              >
                <Shuffle size={14} />
                Shuffle
              </button>
              <button
                type="button"
                onClick={() =>
                  void playerActions.enqueueTracks(
                    activeQueueId,
                    displayed.map((t) => t.id),
                    "last",
                  )
                }
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-medium bg-[var(--bg-elevated)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-[var(--text-primary)] transition"
              >
                <ListPlus size={14} />
                Queue
              </button>
            </div>
          )}
        </div>
      </div>

      <TrackTable
        tracks={displayed}
        playlistIdToRemove={playlistIdToRemove}
        emptyTitle={emptyTitle}
        emptyDescription={emptyDescription}
        onArtistClick={jumpToArtist}
        onAlbumClick={jumpToAlbum}
      />
    </div>
  );
}
