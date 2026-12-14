import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCenter,
  defaultDropAnimationSideEffects,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
  type DropAnimation,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Eraser,
  GripVertical,
  ListMusic,
  MoreVertical,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  playerActions,
  usePlaybackPosition,
  usePlayerStore,
  useTrackMap,
} from "../store/usePlayerStore";
import type { Track } from "../types";
import { formatTime } from "../utils/format";
import { CoverArt } from "./CoverArt";
import { PlayingBars } from "./PlayingBars";
import { TextPromptModal } from "./PromptModal";

interface KeyPool {
  queueId: string;
  trackIds: string[];
  keys: string[];
  nextUid: number;
}

interface PendingMove {
  queueId: string;
  fromIdx: number;
  toIdx: number;
  expectedIds: string[];
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Generates strictly unique, reorder-stable sortable keys even when the same
 * track ID appears multiple times in a queue.
 */
function reconcileQueueKeys(
  prev: KeyPool,
  queueId: string,
  trackIds: string[],
  pendingMove: PendingMove | null,
): KeyPool {
  if (!queueId) {
    return { queueId: "", trackIds: [], keys: [], nextUid: prev.nextUid };
  }
  if (prev.queueId !== queueId) {
    let uid = prev.nextUid;
    const keys = trackIds.map(() => `${queueId}::${uid++}`);
    return { queueId, trackIds, keys, nextUid: uid };
  }
  if (arraysEqual(prev.trackIds, trackIds)) {
    return prev;
  }
  if (
    pendingMove &&
    pendingMove.queueId === queueId &&
    arraysEqual(pendingMove.expectedIds, trackIds) &&
    prev.keys.length === prev.trackIds.length
  ) {
    return {
      queueId,
      trackIds,
      keys: arrayMove(prev.keys, pendingMove.fromIdx, pendingMove.toIdx),
      nextUid: prev.nextUid,
    };
  }

  let prefix = 0;
  while (
    prefix < prev.trackIds.length &&
    prefix < trackIds.length &&
    prev.trackIds[prefix] === trackIds[prefix]
  ) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < prev.trackIds.length - prefix &&
    suffix < trackIds.length - prefix &&
    prev.trackIds[prev.trackIds.length - 1 - suffix] ===
      trackIds[trackIds.length - 1 - suffix]
  ) {
    suffix++;
  }

  const unusedByTrack = new Map<string, string[]>();
  for (let i = prefix; i < prev.trackIds.length - suffix; i++) {
    const tid = prev.trackIds[i];
    const bucket = unusedByTrack.get(tid);
    if (bucket) {
      bucket.push(prev.keys[i]);
    } else {
      unusedByTrack.set(tid, [prev.keys[i]]);
    }
  }

  let uid = prev.nextUid;
  const nextKeys = new Array<string>(trackIds.length);
  for (let i = 0; i < prefix; i++) {
    nextKeys[i] = prev.keys[i];
  }
  for (let i = prefix; i < trackIds.length - suffix; i++) {
    const tid = trackIds[i];
    const bucket = unusedByTrack.get(tid);
    const reused = bucket?.shift();
    nextKeys[i] = reused ?? `${queueId}::${uid++}`;
  }
  for (let i = 0; i < suffix; i++) {
    nextKeys[trackIds.length - 1 - i] = prev.keys[prev.keys.length - 1 - i];
  }

  return { queueId, trackIds, keys: nextKeys, nextUid: uid };
}

const DROP_ANIMATION: DropAnimation = {
  duration: 210,
  easing: "cubic-bezier(0.22, 1, 0.36, 1)",
  sideEffects: defaultDropAnimationSideEffects({
    styles: {
      active: {
        opacity: "0.35",
      },
    },
  }),
};

/**
 * Isolated leaf subscription for live playback timestamp so 15fps tick updates
 * never re-render the sortable DnD queue list.
 */
function QueuePositionMeta({ count, totalDur }: { count: number; totalDur: number }) {
  const positionSec = usePlaybackPosition();
  return (
    <p className="text-[11px] text-[var(--text-muted)] tabular-nums mt-0.5 truncate">
      {count} {count === 1 ? "track" : "tracks"} · {formatTime(totalDur)}
      {count > 0 && ` · @ ${formatTime(positionSec)}`}
    </p>
  );
}

interface SortableQueueRowProps {
  sortableId: string;
  index: number;
  track: Track;
  isCurrent: boolean;
  isPlaying: boolean;
  queueId: string;
}

function SortableQueueRow({
  sortableId,
  index,
  track,
  isCurrent,
  isPlaying,
  queueId,
}: SortableQueueRowProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: sortableId });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      onClick={() => {
        if (isCurrent) {
          void playerActions.togglePause();
        } else {
          void playerActions.playIndex(index);
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        playerActions.setContextMenu({ x: e.clientX, y: e.clientY, track });
      }}
      className={`group relative flex items-center gap-2 px-2.5 py-2 rounded-xl cursor-pointer transition-all duration-150 ${
        isDragging
          ? "opacity-35 scale-[0.985] bg-[rgba(var(--accent-rgb),0.08)] border border-dashed border-[rgba(var(--accent-rgb),0.45)]"
          : isCurrent
            ? "bg-[rgba(var(--accent-rgb),0.14)] shadow-[inset_0_0_0_1px_rgba(var(--accent-rgb),0.28)]"
            : "hover:bg-[var(--bg-hover)] border border-transparent"
      }`}
    >
      {isCurrent && !isDragging && (
        <span className="absolute left-0.5 top-1/2 -translate-y-1/2 w-[3px] h-5 rounded-full bg-[var(--accent)] shadow-[0_0_8px_rgba(var(--accent-rgb),0.6)]" />
      )}

      <button
        type="button"
        {...attributes}
        {...listeners}
        onClick={(e) => e.stopPropagation()}
        className="p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-grab active:cursor-grabbing shrink-0 opacity-50 group-hover:opacity-100 transition-opacity touch-none"
        title="Drag to reorder"
        aria-label={`Reorder ${track.title}`}
      >
        <GripVertical size={13} />
      </button>

      <div className="w-5 text-center shrink-0 flex items-center justify-center">
        {isCurrent && isPlaying ? (
          <PlayingBars className="h-3 text-[var(--accent)]" />
        ) : (
          <span
            className={`text-[11px] tabular-nums ${
              isCurrent ? "text-[var(--accent)] font-bold" : "text-[var(--text-muted)]"
            }`}
          >
            {index + 1}
          </span>
        )}
      </div>

      <CoverArt
        coverPath={track.coverPath}
        alt={track.title}
        className="w-9 h-9 rounded-lg shadow-sm"
        iconSize={15}
        gloss
      />

      <div className="min-w-0 flex-1">
        <div
          className={`text-xs font-semibold truncate ${
            isCurrent ? "text-[var(--accent)]" : "text-[var(--text-primary)]"
          }`}
        >
          {track.title}
        </div>
        <div className="text-[11px] text-[var(--text-muted)] truncate">{track.artist}</div>
      </div>

      <span className="text-[10.5px] tabular-nums text-[var(--text-muted)] shrink-0">
        {formatTime(track.durationSec)}
      </span>

      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          void playerActions.removeQueueTrack(queueId, index);
        }}
        className="p-1 rounded-md text-[var(--text-muted)] hover:text-rose-400 hover:bg-rose-500/12 opacity-0 group-hover:opacity-100 transition shrink-0"
        title="Remove from Queue"
        aria-label={`Remove ${track.title} from queue`}
      >
        <X size={13} />
      </button>
    </div>
  );
}

function QueueDragPreview({
  index,
  track,
  isCurrent,
  isPlaying,
}: {
  index: number;
  track: Track;
  isCurrent: boolean;
  isPlaying: boolean;
}) {
  return (
    <div className="pointer-events-none w-full flex items-center gap-2 px-3 py-2 rounded-2xl glass-popover border-[rgba(var(--accent-rgb),0.5)] shadow-[0_22px_50px_rgba(0,0,0,0.48),0_0_24px_rgba(var(--accent-rgb),0.22)] scale-[1.02]">
      <span className="p-0.5 text-[var(--accent)] shrink-0">
        <GripVertical size={13} />
      </span>

      <div className="w-5 text-center shrink-0 flex items-center justify-center">
        {isCurrent && isPlaying ? (
          <PlayingBars className="h-3 text-[var(--accent)]" />
        ) : (
          <span
            className={`text-[11px] tabular-nums ${
              isCurrent ? "text-[var(--accent)] font-bold" : "text-[var(--text-secondary)]"
            }`}
          >
            {index + 1}
          </span>
        )}
      </div>

      <CoverArt
        coverPath={track.coverPath}
        alt={track.title}
        className="w-9 h-9 rounded-lg shadow-md"
        iconSize={15}
        gloss
      />

      <div className="min-w-0 flex-1">
        <div
          className={`text-xs font-semibold truncate ${
            isCurrent ? "text-[var(--accent)]" : "text-[var(--text-primary)]"
          }`}
        >
          {track.title}
        </div>
        <div className="text-[11px] text-[var(--text-secondary)] truncate">{track.artist}</div>
      </div>

      <span className="text-[10.5px] tabular-nums text-[var(--text-secondary)] shrink-0">
        {formatTime(track.durationSec)}
      </span>
    </div>
  );
}

export function QueueDrawer() {
  const open = usePlayerStore((s) => s.queueDrawerOpen);
  const queues = usePlayerStore((s) => s.queues);
  const activeQueueId = usePlayerStore((s) => s.player.activeQueueId);
  const currentIndex = usePlayerStore((s) => s.player.currentIndex);
  const isPlaying = usePlayerStore((s) => s.player.isPlaying);

  const [createOpen, setCreateOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  const [activeDragId, setActiveDragId] = useState<string | null>(null);
  const [optimisticReorder, setOptimisticReorder] = useState<{
    queueId: string;
    baseTrackIds: string[];
    trackIds: string[];
    currentIndex: number;
  } | null>(null);

  const actionsMenuRef = useRef<HTMLDivElement>(null);
  const pillsScrollRef = useRef<HTMLDivElement>(null);
  const pillRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [scrollState, setScrollState] = useState({ canLeft: false, canRight: false });

  const keyPoolRef = useRef<KeyPool>({
    queueId: "",
    trackIds: [],
    keys: [],
    nextUid: 1,
  });
  const pendingMoveRef = useRef<PendingMove | null>(null);

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 5 },
    }),
  );

  const trackMap = useTrackMap();

  const activeQueue = queues.find((q) => q.id === activeQueueId) ?? queues[0] ?? null;

  const useOptimistic =
    Boolean(optimisticReorder) &&
    Boolean(activeQueue) &&
    optimisticReorder!.queueId === activeQueue!.id &&
    arraysEqual(optimisticReorder!.baseTrackIds, activeQueue!.trackIds);

  const effectiveTrackIds = useMemo(
    () => (useOptimistic ? optimisticReorder!.trackIds : activeQueue?.trackIds ?? []),
    [useOptimistic, optimisticReorder, activeQueue?.trackIds],
  );

  const effectiveCurrentIndex = useOptimistic ? optimisticReorder!.currentIndex : currentIndex;

  const keyPool = useMemo(
    () =>
      reconcileQueueKeys(
        keyPoolRef.current,
        activeQueue?.id ?? "",
        effectiveTrackIds,
        pendingMoveRef.current,
      ),
    [activeQueue?.id, effectiveTrackIds],
  );

  useLayoutEffect(() => {
    keyPoolRef.current = keyPool;
    if (
      pendingMoveRef.current &&
      pendingMoveRef.current.queueId === keyPool.queueId &&
      arraysEqual(pendingMoveRef.current.expectedIds, keyPool.trackIds)
    ) {
      pendingMoveRef.current = null;
    }
  }, [keyPool]);

  const queueItems = useMemo(() => {
    return effectiveTrackIds
      .map((tid, idx) => {
        const track = trackMap.get(tid);
        if (!track) return null;
        return {
          sortableId: keyPool.keys[idx] ?? `${activeQueue?.id ?? "q"}::fallback::${idx}`,
          index: idx,
          track,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }, [effectiveTrackIds, keyPool.keys, trackMap, activeQueue?.id]);

  // Close actions menu when drawer closes or active queue switches
  useEffect(() => {
    if (!open) {
      setActionsMenuOpen(false);
      setActiveDragId(null);
    }
  }, [open]);

  useEffect(() => {
    setActionsMenuOpen(false);
    setActiveDragId(null);
  }, [activeQueue?.id]);

  // Outside-click & Escape closing for queue actions popover
  useEffect(() => {
    if (!actionsMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!actionsMenuRef.current?.contains(e.target as Node)) {
        setActionsMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setActionsMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [actionsMenuOpen]);

  const listScrollRef = useRef<HTMLDivElement>(null);
  const sortableIds = useMemo(() => queueItems.map((i) => i.sortableId), [queueItems]);
  const rowVirtualizer = useVirtualizer({
    count: queueItems.length,
    getScrollElement: () => listScrollRef.current,
    estimateSize: () => 56,
    overscan: 8,
    getItemKey: (idx) => queueItems[idx]?.sortableId ?? idx,
  });

  useEffect(() => {
    if (open) {
      rowVirtualizer.measure();
    }
  }, [open, rowVirtualizer]);

  // Monitor horizontal overflow of queue switcher pills
  const updatePillScrollState = useCallback(() => {
    const el = pillsScrollRef.current;
    if (!el) {
      setScrollState({ canLeft: false, canRight: false });
      return;
    }
    const maxScroll = el.scrollWidth - el.clientWidth;
    const canLeft = el.scrollLeft > 4;
    const canRight = maxScroll > 4 && el.scrollLeft < maxScroll - 4;
    setScrollState((prev) =>
      prev.canLeft === canLeft && prev.canRight === canRight ? prev : { canLeft, canRight },
    );
  }, []);

  useEffect(() => {
    updatePillScrollState();
    const el = pillsScrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(updatePillScrollState);
    ro.observe(el);
    return () => ro.disconnect();
  }, [updatePillScrollState, queues.length, open]);

  // Ensure active queue pill scrolls smoothly into view when switched or created
  useEffect(() => {
    if (!open || !activeQueue?.id) return;
    const pill = pillRefs.current.get(activeQueue.id);
    if (pill) {
      pill.scrollIntoView({ behavior: "smooth", inline: "nearest", block: "nearest" });
    }
  }, [activeQueue?.id, queues.length, open]);

  const scrollPillsBy = (delta: number) => {
    const el = pillsScrollRef.current;
    if (!el) return;
    el.scrollBy({ left: delta, behavior: "smooth" });
  };

  const handleDragStart = (event: DragStartEvent) => {
    setActiveDragId(String(event.active.id));
  };

  const handleDragCancel = () => {
    setActiveDragId(null);
  };

  const handleDragEnd = async (event: DragEndEvent) => {
    setActiveDragId(null);
    if (!activeQueue) return;
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldItem = queueItems.find((item) => item.sortableId === active.id);
    const newItem = queueItems.find((item) => item.sortableId === over.id);
    if (!oldItem || !newItem || oldItem.index === newItem.index) return;

    const fromIdx = oldItem.index;
    const toIdx = newItem.index;
    const baseIds = activeQueue.trackIds;
    const nextIds = arrayMove(baseIds, fromIdx, toIdx);

    let nextCur = currentIndex;
    if (nextCur === fromIdx) {
      nextCur = toIdx;
    } else if (fromIdx < nextCur && toIdx >= nextCur) {
      nextCur -= 1;
    } else if (fromIdx > nextCur && toIdx <= nextCur) {
      nextCur += 1;
    }

    pendingMoveRef.current = {
      queueId: activeQueue.id,
      fromIdx,
      toIdx,
      expectedIds: nextIds,
    };
    setOptimisticReorder({
      queueId: activeQueue.id,
      baseTrackIds: baseIds,
      trackIds: nextIds,
      currentIndex: nextCur,
    });

    try {
      await playerActions.reorderQueueTrack(activeQueue.id, fromIdx, toIdx);
    } finally {
      setOptimisticReorder(null);
    }
  };

  const totalDur = queueItems.reduce((acc, item) => acc + item.track.durationSec, 0);
  const activeDragItem = activeDragId
    ? queueItems.find((i) => i.sortableId === activeDragId) ?? null
    : null;

  return (
    <aside
      aria-hidden={!open}
      className={`shrink-0 h-full overflow-hidden transition-[width,opacity,visibility] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] bg-[var(--bg-sidebar)] backdrop-blur-2xl select-none ${
        open
          ? "w-[340px] opacity-100 border-l border-[var(--border-subtle)] visible"
          : "w-0 opacity-0 border-l-0 invisible pointer-events-none"
      }`}
    >
      <div className="w-[340px] h-full flex flex-col">
        {/* Header + Multi-Queue Switcher Tabs */}
        <div className="px-3.5 pt-3.5 pb-2.5 border-b border-[var(--border-subtle)] space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="text-xs font-bold uppercase tracking-[0.07em] text-[var(--text-secondary)]">
                Playing Next
              </h2>
              {activeQueue && (
                <QueuePositionMeta count={queueItems.length} totalDur={totalDur} />
              )}
            </div>

            <div ref={actionsMenuRef} className="flex items-center gap-1 relative shrink-0">
              <button
                type="button"
                onClick={() => {
                  setActionsMenuOpen(false);
                  setCreateOpen(true);
                }}
                className="p-1.5 rounded-full bg-[var(--bg-surface)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] text-[var(--accent)] active:scale-90 transition"
                title="Create New Queue"
                aria-label="Create New Queue"
              >
                <Plus size={14} />
              </button>

              {activeQueue && (
                <button
                  type="button"
                  onClick={() => setActionsMenuOpen((v) => !v)}
                  aria-expanded={actionsMenuOpen}
                  className={`p-1.5 rounded-full border active:scale-90 transition ${
                    actionsMenuOpen
                      ? "bg-[var(--bg-active)] border-[var(--border-strong)] text-[var(--text-primary)]"
                      : "bg-[var(--bg-surface)] border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                  title="Queue Options"
                  aria-label="Queue Options"
                >
                  <MoreVertical size={14} />
                </button>
              )}

              {actionsMenuOpen && activeQueue && (
                <div className="absolute right-0 top-full mt-2 w-48 py-1.5 rounded-2xl glass-popover animate-pop-in z-40 text-xs">
                  <button
                    type="button"
                    onClick={() => {
                      setActionsMenuOpen(false);
                      setRenameOpen(true);
                    }}
                    className="w-full px-3.5 py-2 flex items-center gap-2.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
                  >
                    <Pencil size={13} className="text-[var(--text-secondary)]" />
                    Rename Queue
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setActionsMenuOpen(false);
                      void playerActions.duplicateQueue(activeQueue.id);
                    }}
                    className="w-full px-3.5 py-2 flex items-center gap-2.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
                  >
                    <Copy size={13} className="text-[var(--text-secondary)]" />
                    Duplicate Queue
                  </button>
                  <button
                    type="button"
                    disabled={queueItems.length === 0}
                    onClick={() => {
                      setActionsMenuOpen(false);
                      void playerActions.clearQueue(activeQueue.id);
                    }}
                    className="w-full px-3.5 py-2 flex items-center gap-2.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 disabled:pointer-events-none transition"
                  >
                    <Eraser size={13} className="text-[var(--text-secondary)]" />
                    Clear Tracks
                  </button>
                  {queues.length > 1 && (
                    <>
                      <div className="my-1 border-t border-[var(--border-subtle)]" />
                      <button
                        type="button"
                        onClick={() => {
                          setActionsMenuOpen(false);
                          void playerActions.deleteQueue(activeQueue.id);
                        }}
                        className="w-full px-3.5 py-2 flex items-center gap-2.5 text-left text-rose-400 hover:bg-rose-500/12 transition"
                      >
                        <Trash2 size={13} />
                        Delete Queue
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Horizontal Scrollable Queue Pills with Overflow Controls */}
          <div className="relative group/pills">
            {scrollState.canLeft && (
              <button
                type="button"
                onClick={() => scrollPillsBy(-140)}
                className="absolute left-0 top-1/2 -translate-y-1/2 z-10 h-7 w-7 flex items-center justify-start pl-0.5 rounded-l-lg bg-gradient-to-r from-[var(--bg-sidebar)] via-[var(--bg-sidebar)]/90 to-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition"
                title="Scroll queues left"
                aria-label="Scroll queues left"
              >
                <ChevronLeft size={14} />
              </button>
            )}

            <div
              ref={pillsScrollRef}
              onScroll={updatePillScrollState}
              onWheel={(e) => {
                const el = pillsScrollRef.current;
                if (!el || el.scrollWidth <= el.clientWidth) return;
                if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                  el.scrollLeft += e.deltaY;
                }
              }}
              className="flex items-center gap-1.5 overflow-x-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              {queues.map((q) => {
                const isActive = q.id === activeQueue?.id;
                return (
                  <button
                    key={q.id}
                    ref={(el) => {
                      if (el) pillRefs.current.set(q.id, el);
                      else pillRefs.current.delete(q.id);
                    }}
                    type="button"
                    onClick={() => void playerActions.switchQueue(q.id)}
                    style={
                      isActive
                        ? {
                            background:
                              "linear-gradient(135deg, var(--accent), rgba(var(--accent-2-rgb), 0.92))",
                            boxShadow: "0 4px 16px rgba(var(--accent-rgb), 0.36)",
                          }
                        : undefined
                    }
                    className={`shrink-0 inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium border transition-all duration-200 ${
                      isActive
                        ? "border-transparent text-[var(--accent-on)]"
                        : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]"
                    }`}
                    title={`${q.name} (${q.trackIds.length} tracks · Saved @ ${formatTime(q.savedPositionSec)})`}
                  >
                    <span className="max-w-[110px] truncate">{q.name}</span>
                    <span
                      className={`px-1.5 py-[1px] rounded-full text-[10px] tabular-nums leading-tight ${
                        isActive
                          ? "bg-white/22 text-white"
                          : "bg-[var(--bg-elevated)] text-[var(--text-muted)]"
                      }`}
                    >
                      {q.trackIds.length}
                    </span>
                  </button>
                );
              })}
            </div>

            {scrollState.canRight && (
              <button
                type="button"
                onClick={() => scrollPillsBy(140)}
                className="absolute right-0 top-1/2 -translate-y-1/2 z-10 h-7 w-7 flex items-center justify-end pr-0.5 rounded-r-lg bg-gradient-to-l from-[var(--bg-sidebar)] via-[var(--bg-sidebar)]/90 to-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition"
                title="Scroll queues right"
                aria-label="Scroll queues right"
              >
                <ChevronRight size={14} />
              </button>
            )}
          </div>
        </div>

        {/* Queue Track List (DnD Reorderable with Elevated DragOverlay) */}
        <div ref={listScrollRef} className="flex-1 overflow-y-auto p-2">
          {queueItems.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center px-6 py-10 space-y-3">
              <div className="w-11 h-11 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--text-muted)] shadow-sm">
                <ListMusic size={20} />
              </div>
              <div className="space-y-1">
                <div className="text-xs font-semibold text-[var(--text-secondary)]">
                  Queue is empty
                </div>
                <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
                  Play any song from your library, or right-click tracks to enqueue into any
                  independent queue.
                </p>
              </div>
            </div>
          ) : (
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragStart={handleDragStart}
              onDragCancel={handleDragCancel}
              onDragEnd={(e) => void handleDragEnd(e)}
            >
              <SortableContext
                items={sortableIds}
                strategy={verticalListSortingStrategy}
              >
                <div
                  style={{
                    height: `${rowVirtualizer.getTotalSize()}px`,
                    width: "100%",
                    position: "relative",
                  }}
                >
                  {rowVirtualizer.getVirtualItems().map((vRow) => {
                    const item = queueItems[vRow.index];
                    if (!item || !activeQueue) return null;
                    return (
                      <div
                        key={vRow.key}
                        data-index={vRow.index}
                        ref={rowVirtualizer.measureElement}
                        className="pb-0.5"
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          transform: `translateY(${vRow.start}px)`,
                        }}
                      >
                        <SortableQueueRow
                          sortableId={item.sortableId}
                          index={item.index}
                          track={item.track}
                          isCurrent={item.index === effectiveCurrentIndex}
                          isPlaying={isPlaying}
                          queueId={activeQueue.id}
                        />
                      </div>
                    );
                  })}
                </div>
              </SortableContext>

              <DragOverlay adjustScale={false} zIndex={60} dropAnimation={DROP_ANIMATION}>
                {activeDragItem ? (
                  <QueueDragPreview
                    index={activeDragItem.index}
                    track={activeDragItem.track}
                    isCurrent={activeDragItem.index === effectiveCurrentIndex}
                    isPlaying={isPlaying}
                  />
                ) : null}
              </DragOverlay>
            </DndContext>
          )}
        </div>
      </div>

      <TextPromptModal
        open={createOpen}
        title="Create Independent Queue"
        placeholder="e.g. Workout, Late Night, Chill..."
        confirmLabel="Create"
        onCancel={() => setCreateOpen(false)}
        onConfirm={(name) => {
          setCreateOpen(false);
          void playerActions.createQueue(name);
        }}
      />

      <TextPromptModal
        open={renameOpen}
        title="Rename Queue"
        initialValue={activeQueue?.name ?? ""}
        confirmLabel="Rename"
        onCancel={() => setRenameOpen(false)}
        onConfirm={(name) => {
          setRenameOpen(false);
          if (activeQueue) {
            void playerActions.renameQueue(activeQueue.id, name);
          }
        }}
      />
    </aside>
  );
}
