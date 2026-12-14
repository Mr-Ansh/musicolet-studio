import {
  ArrowDownAZ,
  ArrowUpAZ,
  ArrowUpDown,
  Check,
  ChevronDown,
  FolderPlus,
  ListOrdered,
  Moon,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import { playerActions, usePlayerStore } from "../store/usePlayerStore";
import type { SortKey } from "../types";
import { formatTime } from "../utils/format";

interface TopBarProps {
  searchInputRef: RefObject<HTMLInputElement | null>;
}

const SORT_OPTIONS: { key: SortKey; label: string }[] = [
  { key: "artist", label: "Artist" },
  { key: "title", label: "Title" },
  { key: "album", label: "Album" },
  { key: "duration", label: "Duration" },
  { key: "addedAt", label: "Date Added" },
  { key: "playCount", label: "Play Count" },
];

export function TopBar({ searchInputRef }: TopBarProps) {
  const searchQuery = usePlayerStore((s) => s.searchQuery);
  const sortKey = usePlayerStore((s) => s.sortKey);
  const sortDir = usePlayerStore((s) => s.sortDir);
  const scanProgress = usePlayerStore((s) => s.scanProgress);
  const sleepRemaining = usePlayerStore((s) => s.player.sleepTimerRemainingSec);
  const sleepAfterTrack = usePlayerStore((s) => s.player.sleepAfterTrack);
  const queueDrawerOpen = usePlayerStore((s) => s.queueDrawerOpen);
  const queues = usePlayerStore((s) => s.queues);
  const activeQueueId = usePlayerStore((s) => s.player.activeQueueId);

  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [searchFocused, setSearchFocused] = useState(false);
  const sortMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!sortMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (sortMenuRef.current && !sortMenuRef.current.contains(e.target as Node)) {
        setSortMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setSortMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [sortMenuOpen]);

  const activeQueue = queues.find((q) => q.id === activeQueueId);
  const sleepActive = sleepRemaining !== null || sleepAfterTrack;
  const activeSortLabel = SORT_OPTIONS.find((o) => o.key === sortKey)?.label ?? "Artist";
  const scanPct =
    scanProgress && scanProgress.total > 0
      ? Math.min(100, Math.round((scanProgress.scanned / scanProgress.total) * 100))
      : 0;

  return (
    <header className="@container h-14 shrink-0 px-3 @[560px]:px-6 flex items-center justify-between gap-2 @[560px]:gap-4 border-b border-[var(--border-subtle)] bg-[var(--glass-bg)] backdrop-blur-2xl z-20">
      {/* Search + Custom Frosted Sort Dropdown */}
      <div className="flex items-center gap-1.5 @[560px]:gap-2.5 flex-1 min-w-0 max-w-2xl">
        <div
          className={`relative flex-1 min-w-[72px] max-w-md rounded-full bg-[var(--bg-surface)] border transition-all ${
            searchFocused
              ? "border-[var(--accent)] ring-2 ring-[rgba(var(--accent-rgb),0.18)]"
              : "border-[var(--border-subtle)] hover:border-[var(--border-strong)]"
          }`}
        >
          <Search
            size={14}
            className={`absolute left-3 @[560px]:left-3.5 top-1/2 -translate-y-1/2 pointer-events-none transition-colors ${
              searchFocused ? "text-[var(--accent)]" : "text-[var(--text-muted)]"
            }`}
          />
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onFocus={() => setSearchFocused(true)}
            onBlur={() => setSearchFocused(false)}
            onChange={(e) => playerActions.setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                if (searchQuery) {
                  playerActions.setSearchQuery("");
                } else {
                  (e.target as HTMLInputElement).blur();
                }
              }
            }}
            placeholder="Search songs, artists, albums..."
            className={`w-full pl-8 @[560px]:pl-9 py-1.5 rounded-full bg-transparent focus:outline-none text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] ${
              searchQuery ? "pr-8" : "pr-3 @[680px]:pr-14"
            }`}
          />
          {searchQuery ? (
            <button
              type="button"
              onClick={() => {
                playerActions.setSearchQuery("");
                searchInputRef.current?.focus();
              }}
              className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-full text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
              title="Clear search"
            >
              <X size={13} />
            </button>
          ) : (
            !searchFocused && (
              <kbd className="hidden @[680px]:inline-flex items-center px-1.5 py-0.5 rounded-md bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[10px] font-medium text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none">
                Ctrl+F
              </kbd>
            )
          )}
        </div>

        {/* Custom Sort Pill */}
        <div ref={sortMenuRef} className="relative shrink-0">
          <div className="flex items-center bg-[var(--bg-surface)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-full p-0.5 transition">
            <button
              type="button"
              onClick={() => setSortMenuOpen((v) => !v)}
              className="inline-flex items-center gap-1 @[480px]:gap-1.5 pl-2 @[480px]:pl-3 pr-1.5 @[480px]:pr-2 py-1 rounded-full text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition"
              title={`Sort by ${activeSortLabel}`}
            >
              <ArrowUpDown size={13} className="@[480px]:hidden text-[var(--text-secondary)]" />
              <span className="text-[var(--text-muted)] hidden @[660px]:inline">Sort:</span>
              <span className="hidden @[480px]:inline text-[var(--text-primary)] max-w-[84px] truncate">
                {activeSortLabel}
              </span>
              <ChevronDown
                size={12}
                className={`text-[var(--text-muted)] transition-transform ${
                  sortMenuOpen ? "rotate-180" : ""
                }`}
              />
            </button>
            <div className="w-px h-3.5 bg-[var(--border-subtle)]" />
            <button
              type="button"
              onClick={() =>
                playerActions.setSort(sortKey, sortDir === "asc" ? "desc" : "asc")
              }
              className="p-1.5 rounded-full text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
              title={sortDir === "asc" ? "Ascending (click to reverse)" : "Descending (click to reverse)"}
            >
              {sortDir === "asc" ? <ArrowDownAZ size={14} /> : <ArrowUpAZ size={14} />}
            </button>
          </div>

          {sortMenuOpen && (
            <div className="absolute right-0 @[520px]:right-auto @[520px]:left-0 top-full mt-2 w-44 py-1.5 rounded-2xl glass-popover animate-pop-in z-40">
              <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">
                Sort By
              </div>
              {SORT_OPTIONS.map((opt) => {
                const isSelected = sortKey === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    onClick={() => {
                      playerActions.setSort(opt.key, sortDir);
                      setSortMenuOpen(false);
                    }}
                    className={`w-full px-3 py-1.5 flex items-center justify-between text-xs transition ${
                      isSelected
                        ? "text-[var(--accent)] font-semibold bg-[rgba(var(--accent-rgb),0.1)]"
                        : "text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <span>{opt.label}</span>
                    {isSelected && <Check size={13} />}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Right Status Pills & Controls */}
      <div className="flex items-center gap-1.5 @[560px]:gap-2 shrink-0">
        {scanProgress && (
          <div
            className="flex items-center gap-1.5 @[560px]:gap-2 px-2.5 @[560px]:px-3 py-1.5 rounded-full bg-[rgba(var(--accent-rgb),0.14)] border border-[rgba(var(--accent-rgb),0.28)] text-xs font-medium text-[var(--text-primary)]"
            title={scanProgress.currentFile}
          >
            <RefreshCw size={12} className="animate-spin text-[var(--accent)] shrink-0" />
            <span className="tabular-nums">
              {scanProgress.scanned}/{scanProgress.total}
            </span>
            <div className="w-10 h-1 rounded-full bg-[var(--bg-elevated)] overflow-hidden hidden @[640px]:block">
              <div
                className="h-full rounded-full bg-[var(--accent)] transition-all duration-200"
                style={{ width: `${scanPct}%` }}
              />
            </div>
          </div>
        )}

        <button
          type="button"
          onClick={() => void playerActions.addFoldersViaDialog()}
          className="inline-flex items-center gap-1.5 px-2.5 @[560px]:px-3 py-1.5 rounded-full text-xs font-medium bg-[var(--bg-surface)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition"
          title="Add Music Folder"
        >
          <FolderPlus size={14} className="text-[var(--accent)]" />
          <span className="hidden @[860px]:inline">Add Folder</span>
        </button>

        <button
          type="button"
          onClick={() => playerActions.setSleepTimerOpen(true)}
          className={`inline-flex items-center gap-1.5 px-2.5 @[560px]:px-3 py-1.5 rounded-full text-xs font-medium border transition ${
            sleepActive
              ? "bg-[rgba(var(--accent-rgb),0.16)] border-[rgba(var(--accent-rgb),0.34)] text-[var(--accent)]"
              : "bg-[var(--bg-surface)] border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          }`}
          title="Sleep Timer"
        >
          {sleepActive && (
            <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent)] animate-pulse" />
          )}
          <Moon size={13} />
          <span className={`tabular-nums ${sleepActive ? "inline" : "hidden @[560px]:inline"}`}>
            {sleepAfterTrack
              ? "End of Track"
              : sleepRemaining !== null
                ? formatTime(sleepRemaining)
                : "Sleep"}
          </span>
        </button>

        <button
          type="button"
          onClick={() => playerActions.toggleQueueDrawer()}
          className={`inline-flex items-center gap-1.5 @[560px]:gap-2 px-2.5 @[560px]:px-3 py-1.5 rounded-full text-xs font-medium border transition ${
            queueDrawerOpen
              ? "bg-[rgba(var(--accent-rgb),0.16)] border-[rgba(var(--accent-rgb),0.34)] text-[var(--text-primary)]"
              : "bg-[var(--bg-surface)] border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          }`}
          title="Toggle Multi-Queue Panel"
        >
          <ListOrdered size={14} className={queueDrawerOpen ? "text-[var(--accent)]" : ""} />
          <span className="hidden @[520px]:inline max-w-[110px] truncate">
            {activeQueue?.name ?? "Queue"}
          </span>
          <span className="px-1.5 py-0.5 rounded-full bg-[var(--bg-elevated)] text-[10px] font-semibold tabular-nums text-[var(--text-secondary)]">
            {activeQueue?.trackIds.length ?? 0}
          </span>
        </button>
      </div>
    </header>
  );
}
