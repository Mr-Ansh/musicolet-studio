import {
  Clock,
  Disc,
  Flame,
  FolderOpen,
  FolderTree,
  Heart,
  ListMusic,
  Moon,
  Music2,
  Palette,
  Pencil,
  Plus,
  Sliders,
  Sparkles,
  Sun,
  Tag,
  Trash2,
  Users,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { playerActions, usePlayerStore } from "../store/usePlayerStore";
import type { NavSection, Playlist, ThemeMode } from "../types";
import { ConfirmModal, TextPromptModal } from "./PromptModal";

const ACCENT_PRESETS = ["#fa2d48", "#6c8cff", "#a855f7", "#10b981", "#f59e0b", "#06b6d4"];

export function Sidebar() {
  const activeNav = usePlayerStore((s) => s.activeNav);
  const tracks = usePlayerStore((s) => s.tracks);
  const folders = usePlayerStore((s) => s.folders);
  const playlists = usePlayerStore((s) => s.playlists);
  const settings = usePlayerStore((s) => s.settings);
  const eqEnabled = usePlayerStore((s) => s.eq.enabled);
  const accentHex = usePlayerStore((s) => s.accentHex);

  const [createPlOpen, setCreatePlOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{ id: string; name: string } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Playlist | null>(null);
  const [accentMenuOpen, setAccentMenuOpen] = useState(false);
  const accentContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!accentMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (accentContainerRef.current && !accentContainerRef.current.contains(e.target as Node)) {
        setAccentMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setAccentMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [accentMenuOpen]);

  const favCount = tracks.filter((t) => t.isFavorite).length;

  const navigateTo = (id: NavSection) => {
    playerActions.setActiveNav(id);
    window.dispatchEvent(new CustomEvent("musicolet:reset-drilldown", { detail: id }));
  };

  const navItem = (
    id: NavSection,
    label: string,
    icon: ReactNode,
    badge?: string | number,
  ) => {
    const active = activeNav === id;
    return (
      <button
        key={id}
        type="button"
        onClick={() => navigateTo(id)}
        className={`w-full flex items-center justify-between gap-2.5 px-3 py-[7px] rounded-xl text-[13px] font-medium transition-all duration-150 ${
          active
            ? "text-[var(--text-primary)] bg-[rgba(var(--accent-rgb),0.16)] shadow-[inset_0_0_0_1px_rgba(var(--accent-rgb),0.26)]"
            : "text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
        }`}
      >
        <span className="flex items-center gap-2.5 min-w-0">
          <span className={`transition-colors ${active ? "text-[var(--accent)]" : "opacity-80"}`}>
            {icon}
          </span>
          <span className="truncate">{label}</span>
        </span>
        {badge !== undefined && (
          <span
            className={`text-[11px] tabular-nums ${
              active ? "text-[var(--accent)] font-semibold" : "text-[var(--text-muted)]"
            }`}
          >
            {badge}
          </span>
        )}
      </button>
    );
  };

  const setTheme = (theme: ThemeMode) => {
    void playerActions.updateSettings({ theme });
  };

  return (
    <aside className="w-[248px] shrink-0 h-full flex flex-col bg-[var(--bg-sidebar)] backdrop-blur-2xl border-r border-[var(--border-subtle)] select-none">
      {/* Brand */}
      <div className="px-4 pt-5 pb-3.5 flex items-center gap-3">
        <div
          className="relative w-9 h-9 rounded-[11px] flex items-center justify-center text-white shrink-0 overflow-hidden ring-1 ring-inset ring-white/20"
          style={{
            background:
              "linear-gradient(145deg, rgba(var(--accent-rgb), 0.95) 0%, var(--accent) 52%, rgba(var(--accent-2-rgb), 0.95) 100%)",
            boxShadow: "0 8px 22px rgba(var(--accent-rgb), 0.38)",
          }}
        >
          <div className="absolute inset-0 bg-gradient-to-b from-white/25 via-transparent to-black/15 pointer-events-none" />
          <Music2 size={18} strokeWidth={2.2} className="relative" />
        </div>
        <div className="min-w-0">
          <div className="text-[14.5px] font-bold tracking-[-0.015em] text-[var(--text-primary)] leading-tight">
            Musicolet Studio
          </div>
          <div className="text-[11px] text-[var(--text-muted)] tabular-nums mt-0.5">
            {tracks.length} {tracks.length === 1 ? "song" : "songs"} · {folders.length}{" "}
            {folders.length === 1 ? "folder" : "folders"}
          </div>
        </div>
      </div>

      {/* Scrollable Navigation */}
      <div className="flex-1 overflow-y-auto px-3 py-2 space-y-5">
        {/* Library */}
        <div>
          <div className="px-3 mb-1.5 text-[10.5px] font-semibold uppercase tracking-[0.07em] text-[var(--text-muted)]">
            Library
          </div>
          <div className="space-y-0.5">
            {navItem("songs", "Songs", <Music2 size={15} />, tracks.length)}
            {navItem("folders", "Folders", <FolderTree size={15} />)}
            {navItem("albums", "Albums", <Disc size={15} />)}
            {navItem("artists", "Artists", <Users size={15} />)}
            {navItem("genres", "Genres", <Tag size={15} />)}
          </div>
        </div>

        {/* Smart Playlists */}
        <div>
          <div className="px-3 mb-1.5 text-[10.5px] font-semibold uppercase tracking-[0.07em] text-[var(--text-muted)]">
            Smart Mixes
          </div>
          <div className="space-y-0.5">
            {navItem("favorites", "Favorites", <Heart size={15} />, favCount)}
            {navItem("recent", "Recently Added", <Clock size={15} />)}
            {navItem("most_played", "Most Played", <Flame size={15} />)}
          </div>
        </div>

        {/* Audio Studio */}
        <div>
          <div className="px-3 mb-1.5 text-[10.5px] font-semibold uppercase tracking-[0.07em] text-[var(--text-muted)]">
            Audio DSP
          </div>
          <div className="space-y-0.5">
            {navItem(
              "equalizer",
              "10-Band Equalizer",
              <Sliders size={15} />,
              eqEnabled ? "ON" : "OFF",
            )}
          </div>
        </div>

        {/* Custom Playlists */}
        <div>
          <div className="px-3 mb-1.5 flex items-center justify-between">
            <span className="text-[10.5px] font-semibold uppercase tracking-[0.07em] text-[var(--text-muted)]">
              Playlists
            </span>
            <button
              type="button"
              onClick={() => setCreatePlOpen(true)}
              className="p-1 rounded-md text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition"
              title="New Playlist"
            >
              <Plus size={13} />
            </button>
          </div>
          <div className="space-y-0.5">
            {playlists.length === 0 ? (
              <button
                type="button"
                onClick={() => setCreatePlOpen(true)}
                className="w-full px-3 py-2 rounded-xl text-left text-[11.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition flex items-center gap-2"
              >
                <Plus size={12} className="text-[var(--accent)]" />
                Create your first playlist
              </button>
            ) : (
              playlists.map((pl) => {
                const navId: NavSection = `playlist:${pl.id}`;
                const active = activeNav === navId;
                return (
                  <div
                    key={pl.id}
                    className={`group flex items-center justify-between gap-1 px-3 py-1.5 rounded-xl text-[13px] transition-all duration-150 ${
                      active
                        ? "text-[var(--text-primary)] bg-[rgba(var(--accent-rgb),0.16)] shadow-[inset_0_0_0_1px_rgba(var(--accent-rgb),0.26)]"
                        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => navigateTo(navId)}
                      className="flex-1 flex items-center gap-2.5 min-w-0 text-left font-medium"
                    >
                      <ListMusic
                        size={14}
                        className={active ? "text-[var(--accent)] shrink-0" : "opacity-75 shrink-0"}
                      />
                      <span className="truncate">{pl.name}</span>
                    </button>

                    <span
                      className={`text-[11px] tabular-nums shrink-0 group-hover:hidden group-focus-within:hidden ${
                        active ? "text-[var(--accent)] font-semibold" : "text-[var(--text-muted)]"
                      }`}
                    >
                      {pl.trackIds.length}
                    </span>

                    <div className="hidden group-hover:flex group-focus-within:flex items-center gap-0.5 shrink-0">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setRenameTarget({ id: pl.id, name: pl.name });
                        }}
                        className="p-1 rounded-md hover:bg-[var(--bg-active)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition"
                        title="Rename Playlist"
                      >
                        <Pencil size={11} />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setDeleteTarget(pl);
                        }}
                        className="p-1 rounded-md hover:bg-rose-500/15 text-[var(--text-secondary)] hover:text-rose-400 transition"
                        title="Delete Playlist"
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* Bottom Controls: Folders + Theme + Accent */}
      <div className="p-3 border-t border-[var(--border-subtle)] space-y-2.5">
        <button
          type="button"
          onClick={() => playerActions.setFolderManagerOpen(true)}
          className="w-full flex items-center justify-between px-3 py-2 rounded-xl text-xs font-medium bg-[var(--bg-surface)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-[var(--text-primary)] transition"
        >
          <span className="flex items-center gap-2">
            <FolderOpen size={14} className="text-[var(--accent)]" />
            Music Folders
          </span>
          <span className="px-1.5 py-0.5 rounded-full bg-[var(--bg-elevated)] text-[10.5px] font-semibold tabular-nums text-[var(--text-secondary)]">
            {folders.length}
          </span>
        </button>

        {/* Theme Switcher + Accent Popover */}
        <div ref={accentContainerRef} className="relative">
          <div className="flex items-center gap-1.5">
            <div className="flex-1 grid grid-cols-3 p-0.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
              <button
                type="button"
                onClick={() => setTheme("dark")}
                title="Obsidian Dark"
                className={`flex items-center justify-center gap-1 py-1.5 rounded-lg text-[11px] font-medium transition ${
                  settings.theme === "dark"
                    ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Moon size={12} />
                Dark
              </button>
              <button
                type="button"
                onClick={() => setTheme("amoled")}
                title="Pure AMOLED"
                className={`flex items-center justify-center gap-1 py-1.5 rounded-lg text-[11px] font-medium transition ${
                  settings.theme === "amoled"
                    ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Sparkles size={12} />
                OLED
              </button>
              <button
                type="button"
                onClick={() => setTheme("light")}
                title="Clean Light"
                className={`flex items-center justify-center gap-1 py-1.5 rounded-lg text-[11px] font-medium transition ${
                  settings.theme === "light"
                    ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Sun size={12} />
                Light
              </button>
            </div>

            <button
              type="button"
              onClick={() => setAccentMenuOpen((v) => !v)}
              title="Accent Color Settings"
              className={`p-2 rounded-xl border transition ${
                accentMenuOpen
                  ? "bg-[rgba(var(--accent-rgb),0.16)] border-[rgba(var(--accent-rgb),0.36)] text-[var(--accent)]"
                  : "bg-[var(--bg-surface)] border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-[var(--accent)]"
              }`}
            >
              <Palette size={14} />
            </button>
          </div>

          {accentMenuOpen && (
            <div className="absolute bottom-full left-0 right-0 mb-2 p-3.5 rounded-2xl glass-popover animate-pop-in space-y-3 z-40">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-semibold text-[var(--text-primary)]">
                    Dynamic Cover Accent
                  </div>
                  <div className="text-[10.5px] text-[var(--text-muted)]">
                    Adapt UI to current album art
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.useDynamicAccent}
                  onClick={() =>
                    void playerActions.updateSettings({
                      useDynamicAccent: !settings.useDynamicAccent,
                    })
                  }
                  className={`w-9 h-5 rounded-full transition-colors relative shrink-0 ${
                    settings.useDynamicAccent ? "bg-[var(--accent)]" : "bg-[var(--border-strong)]"
                  }`}
                >
                  <span
                    className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow-sm transition-transform ${
                      settings.useDynamicAccent ? "translate-x-4" : "translate-x-0"
                    }`}
                  />
                </button>
              </div>

              <div className="flex items-center justify-between gap-1.5 pt-1 border-t border-[var(--border-subtle)]">
                {ACCENT_PRESETS.map((hex) => {
                  const selected =
                    !settings.useDynamicAccent &&
                    settings.customAccent.toLowerCase() === hex.toLowerCase();
                  return (
                    <button
                      key={hex}
                      type="button"
                      onClick={() =>
                        void playerActions.updateSettings({
                          customAccent: hex,
                          useDynamicAccent: false,
                        })
                      }
                      className={`w-6 h-6 rounded-full transition-transform ${
                        selected
                          ? "ring-2 ring-[var(--text-primary)] ring-offset-2 ring-offset-[var(--bg-surface-solid)] scale-110"
                          : "hover:scale-110 opacity-90 hover:opacity-100"
                      }`}
                      style={{ backgroundColor: hex }}
                      title={`Lock accent ${hex}`}
                    />
                  );
                })}
                <label
                  className="w-6 h-6 rounded-full cursor-pointer border border-[var(--border-strong)] overflow-hidden relative shrink-0 hover:scale-110 transition-transform"
                  style={{
                    background:
                      "conic-gradient(from 0deg, #fa2d48, #f59e0b, #10b981, #06b6d4, #6c8cff, #a855f7, #fa2d48)",
                  }}
                  title={`Custom accent (${accentHex})`}
                >
                  <input
                    type="color"
                    value={settings.customAccent}
                    onChange={(e) =>
                      void playerActions.updateSettings({
                        customAccent: e.target.value,
                        useDynamicAccent: false,
                      })
                    }
                    className="opacity-0 absolute inset-0 w-full h-full cursor-pointer"
                  />
                </label>
              </div>
              <div className="pt-2 border-t border-[var(--border-subtle)] [&>button]:w-full [&>button]:justify-between [&>button]:px-2.5 [&>button]:py-1.5">
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(settings.soundCheck)}
                  onClick={() =>
                    void playerActions.updateSettings({
                      soundCheck: !settings.soundCheck,
                    })
                  }
                  className="w-full flex items-center justify-between gap-2 pt-2 border-t border-[var(--border-subtle)] text-left"
                >
                  <div>
                    <div className="text-xs font-semibold text-[var(--text-primary)]">
                      Sound Check
                    </div>
                    <div className="text-[10.5px] text-[var(--text-muted)]">
                      Normalize loudness (ReplayGain)
                    </div>
                  </div>
                  <span
                    className={`w-9 h-5 rounded-full transition-colors relative shrink-0 ${
                      settings.soundCheck ? "bg-[var(--accent)]" : "bg-[var(--border-strong)]"
                    }`}
                  >
                    <span
                      className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow-sm transition-transform ${
                        settings.soundCheck ? "translate-x-4" : "translate-x-0"
                      }`}
                    />
                  </span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      <TextPromptModal
        open={createPlOpen}
        title="Create Playlist"
        subtitle="Give your new playlist a name."
        placeholder="Playlist name..."
        confirmLabel="Create"
        onCancel={() => setCreatePlOpen(false)}
        onConfirm={(name) => {
          setCreatePlOpen(false);
          void playerActions.createPlaylist(name);
        }}
      />

      <TextPromptModal
        open={Boolean(renameTarget)}
        title="Rename Playlist"
        initialValue={renameTarget?.name ?? ""}
        confirmLabel="Rename"
        onCancel={() => setRenameTarget(null)}
        onConfirm={(name) => {
          if (renameTarget && name !== renameTarget.name) {
            void playerActions.renamePlaylist(renameTarget.id, name);
          }
          setRenameTarget(null);
        }}
      />

      <ConfirmModal
        open={Boolean(deleteTarget)}
        title={`Delete "${deleteTarget?.name ?? ""}"?`}
        description={`This will permanently remove the playlist (${deleteTarget?.trackIds.length ?? 0} tracks). Your audio files on disk will not be affected.`}
        confirmLabel="Delete Playlist"
        destructive
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) {
            void playerActions.deletePlaylist(deleteTarget.id);
          }
          setDeleteTarget(null);
        }}
      />
    </aside>
  );
}
