import { AlertCircle, Disc3, ImagePlus, Save, Sparkles, Tag, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { coverSrc, pickCoverImage } from "../api";
import { playerActions, usePlayerStore } from "../store/usePlayerStore";
import { CoverArt } from "./CoverArt";
import { ConfirmModal } from "./PromptModal";

interface FormErrors {
  title?: string;
  year?: string;
  trackNumber?: string;
}

export function TagEditorModal() {
  const trackId = usePlayerStore((s) => s.tagEditorTrackId);
  const tracks = usePlayerStore((s) => s.tracks);
  const track = tracks.find((t) => t.id === trackId) ?? null;

  const [title, setTitle] = useState("");
  const [artist, setArtist] = useState("");
  const [album, setAlbum] = useState("");
  const [albumArtist, setAlbumArtist] = useState("");
  const [genre, setGenre] = useState("");
  const [year, setYear] = useState("");
  const [trackNumber, setTrackNumber] = useState("");
  const [newCoverPath, setNewCoverPath] = useState<string | null>(null);
  const [removeCover, setRemoveCover] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState<FormErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [coverLoadError, setCoverLoadError] = useState(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);

  const activeTrackIdRef = useRef<string | null>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    activeTrackIdRef.current = track?.id ?? null;
    setSaving(false);
    setErrors({});
    setSubmitError(null);
    setCoverLoadError(false);
    setConfirmDiscardOpen(false);

    if (!track) {
      setTitle("");
      setArtist("");
      setAlbum("");
      setAlbumArtist("");
      setGenre("");
      setYear("");
      setTrackNumber("");
      setNewCoverPath(null);
      setRemoveCover(false);
      return;
    }

    setTitle(track.title);
    setArtist(track.artist);
    setAlbum(track.album);
    setAlbumArtist(track.albumArtist);
    setGenre(track.genre);
    setYear(track.year ? String(track.year) : "");
    setTrackNumber(track.trackNumber ? String(track.trackNumber) : "");
    setNewCoverPath(null);
    setRemoveCover(false);

    const focusTimer = window.setTimeout(() => {
      titleInputRef.current?.focus();
    }, 25);
    return () => window.clearTimeout(focusTimer);
  }, [track?.id]);

  const isDirty = Boolean(
    track &&
      (title !== track.title ||
        artist !== track.artist ||
        album !== track.album ||
        albumArtist !== track.albumArtist ||
        genre !== track.genre ||
        year !== (track.year ? String(track.year) : "") ||
        trackNumber !== (track.trackNumber ? String(track.trackNumber) : "") ||
        newCoverPath !== null ||
        removeCover),
  );

  // Escape handling (capture phase so lower modals never close simultaneously)
  useEffect(() => {
    if (!track) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (confirmDiscardOpen) {
          setConfirmDiscardOpen(false);
        } else if (!saving) {
          if (isDirty) {
            setConfirmDiscardOpen(true);
          } else {
            playerActions.setTagEditorTrackId(null);
          }
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [track, saving, isDirty, confirmDiscardOpen]);

  const previewSrc = useMemo(() => {
    if (!track || removeCover) return null;
    if (newCoverPath) return coverSrc(newCoverPath);
    return coverSrc(track.coverPath);
  }, [track, removeCover, newCoverPath]);

  useEffect(() => {
    setCoverLoadError(false);
  }, [previewSrc]);

  if (!track) return null;

  const attemptClose = () => {
    if (saving) return;
    if (isDirty) {
      setConfirmDiscardOpen(true);
    } else {
      playerActions.setTagEditorTrackId(null);
    }
  };

  const handleChooseCover = async () => {
    if (saving) return;
    const targetId = track.id;
    const picked = await pickCoverImage();
    if (!picked || activeTrackIdRef.current !== targetId) return;
    setNewCoverPath(picked);
    setRemoveCover(false);
    setCoverLoadError(false);
    setSubmitError(null);
  };

  const validate = (): {
    valid: boolean;
    parsedYear: number | null;
    parsedNum: number | null;
  } => {
    const nextErrors: FormErrors = {};
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      nextErrors.title = "Track title cannot be empty";
    }

    let parsedYear: number | null = null;
    const yearTrim = year.trim();
    if (yearTrim) {
      if (!/^\d+$/.test(yearTrim)) {
        nextErrors.year = "Enter a 4-digit year (1000–2100)";
      } else {
        const y = Number(yearTrim);
        if (!Number.isInteger(y) || y < 1000 || y > 2100) {
          nextErrors.year = "Year must be between 1000 and 2100";
        } else {
          parsedYear = y;
        }
      }
    }

    let parsedNum: number | null = null;
    const numTrim = trackNumber.trim();
    if (numTrim) {
      if (!/^\d+$/.test(numTrim)) {
        nextErrors.trackNumber = "Enter a whole number (1–9999)";
      } else {
        const n = Number(numTrim);
        if (!Number.isInteger(n) || n < 1 || n > 9999) {
          nextErrors.trackNumber = "Track # must be between 1 and 9999";
        } else {
          parsedNum = n;
        }
      }
    }

    setErrors(nextErrors);
    return {
      valid: Object.keys(nextErrors).length === 0,
      parsedYear,
      parsedNum,
    };
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setSubmitError(null);

    const { valid, parsedYear, parsedNum } = validate();
    if (!valid) return;

    const targetId = track.id;
    setSaving(true);
    try {
      await playerActions.updateTrackTags({
        trackId: targetId,
        title: title.trim(),
        artist: artist.trim(),
        album: album.trim(),
        albumArtist: albumArtist.trim(),
        genre: genre.trim(),
        year: parsedYear,
        trackNumber: parsedNum,
        newCoverPath,
        removeCover,
      });
      if (activeTrackIdRef.current === targetId) {
        playerActions.setTagEditorTrackId(null);
      }
    } catch (err) {
      if (activeTrackIdRef.current === targetId) {
        setSubmitError(String(err));
      }
    } finally {
      if (activeTrackIdRef.current === targetId) {
        setSaving(false);
      }
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-md p-4 modal-backdrop-fade"
      onClick={attemptClose}
      role="dialog"
      aria-modal="true"
      aria-label="Edit Audio Tags & Cover Art"
    >
      <div
        className="modal-glass-pop relative w-full max-w-xl rounded-3xl bg-[var(--glass-bg)] backdrop-blur-2xl border border-[var(--border-strong)] shadow-[0_32px_90px_rgba(0,0,0,0.62)] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Subtle top ambient accent wash */}
        <div
          aria-hidden="true"
          className="absolute inset-x-0 top-0 h-28 pointer-events-none opacity-65"
          style={{
            background:
              "radial-gradient(ellipse 85% 100% at 20% 0%, rgba(var(--accent-rgb), 0.2), transparent 72%), radial-gradient(ellipse 70% 90% at 85% 0%, rgba(var(--accent-2-rgb), 0.14), transparent 72%)",
          }}
        />

        {/* Header */}
        <div className="relative flex items-center justify-between px-6 py-4 border-b border-[var(--border-subtle)]">
          <div className="flex items-center gap-3 min-w-0">
            <span className="w-9 h-9 rounded-2xl bg-[rgba(var(--accent-rgb),0.16)] border border-[rgba(var(--accent-rgb),0.32)] flex items-center justify-center text-[var(--accent)] shrink-0">
              <Tag size={16} />
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h3 className="text-base font-bold tracking-tight text-[var(--text-primary)]">
                  Edit Audio Tags & Artwork
                </h3>
                {isDirty && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[rgba(var(--accent-rgb),0.16)] text-[var(--accent)] border border-[rgba(var(--accent-rgb),0.32)]">
                    Modified
                  </span>
                )}
              </div>
              <p
                className="text-[11px] font-mono text-[var(--text-muted)] truncate max-w-md mt-0.5"
                title={track.filePath}
              >
                {track.filePath}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={attemptClose}
            className="p-1.5 rounded-xl text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 transition"
            title="Close (Esc)"
          >
            <X size={18} />
          </button>
        </div>

        <form noValidate onSubmit={(e) => void handleSave(e)} className="relative p-6 space-y-5">
          {submitError && (
            <div className="flex items-start gap-2.5 p-3 rounded-2xl bg-rose-500/14 border border-rose-500/35 text-xs text-rose-300">
              <AlertCircle size={15} className="shrink-0 mt-0.5 text-rose-400" />
              <span>{submitError}</span>
            </div>
          )}

          {/* Cover Art Row */}
          <div className="flex items-center gap-5 p-3.5 rounded-2xl bg-[var(--bg-elevated)]/65 border border-[var(--border-subtle)]">
            <div className="relative group shrink-0">
              <div
                aria-hidden="true"
                className="absolute -inset-2 rounded-3xl blur-xl opacity-45 pointer-events-none"
                style={{
                  background:
                    "radial-gradient(circle, rgba(var(--accent-rgb), 0.38), transparent 70%)",
                }}
              />
              {previewSrc && !coverLoadError ? (
                <img
                  src={previewSrc}
                  alt="Cover preview"
                  onError={() => setCoverLoadError(true)}
                  className="relative w-24 h-24 rounded-2xl object-cover ring-1 ring-white/15 shadow-xl"
                />
              ) : (
                <CoverArt
                  coverPath={null}
                  className="relative w-24 h-24 rounded-2xl shadow-lg"
                  iconSize={34}
                />
              )}
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleChooseCover()}
                className="absolute inset-0 rounded-2xl bg-black/55 opacity-0 group-hover:opacity-100 flex flex-col items-center justify-center gap-1 text-[11px] font-semibold text-white transition cursor-pointer"
              >
                <ImagePlus size={16} />
                Replace
              </button>
            </div>

            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-[var(--text-primary)]">
                  Embedded Album Artwork
                </span>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[10px] font-medium text-[var(--text-secondary)] tabular-nums">
                  <Sparkles size={10} className="text-[var(--accent)]" />
                  {track.format}
                  {track.sampleRate ? ` · ${(track.sampleRate / 1000).toFixed(1)} kHz` : ""}
                  {track.bitrateKbps ? ` · ${track.bitrateKbps} kbps` : ""}
                </span>
              </div>

              {coverLoadError && (
                <p className="text-[11px] text-amber-400">
                  Selected image could not be previewed, fallback placeholder shown.
                </p>
              )}

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleChooseCover()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold bg-[var(--bg-surface)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-[var(--text-primary)] transition active:scale-95"
                >
                  <ImagePlus size={14} className="text-[var(--accent)]" />
                  {newCoverPath ? "Change Selected..." : "Replace Cover..."}
                </button>
                {(track.coverPath || newCoverPath) && !removeCover && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      setRemoveCover(true);
                      setNewCoverPath(null);
                      setCoverLoadError(false);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium bg-rose-500/12 text-rose-400 hover:bg-rose-500/22 border border-rose-500/20 transition active:scale-95"
                  >
                    <Trash2 size={14} />
                    Remove
                  </button>
                )}
                {removeCover && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => setRemoveCover(false)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-[var(--border-subtle)] transition"
                  >
                    <Disc3 size={13} />
                    Keep Existing
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Metadata Inputs */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 text-xs">
            <label className="space-y-1.5 sm:col-span-2">
              <span className="font-semibold text-[var(--text-secondary)]">
                Title <span className="text-[var(--accent)]">*</span>
              </span>
              <input
                ref={titleInputRef}
                type="text"
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  if (errors.title) setErrors((prev) => ({ ...prev, title: undefined }));
                }}
                className={`w-full px-3.5 py-2.5 rounded-xl bg-[var(--bg-elevated)] border transition focus:outline-none text-sm text-[var(--text-primary)] ${
                  errors.title
                    ? "border-rose-500/70 focus:border-rose-500 focus:ring-2 focus:ring-rose-500/25"
                    : "border-[var(--border-subtle)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[rgba(var(--accent-rgb),0.22)]"
                }`}
              />
              {errors.title && <p className="text-[11px] text-rose-400">{errors.title}</p>}
            </label>

            <label className="space-y-1.5">
              <span className="font-semibold text-[var(--text-secondary)]">Artist</span>
              <input
                type="text"
                value={artist}
                onChange={(e) => setArtist(e.target.value)}
                className="w-full px-3.5 py-2 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[rgba(var(--accent-rgb),0.22)] focus:outline-none text-sm text-[var(--text-primary)] transition"
              />
            </label>

            <label className="space-y-1.5">
              <span className="font-semibold text-[var(--text-secondary)]">Album Artist</span>
              <input
                type="text"
                value={albumArtist}
                onChange={(e) => setAlbumArtist(e.target.value)}
                className="w-full px-3.5 py-2 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[rgba(var(--accent-rgb),0.22)] focus:outline-none text-sm text-[var(--text-primary)] transition"
              />
            </label>

            <label className="space-y-1.5">
              <span className="font-semibold text-[var(--text-secondary)]">Album</span>
              <input
                type="text"
                value={album}
                onChange={(e) => setAlbum(e.target.value)}
                className="w-full px-3.5 py-2 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[rgba(var(--accent-rgb),0.22)] focus:outline-none text-sm text-[var(--text-primary)] transition"
              />
            </label>

            <label className="space-y-1.5">
              <span className="font-semibold text-[var(--text-secondary)]">Genre</span>
              <input
                type="text"
                value={genre}
                onChange={(e) => setGenre(e.target.value)}
                className="w-full px-3.5 py-2 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[rgba(var(--accent-rgb),0.22)] focus:outline-none text-sm text-[var(--text-primary)] transition"
              />
            </label>

            <label className="space-y-1.5">
              <span className="font-semibold text-[var(--text-secondary)]">Year</span>
              <input
                type="text"
                inputMode="numeric"
                placeholder="e.g. 2024"
                value={year}
                onChange={(e) => {
                  setYear(e.target.value);
                  if (errors.year) setErrors((prev) => ({ ...prev, year: undefined }));
                }}
                className={`w-full px-3.5 py-2 rounded-xl bg-[var(--bg-elevated)] border transition focus:outline-none text-sm tabular-nums text-[var(--text-primary)] ${
                  errors.year
                    ? "border-rose-500/70 focus:border-rose-500 focus:ring-2 focus:ring-rose-500/25"
                    : "border-[var(--border-subtle)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[rgba(var(--accent-rgb),0.22)]"
                }`}
              />
              {errors.year && <p className="text-[11px] text-rose-400">{errors.year}</p>}
            </label>

            <label className="space-y-1.5">
              <span className="font-semibold text-[var(--text-secondary)]">Track #</span>
              <input
                type="text"
                inputMode="numeric"
                placeholder="e.g. 1"
                value={trackNumber}
                onChange={(e) => {
                  setTrackNumber(e.target.value);
                  if (errors.trackNumber) {
                    setErrors((prev) => ({ ...prev, trackNumber: undefined }));
                  }
                }}
                className={`w-full px-3.5 py-2 rounded-xl bg-[var(--bg-elevated)] border transition focus:outline-none text-sm tabular-nums text-[var(--text-primary)] ${
                  errors.trackNumber
                    ? "border-rose-500/70 focus:border-rose-500 focus:ring-2 focus:ring-rose-500/25"
                    : "border-[var(--border-subtle)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[rgba(var(--accent-rgb),0.22)]"
                }`}
              />
              {errors.trackNumber && (
                <p className="text-[11px] text-rose-400">{errors.trackNumber}</p>
              )}
            </label>
          </div>

          <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-[var(--border-subtle)]">
            <button
              type="button"
              disabled={saving}
              onClick={attemptClose}
              className="px-4 py-2 rounded-xl text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 px-5 py-2 rounded-xl text-xs font-semibold text-[var(--accent-on)] bg-[var(--accent)] hover:opacity-92 disabled:opacity-50 shadow-[0_6px_20px_rgba(var(--accent-rgb),0.36)] transition active:scale-95"
            >
              <Save size={14} />
              {saving ? "Writing Tags..." : "Save Changes"}
            </button>
          </div>
        </form>
      </div>

      <ConfirmModal
        open={confirmDiscardOpen}
        title="Discard Unsaved Tag Changes?"
        description="You have unsaved tag or artwork edits for this track. Closing now will discard them."
        confirmLabel="Discard Changes"
        cancelLabel="Keep Editing"
        destructive
        onCancel={() => setConfirmDiscardOpen(false)}
        onConfirm={() => {
          setConfirmDiscardOpen(false);
          playerActions.setTagEditorTrackId(null);
        }}
      />
    </div>
  );
}
