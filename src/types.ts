export interface Track {
  id: string;
  filePath: string;
  folderPath: string;
  fileName: string;
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  genre: string;
  year: number | null;
  trackNumber: number | null;
  durationSec: number;
  bitrateKbps: number | null;
  sampleRate: number | null;
  discNumber?: number | null;
  bitDepth?: number | null;
  channels?: number | null;
  replayGainDb?: number | null;
  format: string;
  coverPath: string | null;
  hasLyrics: boolean;
  isFavorite: boolean;
  playCount: number;
  lastPlayedAt: number | null;
  addedAt: number;
  fileModifiedAt: number;
  fileSizeBytes: number;
}

export interface Queue {
  id: string;
  name: string;
  trackIds: string[];
  currentIndex: number;
  savedPositionSec: number;
  createdAt: number;
  updatedAt: number;
}

export interface Playlist {
  id: string;
  name: string;
  trackIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface EqConfig {
  enabled: boolean;
  presetName: string;
  preampDb: number;
  bassBoost: number;
  bands: number[]; // 10 bands
}

export type RepeatMode = "off" | "all" | "one";

export interface PlayerState {
  activeQueueId: string;
  currentTrackId: string | null;
  currentIndex: number;
  isPlaying: boolean;
  positionSec: number;
  durationSec: number;
  volume: number;
  speed: number;
  shuffle: boolean;
  repeatMode: RepeatMode;
  loopA: number | null;
  loopB: number | null;
  sleepTimerRemainingSec: number | null;
  sleepAfterTrack: boolean;
}

export interface LyricWord {
  timeSec: number | null;
  endTimeSec?: number | null;
  text: string;
  isBackground?: boolean;
}

export interface LyricLine {
  timeSec: number | null;
  endTimeSec?: number | null;
  text: string;
  words?: LyricWord[];
  agent?: string | null;
  isBackground?: boolean;
}

export interface LyricsData {
  trackId: string;
  source: "lrc" | "embedded" | "none" | string;
  lrcPath: string;
  isSynced: boolean;
  rawContent: string;
  lines: LyricLine[];
}

export type ThemeMode = "dark" | "amoled" | "light";

export interface AppSettings {
  theme: ThemeMode;
  useDynamicAccent: boolean;
  customAccent: string;
  lyricsOffsetSec: number;
  crossfadeSec: number;
  soundCheck: boolean;
}

export interface LibraryBootstrap {
  tracks: Track[];
  folders: string[];
  queues: Queue[];
  activeQueueId: string;
  playlists: Playlist[];
  eq: EqConfig;
  player: PlayerState;
  settings: AppSettings;
}

export interface ScanProgressPayload {
  scanned: number;
  total: number;
  currentFile: string;
  done: boolean;
}

export interface TagUpdatePayload {
  trackId: string;
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  genre: string;
  year: number | null;
  trackNumber: number | null;
  newCoverPath: string | null;
  removeCover: boolean;
}

export interface PlayerTickPayload {
  positionSec: number;
  durationSec: number;
  isPlaying: boolean;
  currentTrackId: string | null;
  currentIndex: number;
  activeQueueId: string;
  sleepTimerRemainingSec: number | null;
  sleepAfterTrack: boolean;
  loopA: number | null;
  loopB: number | null;
  speed: number;
  serverTimeMs: number;
}

export interface SpectrumPayload {
  bars: number[];
}

export type NavSection =
  | "songs"
  | "folders"
  | "albums"
  | "artists"
  | "genres"
  | "favorites"
  | "recent"
  | "most_played"
  | "equalizer"
  | `playlist:${string}`;

export type SortKey =
  | "title"
  | "artist"
  | "album"
  | "duration"
  | "addedAt"
  | "playCount";

export type SortDir = "asc" | "desc";
