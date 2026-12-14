import { AlertTriangle, Folder, FolderMinus, FolderPlus, RefreshCw, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { playerActions, usePlayerStore } from "../store/usePlayerStore";
import { getFolderBaseName, isPathUnderFolder } from "../utils/path";

interface TextPromptModalProps {
  open: boolean;
  title: string;
  subtitle?: string;
  placeholder?: string;
  initialValue?: string;
  confirmLabel?: string;
  onCancel: () => void;
  onConfirm: (value: string) => void;
}

export function TextPromptModal({
  open,
  title,
  subtitle,
  placeholder = "Enter name...",
  initialValue = "",
  confirmLabel = "Save",
  onCancel,
  onConfirm,
}: TextPromptModalProps) {
  const [val, setVal] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setVal(initialValue);
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 20);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, initialValue, onCancel]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-md p-4"
      onClick={onCancel}
    >
      <div
        className="w-full max-w-sm rounded-2xl glass-popover animate-modal-in p-5 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
              {title}
            </h3>
            {subtitle && (
              <p className="text-xs text-[var(--text-secondary)] mt-0.5">{subtitle}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
            aria-label="Close"
          >
            <X size={16} />
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            const trimmed = val.trim();
            if (trimmed) onConfirm(trimmed);
          }}
          className="space-y-4"
        >
          <input
            ref={inputRef}
            type="text"
            value={val}
            onChange={(e) => setVal(e.target.value)}
            placeholder={placeholder}
            className="w-full px-3.5 py-2.5 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[rgba(var(--accent-rgb),0.18)] focus:outline-none text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition"
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={onCancel}
              className="px-3.5 py-1.5 rounded-xl text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!val.trim()}
              className="px-4 py-1.5 rounded-xl text-xs font-semibold text-[var(--accent-on)] bg-[var(--accent)] hover:opacity-90 disabled:opacity-40 shadow-[0_6px_18px_rgba(var(--accent-rgb),0.32)] transition"
            >
              {confirmLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface ConfirmModalProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ConfirmModal({
  open,
  title,
  description,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  destructive = false,
  onCancel,
  onConfirm,
}: ConfirmModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, onCancel]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-md p-4"
      onClick={onCancel}
    >
      <div
        className="w-full max-w-sm rounded-2xl glass-popover animate-modal-in p-5 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          {destructive && (
            <div className="w-9 h-9 rounded-xl bg-rose-500/15 border border-rose-500/25 text-rose-400 flex items-center justify-center shrink-0">
              <AlertTriangle size={17} />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
              {title}
            </h3>
            <p className="text-xs text-[var(--text-secondary)] mt-1 leading-relaxed">
              {description}
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="p-1 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition shrink-0"
            aria-label="Close"
          >
            <X size={15} />
          </button>
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onCancel}
            className="px-3.5 py-1.5 rounded-xl text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className={`px-4 py-1.5 rounded-xl text-xs font-semibold transition ${
              destructive
                ? "bg-rose-500 text-white hover:bg-rose-600 shadow-[0_6px_18px_rgba(244,63,94,0.35)]"
                : "bg-[var(--accent)] text-[var(--accent-on)] hover:opacity-90 shadow-[0_6px_18px_rgba(var(--accent-rgb),0.32)]"
            }`}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export function FolderManagerModal() {
  const open = usePlayerStore((s) => s.folderManagerOpen);
  const folders = usePlayerStore((s) => s.folders);
  const tracks = usePlayerStore((s) => s.tracks);
  const scanProgress = usePlayerStore((s) => s.scanProgress);
  const [confirmRemoveFolder, setConfirmRemoveFolder] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setConfirmRemoveFolder(null);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (confirmRemoveFolder) {
          setConfirmRemoveFolder(null);
        } else {
          playerActions.setFolderManagerOpen(false);
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, confirmRemoveFolder]);

  const folderCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const f of folders) {
      map.set(
        f,
        tracks.filter((t) => isPathUnderFolder(t.folderPath, f)).length,
      );
    }
    return map;
  }, [folders, tracks]);

  if (!open) return null;

  const scanPct =
    scanProgress && scanProgress.total > 0
      ? Math.min(100, Math.round((scanProgress.scanned / scanProgress.total) * 100))
      : 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-md p-4"
      onClick={() => playerActions.setFolderManagerOpen(false)}
    >
      <div
        className="w-full max-w-lg rounded-2xl glass-popover animate-modal-in overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--border-subtle)]">
          <div>
            <h3 className="text-base font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
              Music Library Folders
            </h3>
            <p className="text-xs text-[var(--text-secondary)] mt-0.5 tabular-nums">
              {folders.length} watched folder{folders.length === 1 ? "" : "s"} · {tracks.length}{" "}
              indexed tracks
            </p>
          </div>
          <button
            type="button"
            onClick={() => playerActions.setFolderManagerOpen(false)}
            className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        {scanProgress && (
          <div className="px-5 py-3 bg-[rgba(var(--accent-rgb),0.08)] border-b border-[rgba(var(--accent-rgb),0.2)] space-y-1.5">
            <div className="flex items-center justify-between text-[11px] font-medium">
              <span className="text-[var(--text-primary)] truncate max-w-[75%]" title={scanProgress.currentFile}>
                Scanning: {scanProgress.currentFile || "Preparing..."}
              </span>
              <span className="tabular-nums text-[var(--accent)] font-semibold">
                {scanProgress.scanned}/{scanProgress.total} ({scanPct}%)
              </span>
            </div>
            <div className="h-1.5 rounded-full bg-[var(--bg-elevated)] overflow-hidden">
              <div
                className="h-full rounded-full bg-[var(--accent)] transition-all duration-200"
                style={{ width: `${scanPct}%` }}
              />
            </div>
          </div>
        )}

        <div className="p-5 space-y-2.5 max-h-[55vh] overflow-y-auto">
          {folders.length === 0 ? (
            <div className="py-10 px-6 text-center rounded-2xl border border-dashed border-[var(--border-strong)] bg-[var(--bg-elevated)]/40 space-y-2.5">
              <div className="w-11 h-11 rounded-2xl bg-[rgba(var(--accent-rgb),0.14)] text-[var(--accent)] flex items-center justify-center mx-auto">
                <FolderPlus size={20} />
              </div>
              <div className="text-sm font-semibold text-[var(--text-primary)]">
                No music folders connected
              </div>
              <p className="text-xs text-[var(--text-secondary)] max-w-xs mx-auto leading-relaxed">
                Click &ldquo;Add Folder&rdquo; to index your FLAC, MP3, M4A, WAV & OGG collection.
              </p>
            </div>
          ) : (
            folders.map((folder) => {
              const count = folderCounts.get(folder) ?? 0;
              return (
                <div
                  key={folder}
                  className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] transition"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-8 h-8 rounded-lg bg-[rgba(var(--accent-rgb),0.14)] text-[var(--accent)] flex items-center justify-center shrink-0">
                      <Folder size={15} />
                    </div>
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-[var(--text-primary)] truncate">
                        {getFolderBaseName(folder)}
                      </div>
                      <div
                        className="text-[11px] text-[var(--text-muted)] truncate"
                        title={folder}
                      >
                        {folder}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="px-2 py-0.5 rounded-full bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[10.5px] font-medium tabular-nums text-[var(--text-secondary)]">
                      {count} {count === 1 ? "song" : "songs"}
                    </span>
                    <button
                      type="button"
                      onClick={() => setConfirmRemoveFolder(folder)}
                      className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-rose-400 hover:bg-rose-500/12 transition"
                      title="Remove folder"
                    >
                      <FolderMinus size={15} />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between px-5 py-3.5 bg-[var(--bg-elevated)]/60 border-t border-[var(--border-subtle)]">
          <button
            type="button"
            disabled={Boolean(scanProgress) || folders.length === 0}
            onClick={() => void playerActions.rescanLibrary()}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-medium text-[var(--text-primary)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-40 transition"
          >
            <RefreshCw size={14} className={scanProgress ? "animate-spin text-[var(--accent)]" : ""} />
            {scanProgress ? "Scanning..." : "Rescan All"}
          </button>
          <button
            type="button"
            onClick={() => void playerActions.addFoldersViaDialog()}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-xl text-xs font-semibold text-[var(--accent-on)] bg-[var(--accent)] hover:opacity-90 shadow-[0_6px_18px_rgba(var(--accent-rgb),0.32)] transition"
          >
            <FolderPlus size={14} />
            Add Folder
          </button>
        </div>
      </div>

      <ConfirmModal
        open={Boolean(confirmRemoveFolder)}
        title={`Remove "${confirmRemoveFolder ? getFolderBaseName(confirmRemoveFolder) : ""}"?`}
        description={`This removes "${confirmRemoveFolder ?? ""}" and its indexed tracks from your Musicolet library. Your audio files on disk will NOT be deleted.`}
        confirmLabel="Remove Folder"
        destructive
        onCancel={() => setConfirmRemoveFolder(null)}
        onConfirm={() => {
          if (confirmRemoveFolder) {
            void playerActions.removeFolder(confirmRemoveFolder);
          }
          setConfirmRemoveFolder(null);
        }}
      />
    </div>
  );
}
