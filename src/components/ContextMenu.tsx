import {
  Check,
  ChevronRight,
  Disc,
  FolderOpen,
  Heart,
  ListMusic,
  ListPlus,
  Play,
  Plus,
  SkipForward,
  Tag,
  User,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { playerActions, usePlayerStore } from "../store/usePlayerStore";
import type { SortDir, SortKey, Track } from "../types";
import { CoverArt } from "./CoverArt";
import { TextPromptModal } from "./PromptModal";

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function sortTracksForPlay(list: Track[], sortKey: SortKey, sortDir: SortDir): Track[] {
  const dir = sortDir === "asc" ? 1 : -1;
  return [...list].sort((a, b) => {
    let cmp = 0;
    if (sortKey === "title") {
      cmp = collator.compare(a.title, b.title);
    } else if (sortKey === "artist") {
      cmp =
        collator.compare(a.artist, b.artist) ||
        collator.compare(a.album, b.album) ||
        (a.trackNumber ?? 9999) - (b.trackNumber ?? 9999) ||
        collator.compare(a.title, b.title);
    } else if (sortKey === "album") {
      cmp =
        collator.compare(a.album, b.album) ||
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

export function ContextMenu() {
  const menu = usePlayerStore((s) => s.contextMenu);
  const queues = usePlayerStore((s) => s.queues);
  const playlists = usePlayerStore((s) => s.playlists);
  const activeQueueId = usePlayerStore((s) => s.player.activeQueueId);
  const tracks = usePlayerStore((s) => s.tracks);
  const sortKey = usePlayerStore((s) => s.sortKey);
  const sortDir = usePlayerStore((s) => s.sortDir);

  const [subMenu, setSubMenu] = useState<"queue" | "playlist" | null>(null);
  const [newPlTrackId, setNewPlTrackId] = useState<string | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const [subLayout, setSubLayout] = useState<{ flipLeft: boolean; offsetTop: number }>({
    flipLeft: false,
    offsetTop: 0,
  });

  const menuRef = useRef<HTMLDivElement>(null);
  const subMenuRef = useRef<HTMLDivElement>(null);
  const queueTriggerRef = useRef<HTMLDivElement>(null);
  const playlistTriggerRef = useRef<HTMLDivElement>(null);
  const closeSubTimerRef = useRef<number | null>(null);

  const clearSubTimer = () => {
    if (closeSubTimerRef.current !== null) {
      window.clearTimeout(closeSubTimerRef.current);
      closeSubTimerRef.current = null;
    }
  };

  const openSubMenu = (kind: "queue" | "playlist") => {
    clearSubTimer();
    setSubMenu(kind);
  };

  const scheduleCloseSubMenu = (kind: "queue" | "playlist") => {
    clearSubTimer();
    closeSubTimerRef.current = window.setTimeout(() => {
      setSubMenu((cur) => (cur === kind ? null : cur));
    }, 115);
  };

  useEffect(() => {
    setSubMenu(null);
    clearSubTimer();
  }, [menu]);

  useEffect(() => {
    return () => clearSubTimer();
  }, []);

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const pad = 12;
    const maxLeft = Math.max(pad, window.innerWidth - rect.width - pad);
    const maxTop = Math.max(pad, window.innerHeight - rect.height - pad);
    setMenuPos({
      left: Math.min(Math.max(pad, menu.x), maxLeft),
      top: Math.min(Math.max(pad, menu.y), maxTop),
    });
  }, [menu]);

  useLayoutEffect(() => {
    if (!menu || !subMenu || !menuRef.current || !subMenuRef.current) return;
    const menuRect = menuRef.current.getBoundingClientRect();
    const subRect = subMenuRef.current.getBoundingClientRect();
    const triggerEl = subMenu === "queue" ? queueTriggerRef.current : playlistTriggerRef.current;
    const triggerTop = triggerEl ? triggerEl.getBoundingClientRect().top : menuRect.top;
    const pad = 12;

    const fitsRight = menuRect.right + subRect.width + 6 <= window.innerWidth - pad;
    const fitsLeft = menuRect.left - subRect.width - 6 >= pad;
    const flipLeft = !fitsRight && fitsLeft;

    let offsetTop = 0;
    const bottomOverflow = triggerTop + subRect.height - (window.innerHeight - pad);
    if (bottomOverflow > 0) {
      offsetTop = -bottomOverflow;
    }
    if (triggerTop + offsetTop < pad) {
      offsetTop = pad - triggerTop;
    }

    setSubLayout({ flipLeft, offsetTop });
  }, [menu, subMenu, queues.length, playlists.length, menuPos]);

  useEffect(() => {
    if (!menu) return;
    const close = () => playerActions.setContextMenu(null);

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (menuRef.current && target && menuRef.current.contains(target)) {
        return;
      }
      if (e.button === 0) {
        close();
      }
    };

    const onContextMenu = (e: MouseEvent) => {
      if (!e.defaultPrevented) {
        close();
      }
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    };

    const onScrollOrWheel = (e: Event) => {
      const target = e.target as Node | null;
      if (subMenuRef.current && target && subMenuRef.current.contains(target)) {
        return;
      }
      close();
    };

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("contextmenu", onContextMenu);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", onScrollOrWheel, true);
    window.addEventListener("wheel", onScrollOrWheel, { passive: true });
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("contextmenu", onContextMenu);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", onScrollOrWheel, true);
      window.removeEventListener("wheel", onScrollOrWheel);
    };
  }, [menu]);

  const sortedTrackIds = useMemo(
    () =>
      !menu || (menu.contextTrackIds && menu.contextTrackIds.length > 0)
        ? []
        : sortTracksForPlay(tracks, sortKey, sortDir).map((t) => t.id),
    [menu, tracks, sortKey, sortDir],
  );

  if (!menu && !newPlTrackId) return null;

  return (
    <>
      {menu && (
        <div
          ref={menuRef}
          className="fixed z-50 w-[246px] py-1.5 rounded-2xl glass-popover animate-pop-in text-[13px] select-none"
          style={{ left: menuPos.left, top: menuPos.top }}
          onClick={(e) => e.stopPropagation()}
        >
          {/* Track Header */}
          <div className="px-3 py-2 border-b border-[var(--border-subtle)] mb-1 flex items-center gap-2.5">
            <CoverArt
              coverPath={menu.track.coverPath}
              alt={menu.track.title}
              className="w-9 h-9 rounded-lg shadow-sm"
              iconSize={15}
            />
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-xs text-[var(--text-primary)] truncate">
                {menu.track.title}
              </div>
              <div className="text-[11px] text-[var(--text-muted)] truncate flex items-center gap-1.5">
                <span className="truncate">{menu.track.artist}</span>
                <span className="shrink-0 px-1 py-px rounded bg-[var(--bg-elevated)] text-[9px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
                  {menu.track.format}
                </span>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={() => {
              const ids =
                menu.contextTrackIds && menu.contextTrackIds.length > 0
                  ? menu.contextTrackIds
                  : sortedTrackIds.length > 0
                    ? sortedTrackIds
                    : [menu.track.id];
              const idx =
                menu.contextIndex !== undefined &&
                menu.contextIndex >= 0 &&
                menu.contextIndex < ids.length
                  ? menu.contextIndex
                  : Math.max(0, ids.indexOf(menu.track.id));
              void playerActions.playTrackList(ids, idx);
              playerActions.setContextMenu(null);
            }}
            className="w-full px-3 py-2 flex items-center gap-2.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
          >
            <Play size={14} className="text-[var(--accent)]" fill="currentColor" />
            <span className="font-medium">Play Now</span>
          </button>

          <button
            type="button"
            onClick={() => {
              void playerActions.enqueueTracks(activeQueueId, [menu.track.id], "next");
              playerActions.setContextMenu(null);
            }}
            className="w-full px-3 py-2 flex items-center gap-2.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
          >
            <SkipForward size={14} className="text-[var(--text-secondary)]" />
            <span>Play Next</span>
          </button>

          {/* Add to Queue [pick queue] */}
          <div
            ref={queueTriggerRef}
            className="relative"
            onMouseEnter={() => openSubMenu("queue")}
            onMouseLeave={() => scheduleCloseSubMenu("queue")}
          >
            <button
              type="button"
              onClick={() =>
                subMenu === "queue" ? setSubMenu(null) : openSubMenu("queue")
              }
              className={`w-full px-3 py-2 flex items-center justify-between text-left text-[var(--text-primary)] transition ${
                subMenu === "queue" ? "bg-[var(--bg-hover)]" : "hover:bg-[var(--bg-hover)]"
              }`}
            >
              <span className="flex items-center gap-2.5">
                <ListPlus size={14} className="text-[var(--text-secondary)]" />
                <span>Add to Queue</span>
              </span>
              <ChevronRight size={13} className="text-[var(--text-muted)]" />
            </button>

            {subMenu === "queue" && (
              <div
                className={`absolute z-10 ${
                  subLayout.flipLeft ? "right-full pr-1.5" : "left-full pl-1.5"
                }`}
                style={{ top: subLayout.offsetTop }}
                onMouseEnter={() => openSubMenu("queue")}
                onMouseLeave={() => scheduleCloseSubMenu("queue")}
              >
                <div
                  ref={subMenuRef}
                  className="w-52 py-1.5 rounded-2xl glass-popover animate-pop-in max-h-60 overflow-y-auto"
                >
                  {queues.map((q) => {
                    const isActive = q.id === activeQueueId;
                    return (
                      <button
                        key={q.id}
                        type="button"
                        onClick={() => {
                          void playerActions.enqueueTracks(q.id, [menu.track.id], "last");
                          playerActions.setContextMenu(null);
                        }}
                        className="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <span
                            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                              isActive ? "bg-[var(--accent)]" : "bg-transparent"
                            }`}
                          />
                          <span className="truncate">{q.name}</span>
                        </span>
                        <span className="text-[10px] tabular-nums text-[var(--text-muted)] shrink-0">
                          {q.trackIds.length}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Add to Playlist */}
          <div
            ref={playlistTriggerRef}
            className="relative"
            onMouseEnter={() => openSubMenu("playlist")}
            onMouseLeave={() => scheduleCloseSubMenu("playlist")}
          >
            <button
              type="button"
              onClick={() =>
                subMenu === "playlist" ? setSubMenu(null) : openSubMenu("playlist")
              }
              className={`w-full px-3 py-2 flex items-center justify-between text-left text-[var(--text-primary)] transition ${
                subMenu === "playlist" ? "bg-[var(--bg-hover)]" : "hover:bg-[var(--bg-hover)]"
              }`}
            >
              <span className="flex items-center gap-2.5">
                <ListMusic size={14} className="text-[var(--text-secondary)]" />
                <span>Add to Playlist</span>
              </span>
              <ChevronRight size={13} className="text-[var(--text-muted)]" />
            </button>

            {subMenu === "playlist" && (
              <div
                className={`absolute z-10 ${
                  subLayout.flipLeft ? "right-full pr-1.5" : "left-full pl-1.5"
                }`}
                style={{ top: subLayout.offsetTop }}
                onMouseEnter={() => openSubMenu("playlist")}
                onMouseLeave={() => scheduleCloseSubMenu("playlist")}
              >
                <div
                  ref={subMenuRef}
                  className="w-52 py-1.5 rounded-2xl glass-popover animate-pop-in max-h-60 overflow-y-auto"
                >
                  {playlists.length === 0 ? (
                    <div className="px-3 py-1.5 text-[11px] text-[var(--text-muted)]">
                      No playlists yet
                    </div>
                  ) : (
                    playlists.map((pl) => {
                      const alreadyIn = pl.trackIds.includes(menu.track.id);
                      return (
                        <button
                          key={pl.id}
                          type="button"
                          onClick={() => {
                            void playerActions.addToPlaylist(pl.id, [menu.track.id]);
                            playerActions.setContextMenu(null);
                          }}
                          className="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
                        >
                          <span className="truncate">{pl.name}</span>
                          <span className="flex items-center gap-1.5 shrink-0">
                            {alreadyIn && (
                              <Check size={12} className="text-[var(--accent)]" />
                            )}
                            <span className="text-[10px] tabular-nums text-[var(--text-muted)]">
                              {pl.trackIds.length}
                            </span>
                          </span>
                        </button>
                      );
                    })
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      const tid = menu.track.id;
                      playerActions.setContextMenu(null);
                      setNewPlTrackId(tid);
                    }}
                    className="w-full px-3 py-2 mt-1 border-t border-[var(--border-subtle)] flex items-center gap-1.5 text-left text-xs font-semibold text-[var(--accent)] hover:bg-[var(--bg-hover)] transition"
                  >
                    <Plus size={13} />
                    New Playlist...
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="my-1 border-t border-[var(--border-subtle)]" />

          <button
            type="button"
            onClick={() => {
              const alb = menu.track.album.trim() || "Unknown Album";
              const aa =
                menu.track.albumArtist.trim() || menu.track.artist.trim() || "Unknown Artist";
              playerActions.navigateToAlbum(`${alb}|||${aa}`);
              playerActions.setContextMenu(null);
            }}
            className="w-full px-3 py-2 flex items-center gap-2.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
          >
            <Disc size={14} className="text-[var(--text-secondary)]" />
            <span>Go to Album</span>
          </button>

          <button
            type="button"
            onClick={() => {
              playerActions.navigateToArtist(menu.track.artist);
              playerActions.setContextMenu(null);
            }}
            className="w-full px-3 py-2 flex items-center gap-2.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
          >
            <User size={14} className="text-[var(--text-secondary)]" />
            <span>Go to Artist</span>
          </button>

          <div className="my-1 border-t border-[var(--border-subtle)]" />

          <button
            type="button"
            onClick={() => {
              void playerActions.toggleFavorite(menu.track.id);
              playerActions.setContextMenu(null);
            }}
            className="w-full px-3 py-2 flex items-center gap-2.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
          >
            <Heart
              size={14}
              className={menu.track.isFavorite ? "text-rose-500" : "text-[var(--text-secondary)]"}
              fill={menu.track.isFavorite ? "currentColor" : "none"}
            />
            <span>{menu.track.isFavorite ? "Remove Favorite" : "Add to Favorites"}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              playerActions.setTagEditorTrackId(menu.track.id);
              playerActions.setContextMenu(null);
            }}
            className="w-full px-3 py-2 flex items-center gap-2.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
          >
            <Tag size={14} className="text-[var(--text-secondary)]" />
            <span>Edit Tags & Cover</span>
          </button>

          <button
            type="button"
            onClick={() => {
              void playerActions.revealInExplorer(menu.track.filePath);
              playerActions.setContextMenu(null);
            }}
            className="w-full px-3 py-2 flex items-center gap-2.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
          >
            <FolderOpen size={14} className="text-[var(--text-secondary)]" />
            <span>Reveal in Explorer</span>
          </button>
        </div>
      )}

      <TextPromptModal
        open={Boolean(newPlTrackId)}
        title="New Playlist"
        subtitle="Create a playlist and add this track immediately."
        placeholder="Playlist name..."
        confirmLabel="Create & Add"
        onCancel={() => setNewPlTrackId(null)}
        onConfirm={(name) => {
          const tid = newPlTrackId;
          setNewPlTrackId(null);
          if (tid) {
            void (async () => {
              const created = await playerActions.createPlaylist(name);
              if (created) {
                await playerActions.addToPlaylist(created.id, [tid]);
              }
            })();
          }
        }}
      />
    </>
  );
}
