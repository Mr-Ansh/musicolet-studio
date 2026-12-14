import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import type {
  AppSettings,
  EqConfig,
  LibraryBootstrap,
  LyricsData,
  PlayerState,
  PlayerTickPayload,
  Playlist,
  Queue,
  RepeatMode,
  ScanProgressPayload,
  SpectrumPayload,
  TagUpdatePayload,
  Track,
} from "./types";

export function coverSrc(coverPath: string | null | undefined): string | null {
  const trimmed = coverPath?.trim();
  if (!trimmed) return null;
  if (/^(https?:|data:|blob:|asset:)/i.test(trimmed)) {
    return trimmed;
  }
  return convertFileSrc(trimmed);
}

export async function pickMusicFolders(): Promise<string[] | null> {
  const selected = await open({
    directory: true,
    multiple: true,
    title: "Select Music Folders",
  });
  if (!selected) return null;
  return Array.isArray(selected) ? selected : [selected];
}

export async function pickCoverImage(): Promise<string | null> {
  const selected = await open({
    directory: false,
    multiple: false,
    title: "Select Album Cover Image",
    filters: [
      {
        name: "Images",
        extensions: ["jpg", "jpeg", "png", "webp", "bmp"],
      },
    ],
  });
  if (!selected || Array.isArray(selected)) return null;
  return selected;
}

export const api = {
  // Library
  getLibraryBootstrap: () => invoke<LibraryBootstrap>("get_library_bootstrap"),
  addMusicFolders: (paths: string[]) => invoke<Track[]>("add_music_folders", { paths }),
  removeMusicFolder: (path: string) => invoke<Track[]>("remove_music_folder", { path }),
  rescanLibrary: () => invoke<Track[]>("rescan_library"),
  toggleFavorite: (trackId: string) => invoke<boolean>("toggle_favorite", { trackId }),
  revealInExplorer: (filePath: string) => invoke<void>("reveal_in_explorer", { filePath }),
  saveAppSettings: (settings: AppSettings) => invoke<void>("save_app_settings", { settings }),

  // Queues
  getQueues: () => invoke<Queue[]>("get_queues"),
  createQueue: (name: string) => invoke<Queue>("create_queue", { name }),
  switchQueue: (queueId: string) => invoke<PlayerState>("switch_queue", { queueId }),
  renameQueue: (queueId: string, name: string) => invoke<void>("rename_queue", { queueId, name }),
  duplicateQueue: (queueId: string) => invoke<Queue>("duplicate_queue", { queueId }),
  deleteQueue: (queueId: string) => invoke<PlayerState>("delete_queue", { queueId }),
  setQueueTracks: (
    queueId: string,
    trackIds: string[],
    startIndex: number,
    autoPlay: boolean,
  ) =>
    invoke<[Queue, PlayerState]>("set_queue_tracks", {
      queueId,
      trackIds,
      startIndex,
      autoPlay,
    }),
  enqueueTracks: (queueId: string, trackIds: string[], mode: "next" | "last") =>
    invoke<Queue>("enqueue_tracks", { queueId, trackIds, mode }),
  reorderQueueTrack: (queueId: string, fromIndex: number, toIndex: number) =>
    invoke<Queue>("reorder_queue_track", { queueId, fromIndex, toIndex }),
  removeQueueTrack: (queueId: string, index: number) =>
    invoke<[Queue, PlayerState]>("remove_queue_track", { queueId, index }),
  clearQueue: (queueId: string) => invoke<[Queue, PlayerState]>("clear_queue", { queueId }),

  // Playback & DSP
  playerPlayIndex: (index: number) => invoke<PlayerState>("player_play_index", { index }),
  playerTogglePause: () => invoke<PlayerState>("player_toggle_pause"),
  playerNext: () => invoke<PlayerState>("player_next"),
  playerPrev: () => invoke<PlayerState>("player_prev"),
  playerSeek: (positionSec: number) => invoke<PlayerState>("player_seek", { positionSec }),
  playerJump: (deltaSec: number) => invoke<PlayerState>("player_jump", { deltaSec }),
  playerSetVolume: (volume: number) => invoke<PlayerState>("player_set_volume", { volume }),
  playerSetSpeed: (speed: number) => invoke<PlayerState>("player_set_speed", { speed }),
  playerSetShuffle: (enabled: boolean) => invoke<PlayerState>("player_set_shuffle", { enabled }),
  playerSetRepeat: (mode: RepeatMode) => invoke<PlayerState>("player_set_repeat", { mode }),
  playerSetAbLoop: (pointA: number | null, pointB: number | null) =>
    invoke<PlayerState>("player_set_ab_loop", { pointA, pointB }),
  playerSetEq: (config: EqConfig) => invoke<void>("player_set_eq", { config }),
  playerSetSleepTimer: (minutes: number | null, stopAfterTrack: boolean) =>
    invoke<PlayerState>("player_set_sleep_timer", { minutes, stopAfterTrack }),

  // Playlists, Lyrics & Tags
  createPlaylist: (name: string) => invoke<Playlist>("create_playlist", { name }),
  renamePlaylist: (id: string, name: string) => invoke<void>("rename_playlist", { id, name }),
  deletePlaylist: (id: string) => invoke<void>("delete_playlist", { id }),
  addToPlaylist: (playlistId: string, trackIds: string[]) =>
    invoke<void>("add_to_playlist", { playlistId, trackIds }),
  removeFromPlaylist: (playlistId: string, trackId: string) =>
    invoke<void>("remove_from_playlist", { playlistId, trackId }),
  getLyrics: (trackId: string) => invoke<LyricsData>("get_lyrics", { trackId }),
  saveLyrics: (trackId: string, content: string) =>
    invoke<LyricsData>("save_lyrics", { trackId, content }),
  updateTrackTags: (payload: TagUpdatePayload) =>
    invoke<Track>("update_track_tags", { payload }),

  // Event listeners
  onTick: (cb: (payload: PlayerTickPayload) => void): Promise<UnlistenFn> =>
    listen<PlayerTickPayload>("player://tick", (e) => cb(e.payload)),
  onSpectrum: (cb: (payload: SpectrumPayload) => void): Promise<UnlistenFn> =>
    listen<SpectrumPayload>("player://spectrum", (e) => cb(e.payload)),
  onScanProgress: (cb: (payload: ScanProgressPayload) => void): Promise<UnlistenFn> =>
    listen<ScanProgressPayload>("library://scan-progress", (e) => cb(e.payload)),
  onTrackPlayed: (cb: (trackId: string) => void): Promise<UnlistenFn> =>
    listen<string>("library://track-played", (e) => cb(e.payload)),
};
