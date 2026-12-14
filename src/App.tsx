import { AlertCircle, CheckCircle2, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { ContextMenu } from "./components/ContextMenu";
import { EqualizerView } from "./components/EqualizerView";
import { LibraryView } from "./components/LibraryView";
import { NowPlayingModal } from "./components/NowPlayingModal";
import { PlayerBar } from "./components/PlayerBar";
import { FolderManagerModal } from "./components/PromptModal";
import { QueueDrawer } from "./components/QueueDrawer";
import { Sidebar } from "./components/Sidebar";
import { SleepTimerModal } from "./components/SleepTimerModal";
import { TagEditorModal } from "./components/TagEditorModal";
import { TopBar } from "./components/TopBar";
import {
  getPlaybackPositionSec,
  getStoreSnapshot,
  playerActions,
  usePlayerStore,
} from "./store/usePlayerStore";

export function App() {
  const searchInputRef = useRef<HTMLInputElement>(null);
  const toast = usePlayerStore((s) => s.toast);
  const activeNav = usePlayerStore((s) => s.activeNav);

  useEffect(() => {
    void playerActions.bootstrap();
    let active = true;
    let cleanup: (() => void) | undefined;
    void playerActions
      .initEventListeners()
      .then((fn) => {
        if (active) {
          cleanup = fn;
        } else {
          fn();
        }
      })
      .catch(() => {});
    return () => {
      active = false;
      if (cleanup) cleanup();
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const snap = getStoreSnapshot();
      const target = e.target instanceof Element ? e.target : null;
      const tag = target?.tagName ?? "";
      const inputType = target instanceof HTMLInputElement ? target.type : "";
      const isSliderTarget =
        (target instanceof HTMLInputElement && inputType === "range") ||
        target?.getAttribute("role") === "slider";
      const isTextOrControlEditing =
        Boolean(target) &&
        ((target instanceof HTMLInputElement && inputType !== "range") ||
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          (target instanceof HTMLElement && target.isContentEditable));
      const hasBlockingModal = Boolean(
        snap.tagEditorTrackId ||
          snap.sleepTimerOpen ||
          snap.folderManagerOpen ||
          snap.contextMenu ||
          document.querySelector(".fixed.inset-0.z-50"),
      );

      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
        if (hasBlockingModal || (snap.nowPlayingOpen && isTextOrControlEditing)) return;
        e.preventDefault();
        if (snap.nowPlayingOpen) {
          playerActions.setNowPlayingOpen(false);
        }
        window.requestAnimationFrame(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        });
        return;
      }

      if (e.defaultPrevented || isTextOrControlEditing || hasBlockingModal) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.code === "Space") {
        e.preventDefault();
        if (!e.repeat) {
          void playerActions.togglePause();
        }
        return;
      }

      if (isSliderTarget) return;

      const currentTrack = snap.player.currentTrackId
        ? (snap.trackMap.get(snap.player.currentTrackId) ?? null)
        : null;
      const maxDuration = Math.max(snap.player.durationSec, currentTrack?.durationSec ?? 0);
      const curPos = getPlaybackPositionSec();

      if (e.key === "ArrowLeft" && e.shiftKey) {
        if (!snap.player.currentTrackId) return;
        e.preventDefault();
        void playerActions.jump(-10);
      } else if (e.key === "ArrowRight" && e.shiftKey) {
        if (!snap.player.currentTrackId) return;
        e.preventDefault();
        void playerActions.jump(10);
      } else if (e.key === "ArrowLeft" && !e.shiftKey) {
        if (!snap.player.currentTrackId) return;
        e.preventDefault();
        void playerActions.seek(Math.max(0, curPos - 5));
      } else if (e.key === "ArrowRight" && !e.shiftKey) {
        if (!snap.player.currentTrackId) return;
        e.preventDefault();
        const nextPos = curPos + 5;
        const clamped = maxDuration > 0 ? Math.min(maxDuration, nextPos) : nextPos;
        void playerActions.seek(clamped);
      } else if (e.key === "ArrowUp" && !e.shiftKey) {
        e.preventDefault();
        void playerActions.setVolume(Math.min(1, snap.player.volume + 0.05));
      } else if (e.key === "ArrowDown" && !e.shiftKey) {
        e.preventDefault();
        void playerActions.setVolume(Math.max(0, snap.player.volume - 0.05));
      } else if (e.key.toLowerCase() === "m" && !e.shiftKey) {
        e.preventDefault();
        if (!e.repeat) {
          void playerActions.toggleMute();
        }
      } else if (e.key.toLowerCase() === "l" && !e.shiftKey) {
        e.preventDefault();
        if (!e.repeat && snap.player.currentTrackId) {
          playerActions.setNowPlayingOpen(!snap.nowPlayingOpen, "lyrics");
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div className="relative h-screen w-screen flex flex-col overflow-hidden bg-[var(--bg-base)] text-[var(--text-primary)]">
      <div className="ambient-app-canvas absolute inset-0 pointer-events-none" />
      <div className="relative flex-1 flex min-h-0 overflow-hidden z-10 border-b border-[var(--border-subtle)]/60">
        <Sidebar />
        <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
          <TopBar searchInputRef={searchInputRef} />
          <main className="flex-1 min-h-0 overflow-y-auto px-7 py-6 pb-8 scroll-smooth">
            {activeNav === "equalizer" ? <EqualizerView /> : <LibraryView />}
          </main>
        </div>
        <QueueDrawer />
      </div>

      <PlayerBar />

      <NowPlayingModal />
      <TagEditorModal />
      <SleepTimerModal />
      <FolderManagerModal />
      <ContextMenu />

      {toast && (
        <div
          key={toast.id}
          role="status"
          aria-live="polite"
          className={`fixed bottom-[114px] right-6 z-50 inline-flex items-center gap-2 pl-3.5 pr-2 py-2 rounded-2xl text-xs font-medium animate-toast-in text-left ${
            toast.kind === "error"
              ? "bg-rose-950/92 border border-rose-400/45 text-rose-100 shadow-[0_18px_40px_rgba(0,0,0,0.48)] backdrop-blur-2xl"
              : "glass-popover text-[var(--text-primary)]"
          }`}
        >
          {toast.kind === "error" ? (
            <AlertCircle size={14} className="text-rose-400 shrink-0" />
          ) : (
            <CheckCircle2 size={14} className="text-[var(--accent)] shrink-0" />
          )}
          <span className="max-w-xs truncate">{toast.message}</span>
          <button
            type="button"
            onClick={() => playerActions.dismissToast()}
            title="Dismiss notification"
            aria-label="Dismiss notification"
            className="p-1 rounded-lg opacity-70 hover:opacity-100 hover:bg-white/10 transition cursor-pointer shrink-0"
          >
            <X size={13} />
          </button>
        </div>
      )}
    </div>
  );
}

export default App;
