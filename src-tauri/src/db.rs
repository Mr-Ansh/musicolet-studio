use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use chrono::Utc;
use directories::ProjectDirs;
use rusqlite::{params, Connection, OptionalExtension, Transaction};

use crate::models::{AppSettings, EqConfig, Playlist, Queue, Track};

static ID_SEQ: AtomicU64 = AtomicU64::new(1);

fn generate_unique_id(prefix: &str, seed: &str) -> String {
    let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = Utc::now().timestamp_nanos_opt().unwrap_or(0);
    format!("{prefix}_{:x}", md5::compute(format!("{seed}_{nanos}_{seq}")))
}

fn sanitize_pos_sec(sec: f64) -> f64 {
    if sec.is_finite() {
        sec.max(0.0)
    } else {
        0.0
    }
}

#[derive(Clone)]
pub struct Database {
    conn: Arc<Mutex<Connection>>,
    pub data_dir: PathBuf,
    pub covers_dir: PathBuf,
}

impl Database {
    pub fn init() -> Result<Self, String> {
        let proj = ProjectDirs::from("com", "musicolet", "MusicoletStudio")
            .ok_or_else(|| "Unable to resolve application data directory".to_string())?;
        Self::init_in_dir(proj.data_local_dir())
    }

    pub fn init_in_dir(data_dir: &Path) -> Result<Self, String> {
        let data_dir = data_dir.to_path_buf();
        let covers_dir = data_dir.join("covers");
        std::fs::create_dir_all(&covers_dir)
            .map_err(|e| format!("Failed creating covers dir: {e}"))?;

        let db_path = data_dir.join("musicolet_studio.db");
        let mut conn =
            Connection::open(&db_path).map_err(|e| format!("Failed opening SQLite DB: {e}"))?;

        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA foreign_keys = ON;
            PRAGMA busy_timeout = 5000;

            CREATE TABLE IF NOT EXISTS tracks (
                id TEXT PRIMARY KEY,
                file_path TEXT UNIQUE NOT NULL,
                folder_path TEXT NOT NULL,
                file_name TEXT NOT NULL,
                title TEXT NOT NULL,
                artist TEXT NOT NULL,
                album TEXT NOT NULL,
                album_artist TEXT NOT NULL,
                genre TEXT NOT NULL,
                year INTEGER,
                track_number INTEGER,
                duration_sec REAL NOT NULL,
                bitrate_kbps INTEGER,
                sample_rate INTEGER,
                disc_number INTEGER,
                bit_depth INTEGER,
                channels INTEGER,
                replay_gain_db REAL,
                format TEXT NOT NULL,
                cover_path TEXT,
                has_lyrics INTEGER NOT NULL DEFAULT 0,
                is_favorite INTEGER NOT NULL DEFAULT 0,
                play_count INTEGER NOT NULL DEFAULT 0,
                last_played_at INTEGER,
                added_at INTEGER NOT NULL,
                file_modified_at INTEGER NOT NULL,
                file_size_bytes INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_tracks_folder ON tracks(folder_path);
            CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album);
            CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist);

            CREATE TABLE IF NOT EXISTS folders (
                path TEXT PRIMARY KEY,
                added_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS queues (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                current_index INTEGER NOT NULL DEFAULT 0,
                saved_position_sec REAL NOT NULL DEFAULT 0.0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS queue_tracks (
                queue_id TEXT NOT NULL,
                position INTEGER NOT NULL,
                track_id TEXT NOT NULL,
                PRIMARY KEY (queue_id, position),
                FOREIGN KEY (queue_id) REFERENCES queues(id) ON DELETE CASCADE,
                FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_queue_tracks_track ON queue_tracks(track_id);

            CREATE TABLE IF NOT EXISTS playlists (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS playlist_tracks (
                playlist_id TEXT NOT NULL,
                position INTEGER NOT NULL,
                track_id TEXT NOT NULL,
                PRIMARY KEY (playlist_id, position),
                FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
                FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_playlist_tracks_track ON playlist_tracks(track_id);

            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            ",
        )
        .map_err(|e| format!("Failed initializing schema: {e}"))?;

        migrate_schema(&conn)?;

        {
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            ensure_default_queue_in_tx(&tx)?;
            tx.commit().map_err(|e| e.to_string())?;
        }

        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            data_dir,
            covers_dir,
        })
    }

    pub fn get_setting(&self, key: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
            params![key, value],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_eq_config(&self) -> Result<EqConfig, String> {
        if let Some(json) = self.get_setting("eq_config")? {
            if let Ok(cfg) = serde_json::from_str::<EqConfig>(&json) {
                return Ok(cfg);
            }
        }
        Ok(EqConfig::default())
    }

    pub fn save_eq_config(&self, cfg: &EqConfig) -> Result<(), String> {
        let json = serde_json::to_string(cfg).map_err(|e| e.to_string())?;
        self.set_setting("eq_config", &json)
    }

    pub fn get_app_settings(&self) -> Result<AppSettings, String> {
        if let Some(json) = self.get_setting("app_settings")? {
            if let Ok(s) = serde_json::from_str::<AppSettings>(&json) {
                return Ok(s);
            }
        }
        Ok(AppSettings::default())
    }

    pub fn save_app_settings(&self, settings: &AppSettings) -> Result<(), String> {
        let json = serde_json::to_string(settings).map_err(|e| e.to_string())?;
        self.set_setting("app_settings", &json)
    }

    pub fn get_folders(&self) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT path FROM folders ORDER BY added_at ASC, rowid ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())
    }

    pub fn add_folders(&self, paths: &[String]) -> Result<(), String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let now = Utc::now().timestamp();

        let existing: Vec<String> = {
            let mut stmt = tx
                .prepare("SELECT path FROM folders")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?
        };
        let mut seen: HashSet<String> = existing
            .into_iter()
            .map(|p| folder_dedup_key(&p))
            .collect();

        for p in paths {
            let norm = normalize_path_str(p);
            if norm.is_empty() {
                continue;
            }
            if seen.insert(folder_dedup_key(&norm)) {
                tx.execute(
                    "INSERT OR IGNORE INTO folders (path, added_at) VALUES (?1, ?2)",
                    params![norm, now],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn remove_folder(&self, path: &str) -> Result<(), String> {
        let norm = normalize_path_str(path);
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;

        let target_key = folder_dedup_key(path);
        let folder_rows: Vec<String> = {
            let mut stmt = tx
                .prepare("SELECT path FROM folders")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?
        };
        {
            let mut del_folder_stmt = tx
                .prepare_cached("DELETE FROM folders WHERE path = ?1")
                .map_err(|e| e.to_string())?;
            for existing in folder_rows {
                if folder_dedup_key(&existing) == target_key {
                    del_folder_stmt
                        .execute(params![existing])
                        .map_err(|e| e.to_string())?;
                }
            }
        }

        let remaining: Vec<String> = {
            let mut stmt = tx
                .prepare("SELECT path FROM folders")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?
        };

        let all_tracks: Vec<(String, String)> = {
            let mut stmt = tx
                .prepare("SELECT id, file_path FROM tracks")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?
        };

        let ids_to_delete: Vec<String> = all_tracks
            .into_iter()
            .filter(|(_, file_path)| !remaining.iter().any(|folder| is_path_under(file_path, folder)))
            .map(|(id, _)| id)
            .collect();

        let _ = &norm;
        if !ids_to_delete.is_empty() {
            let pre_cursors = snapshot_queue_cursors_in_tx(&tx)?;
            {
                let mut del_stmt = tx
                    .prepare_cached("DELETE FROM tracks WHERE id = ?1")
                    .map_err(|e| e.to_string())?;
                for id in ids_to_delete {
                    del_stmt.execute(params![id]).map_err(|e| e.to_string())?;
                }
            }
            recompact_all_positions_and_cursors(&tx, &pre_cursors)?;
        }

        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn upsert_scanned_tracks(
        &self,
        tracks: &[Track],
        valid_ids: &HashSet<String>,
    ) -> Result<(), String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;

        let existing_ids: Vec<String> = {
            let mut stmt = tx
                .prepare("SELECT id FROM tracks")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?
        };

        let missing_ids: Vec<String> = existing_ids
            .into_iter()
            .filter(|id| !valid_ids.contains(id))
            .collect();

        if !missing_ids.is_empty() {
            let pre_cursors = snapshot_queue_cursors_in_tx(&tx)?;
            {
                let mut del_stmt = tx
                    .prepare_cached("DELETE FROM tracks WHERE id = ?1")
                    .map_err(|e| e.to_string())?;
                for id in missing_ids {
                    del_stmt.execute(params![id]).map_err(|e| e.to_string())?;
                }
            }
            recompact_all_positions_and_cursors(&tx, &pre_cursors)?;
        }

        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO tracks (
                        id, file_path, folder_path, file_name, title, artist, album, album_artist,
                        genre, year, track_number, duration_sec, bitrate_kbps, sample_rate, format,
                        cover_path, has_lyrics, is_favorite, play_count, last_played_at, added_at,
                        file_modified_at, file_size_bytes, disc_number, bit_depth, channels, replay_gain_db
                    ) VALUES (
                        ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
                        ?9, ?10, ?11, ?12, ?13, ?14, ?15,
                        ?16, ?17, ?18, ?19, ?20, ?21,
                        ?22, ?23, ?24, ?25, ?26, ?27
                    )
                    ON CONFLICT(id) DO UPDATE SET
                        file_path = excluded.file_path,
                        folder_path = excluded.folder_path,
                        file_name = excluded.file_name,
                        title = excluded.title,
                        artist = excluded.artist,
                        album = excluded.album,
                        album_artist = excluded.album_artist,
                        genre = excluded.genre,
                        year = excluded.year,
                        track_number = excluded.track_number,
                        duration_sec = excluded.duration_sec,
                        bitrate_kbps = excluded.bitrate_kbps,
                        sample_rate = excluded.sample_rate,
                        format = excluded.format,
                        cover_path = excluded.cover_path,
                        has_lyrics = excluded.has_lyrics,
                        file_modified_at = excluded.file_modified_at,
                        file_size_bytes = excluded.file_size_bytes,
                        disc_number = excluded.disc_number,
                        bit_depth = excluded.bit_depth,
                        channels = excluded.channels,
                        replay_gain_db = excluded.replay_gain_db",
                )
                .map_err(|e| e.to_string())?;

            for t in tracks {
                stmt.execute(params![
                    t.id,
                    t.file_path,
                    t.folder_path,
                    t.file_name,
                    t.title,
                    t.artist,
                    t.album,
                    t.album_artist,
                    t.genre,
                    t.year,
                    t.track_number,
                    sanitize_pos_sec(t.duration_sec),
                    t.bitrate_kbps,
                    t.sample_rate,
                    t.format,
                    t.cover_path,
                    if t.has_lyrics { 1 } else { 0 },
                    if t.is_favorite { 1 } else { 0 },
                    t.play_count,
                    t.last_played_at,
                    t.added_at,
                    t.file_modified_at,
                    t.file_size_bytes as i64,
                    t.disc_number,
                    t.bit_depth,
                    t.channels.map(i64::from),
                    t.replay_gain_db,
                ])
                .map_err(|e| e.to_string())?;
            }
        }

        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn update_single_track(&self, track: &Track) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let changed = conn
            .execute(
                "UPDATE tracks SET
                    title = ?2,
                    artist = ?3,
                    album = ?4,
                    album_artist = ?5,
                    genre = ?6,
                    year = ?7,
                    track_number = ?8,
                    cover_path = ?9,
                    has_lyrics = ?10,
                    file_modified_at = ?11,
                    file_size_bytes = ?12,
                    disc_number = ?13,
                    bit_depth = ?14,
                    channels = ?15,
                    replay_gain_db = ?16
                 WHERE id = ?1",
                params![
                    track.id,
                    track.title,
                    track.artist,
                    track.album,
                    track.album_artist,
                    track.genre,
                    track.year,
                    track.track_number,
                    track.cover_path,
                    if track.has_lyrics { 1 } else { 0 },
                    track.file_modified_at,
                    track.file_size_bytes as i64,
                    track.disc_number,
                    track.bit_depth,
                    track.channels.map(i64::from),
                    track.replay_gain_db,
                ],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("Track not found".to_string());
        }
        Ok(())
    }

    pub fn set_track_has_lyrics(&self, track_id: &str, has_lyrics: bool) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let changed = conn
            .execute(
                "UPDATE tracks SET has_lyrics = ?2 WHERE id = ?1",
                params![track_id, if has_lyrics { 1 } else { 0 }],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("Track not found".to_string());
        }
        Ok(())
    }

    pub fn get_all_tracks(&self) -> Result<Vec<Track>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, file_path, folder_path, file_name, title, artist, album, album_artist,
                        genre, year, track_number, duration_sec, bitrate_kbps, sample_rate, format,
                        cover_path, has_lyrics, is_favorite, play_count, last_played_at, added_at,
                        file_modified_at, file_size_bytes, disc_number, bit_depth, channels, replay_gain_db
                 FROM tracks
                 ORDER BY LOWER(artist) ASC, LOWER(album) ASC, COALESCE(disc_number, 1) ASC, COALESCE(track_number, 99999) ASC, LOWER(title) ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], map_track_row)
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())
    }

    pub fn get_track_by_id(&self, id: &str) -> Result<Option<Track>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT id, file_path, folder_path, file_name, title, artist, album, album_artist,
                    genre, year, track_number, duration_sec, bitrate_kbps, sample_rate, format,
                    cover_path, has_lyrics, is_favorite, play_count, last_played_at, added_at,
                    file_modified_at, file_size_bytes, disc_number, bit_depth, channels, replay_gain_db
             FROM tracks WHERE id = ?1",
            params![id],
            map_track_row,
        )
        .optional()
        .map_err(|e| e.to_string())
    }

    pub fn toggle_favorite(&self, track_id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let current: Option<i64> = conn
            .query_row(
                "SELECT is_favorite FROM tracks WHERE id = ?1",
                params![track_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let next = match current {
            Some(v) => v == 0,
            None => return Err("Track not found".to_string()),
        };
        conn.execute(
            "UPDATE tracks SET is_favorite = ?2 WHERE id = ?1",
            params![track_id, if next { 1 } else { 0 }],
        )
        .map_err(|e| e.to_string())?;
        Ok(next)
    }

    pub fn record_track_play(&self, track_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let now = Utc::now().timestamp();
        conn.execute(
            "UPDATE tracks SET play_count = play_count + 1, last_played_at = ?2 WHERE id = ?1",
            params![track_id, now],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_all_queues(&self) -> Result<Vec<Queue>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, name, current_index, saved_position_sec, created_at, updated_at
                 FROM queues ORDER BY created_at ASC, rowid ASC",
            )
            .map_err(|e| e.to_string())?;

        let raw_queues: Vec<(String, String, usize, f64, i64, i64)> = stmt
            .query_map([], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get::<_, i64>(2)?.max(0) as usize,
                    sanitize_pos_sec(r.get(3)?),
                    r.get(4)?,
                    r.get(5)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;

        let mut queues = Vec::with_capacity(raw_queues.len());
        let mut tstmt = conn
            .prepare("SELECT track_id FROM queue_tracks WHERE queue_id = ?1 ORDER BY position ASC")
            .map_err(|e| e.to_string())?;

        for (id, name, current_index, saved_position_sec, created_at, updated_at) in raw_queues {
            let track_ids: Vec<String> = tstmt
                .query_map(params![id], |r| r.get(0))
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            let clamped_index = if track_ids.is_empty() {
                0
            } else {
                current_index.min(track_ids.len() - 1)
            };
            let clamped_pos = if track_ids.is_empty() {
                0.0
            } else {
                saved_position_sec
            };
            queues.push(Queue {
                id,
                name,
                track_ids,
                current_index: clamped_index,
                saved_position_sec: clamped_pos,
                created_at,
                updated_at,
            });
        }
        Ok(queues)
    }

    pub fn get_queue(&self, queue_id: &str) -> Result<Option<Queue>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        get_queue_conn(&conn, queue_id)
    }

    pub fn create_queue(&self, name: &str) -> Result<Queue, String> {
        let trimmed = name.trim();
        let final_name = if trimmed.is_empty() {
            "New Queue"
        } else {
            trimmed
        };
        let id = generate_unique_id("q", final_name);
        let now = Utc::now().timestamp();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO queues (id, name, current_index, saved_position_sec, created_at, updated_at)
             VALUES (?1, ?2, 0, 0.0, ?3, ?3)",
            params![id, final_name, now],
        )
        .map_err(|e| e.to_string())?;
        Ok(Queue {
            id,
            name: final_name.to_string(),
            track_ids: Vec::new(),
            current_index: 0,
            saved_position_sec: 0.0,
            created_at: now,
            updated_at: now,
        })
    }

    pub fn rename_queue(&self, queue_id: &str, name: &str) -> Result<(), String> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err("Queue name cannot be empty".to_string());
        }
        let now = Utc::now().timestamp();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let changed = conn
            .execute(
                "UPDATE queues SET name = ?2, updated_at = ?3 WHERE id = ?1",
                params![queue_id, trimmed, now],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("Queue not found".to_string());
        }
        Ok(())
    }

    pub fn duplicate_queue(&self, queue_id: &str) -> Result<Queue, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;

        let orig = get_queue_conn(&tx, queue_id)?
            .ok_or_else(|| "Queue not found".to_string())?;
        let new_name = format!("{} (Copy)", orig.name);
        let new_id = generate_unique_id("q", &new_name);
        let now = Utc::now().timestamp();

        tx.execute(
            "INSERT INTO queues (id, name, current_index, saved_position_sec, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
            params![
                new_id,
                new_name,
                orig.current_index as i64,
                sanitize_pos_sec(orig.saved_position_sec),
                now
            ],
        )
        .map_err(|e| e.to_string())?;

        {
            let mut ins_stmt = tx
                .prepare_cached(
                    "INSERT INTO queue_tracks (queue_id, position, track_id) VALUES (?1, ?2, ?3)",
                )
                .map_err(|e| e.to_string())?;
            for (pos, tid) in orig.track_ids.iter().enumerate() {
                ins_stmt
                    .execute(params![new_id, pos as i64, tid])
                    .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;

        Ok(Queue {
            id: new_id,
            name: new_name,
            track_ids: orig.track_ids,
            current_index: orig.current_index,
            saved_position_sec: orig.saved_position_sec,
            created_at: now,
            updated_at: now,
        })
    }

    pub fn delete_queue(&self, queue_id: &str) -> Result<(), String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;

        let exists: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM queues WHERE id = ?1",
                params![queue_id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if exists == 0 {
            return Err("Queue not found".to_string());
        }

        let count: i64 = tx
            .query_row("SELECT COUNT(*) FROM queues", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if count <= 1 {
            return Err("Cannot delete the last remaining queue".to_string());
        }

        tx.execute("DELETE FROM queues WHERE id = ?1", params![queue_id])
            .map_err(|e| e.to_string())?;
        ensure_default_queue_in_tx(&tx)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn save_queue_playback_cursor(
        &self,
        queue_id: &str,
        current_index: usize,
        saved_position_sec: f64,
    ) -> Result<(), String> {
        let now = Utc::now().timestamp();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE queues SET current_index = ?2, saved_position_sec = ?3, updated_at = ?4 WHERE id = ?1",
            params![
                queue_id,
                current_index as i64,
                sanitize_pos_sec(saved_position_sec),
                now
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn set_queue_tracks(
        &self,
        queue_id: &str,
        track_ids: &[String],
        start_index: usize,
        saved_position_sec: f64,
    ) -> Result<Queue, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let queue =
            set_queue_tracks_in_tx(&tx, queue_id, track_ids, start_index, saved_position_sec)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(queue)
    }

    pub fn enqueue_tracks(
        &self,
        queue_id: &str,
        new_track_ids: &[String],
        mode: &str,
    ) -> Result<Queue, String> {
        let (queue, _) = self.enqueue_tracks_checked(queue_id, new_track_ids, mode)?;
        Ok(queue)
    }

    pub fn enqueue_tracks_checked(
        &self,
        queue_id: &str,
        new_track_ids: &[String],
        mode: &str,
    ) -> Result<(Queue, bool), String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let queue = get_queue_conn(&tx, queue_id)?
            .ok_or_else(|| "Queue not found".to_string())?;
        let was_empty = queue.track_ids.is_empty();

        if new_track_ids.is_empty() {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok((queue, was_empty));
        }

        let mut tracks = queue.track_ids.clone();
        if tracks.is_empty() {
            tracks.extend_from_slice(new_track_ids);
            let updated = set_queue_tracks_in_tx(&tx, queue_id, &tracks, 0, 0.0)?;
            tx.commit().map_err(|e| e.to_string())?;
            return Ok((updated, true));
        }

        if mode == "next" {
            let insert_at = (queue.current_index + 1).min(tracks.len());
            tracks.splice(insert_at..insert_at, new_track_ids.iter().cloned());
        } else {
            tracks.extend_from_slice(new_track_ids);
        }
        let updated = set_queue_tracks_in_tx(
            &tx,
            queue_id,
            &tracks,
            queue.current_index,
            queue.saved_position_sec,
        )?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok((updated, false))
    }

    pub fn reorder_queue_track(
        &self,
        queue_id: &str,
        from_index: usize,
        to_index: usize,
    ) -> Result<Queue, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut queue = get_queue_conn(&tx, queue_id)?
            .ok_or_else(|| "Queue not found".to_string())?;
        if from_index >= queue.track_ids.len() || to_index >= queue.track_ids.len() {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(queue);
        }
        if from_index == to_index {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(queue);
        }
        let item = queue.track_ids.remove(from_index);
        queue.track_ids.insert(to_index, item);

        let mut cur = queue.current_index;
        if cur == from_index {
            cur = to_index;
        } else if from_index < cur && to_index >= cur {
            cur -= 1;
        } else if from_index > cur && to_index <= cur {
            cur += 1;
        }

        let updated = set_queue_tracks_in_tx(
            &tx,
            queue_id,
            &queue.track_ids,
            cur,
            queue.saved_position_sec,
        )?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(updated)
    }

    pub fn remove_queue_track(&self, queue_id: &str, index: usize) -> Result<(Queue, bool), String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut queue = get_queue_conn(&tx, queue_id)?
            .ok_or_else(|| "Queue not found".to_string())?;
        if index >= queue.track_ids.len() {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok((queue, false));
        }
        queue.track_ids.remove(index);
        let removed_current = index == queue.current_index;
        let mut next_idx = queue.current_index;
        let mut next_pos = queue.saved_position_sec;

        if queue.track_ids.is_empty() {
            next_idx = 0;
            next_pos = 0.0;
        } else if index < queue.current_index {
            next_idx = queue.current_index.saturating_sub(1);
        } else if removed_current {
            next_idx = index.min(queue.track_ids.len() - 1);
            next_pos = 0.0;
        }

        let updated =
            set_queue_tracks_in_tx(&tx, queue_id, &queue.track_ids, next_idx, next_pos)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok((updated, removed_current))
    }

    pub fn clear_queue(&self, queue_id: &str) -> Result<Queue, String> {
        self.set_queue_tracks(queue_id, &[], 0, 0.0)
    }

    pub fn get_all_playlists(&self) -> Result<Vec<Playlist>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, name, created_at, updated_at FROM playlists ORDER BY created_at ASC, rowid ASC",
            )
            .map_err(|e| e.to_string())?;
        let raw: Vec<(String, String, i64, i64)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;

        let mut pstmt = conn
            .prepare(
                "SELECT track_id FROM playlist_tracks WHERE playlist_id = ?1 ORDER BY position ASC",
            )
            .map_err(|e| e.to_string())?;

        let mut out = Vec::with_capacity(raw.len());
        for (id, name, created_at, updated_at) in raw {
            let track_ids: Vec<String> = pstmt
                .query_map(params![id], |r| r.get(0))
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            out.push(Playlist {
                id,
                name,
                track_ids,
                created_at,
                updated_at,
            });
        }
        Ok(out)
    }

    pub fn create_playlist(&self, name: &str) -> Result<Playlist, String> {
        let trimmed = name.trim();
        let final_name = if trimmed.is_empty() {
            "New Playlist"
        } else {
            trimmed
        };
        let id = generate_unique_id("pl", final_name);
        let now = Utc::now().timestamp();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO playlists (id, name, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
            params![id, final_name, now],
        )
        .map_err(|e| e.to_string())?;
        Ok(Playlist {
            id,
            name: final_name.to_string(),
            track_ids: Vec::new(),
            created_at: now,
            updated_at: now,
        })
    }

    pub fn rename_playlist(&self, id: &str, name: &str) -> Result<(), String> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err("Playlist name cannot be empty".to_string());
        }
        let now = Utc::now().timestamp();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let changed = conn
            .execute(
                "UPDATE playlists SET name = ?2, updated_at = ?3 WHERE id = ?1",
                params![id, trimmed, now],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("Playlist not found".to_string());
        }
        Ok(())
    }

    pub fn delete_playlist(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let changed = conn
            .execute("DELETE FROM playlists WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("Playlist not found".to_string());
        }
        Ok(())
    }

    pub fn add_to_playlist(&self, playlist_id: &str, track_ids: &[String]) -> Result<(), String> {
        let now = Utc::now().timestamp();
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;

        let exists: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM playlists WHERE id = ?1",
                params![playlist_id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if exists == 0 {
            return Err("Playlist not found".to_string());
        }

        let existing: Vec<String> = {
            let mut stmt = tx
                .prepare(
                    "SELECT track_id FROM playlist_tracks WHERE playlist_id = ?1 ORDER BY position ASC",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![playlist_id], |r| r.get(0))
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?
        };

        let mut next_pos: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(position), -1) + 1 FROM playlist_tracks WHERE playlist_id = ?1",
                params![playlist_id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;

        let mut seen: HashSet<String> = existing.into_iter().collect();
        {
            let mut check_stmt = tx
                .prepare_cached("SELECT COUNT(*) FROM tracks WHERE id = ?1")
                .map_err(|e| e.to_string())?;
            let mut ins_stmt = tx
                .prepare_cached(
                    "INSERT INTO playlist_tracks (playlist_id, position, track_id) VALUES (?1, ?2, ?3)",
                )
                .map_err(|e| e.to_string())?;
            for tid in track_ids {
                if seen.insert(tid.clone()) {
                    let track_exists: i64 = check_stmt
                        .query_row(params![tid], |r| r.get(0))
                        .map_err(|e| e.to_string())?;
                    if track_exists == 0 {
                        return Err(format!("Track not found: {tid}"));
                    }
                    ins_stmt
                        .execute(params![playlist_id, next_pos, tid])
                        .map_err(|e| e.to_string())?;
                    next_pos += 1;
                }
            }
        }
        tx.execute(
            "UPDATE playlists SET updated_at = ?2 WHERE id = ?1",
            params![playlist_id, now],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn remove_from_playlist(&self, playlist_id: &str, track_id: &str) -> Result<(), String> {
        let now = Utc::now().timestamp();
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;

        let exists: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM playlists WHERE id = ?1",
                params![playlist_id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if exists == 0 {
            return Err("Playlist not found".to_string());
        }

        tx.execute(
            "DELETE FROM playlist_tracks WHERE playlist_id = ?1 AND track_id = ?2",
            params![playlist_id, track_id],
        )
        .map_err(|e| e.to_string())?;
        recompact_playlist(&tx, playlist_id)?;
        tx.execute(
            "UPDATE playlists SET updated_at = ?2 WHERE id = ?1",
            params![playlist_id, now],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }
}

fn ensure_default_queue_in_tx(tx: &Transaction<'_>) -> Result<(), String> {
    let count: i64 = tx
        .query_row("SELECT COUNT(*) FROM queues", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    if count == 0 {
        let now = Utc::now().timestamp();
        tx.execute(
            "INSERT INTO queues (id, name, current_index, saved_position_sec, created_at, updated_at)
             VALUES (?1, ?2, 0, 0.0, ?3, ?3)",
            params!["main", "Main Queue", now],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES ('active_queue_id', 'main')",
            [],
        )
        .map_err(|e| e.to_string())?;
    } else {
        let active_exists: Option<String> = tx
            .query_row(
                "SELECT value FROM settings WHERE key = 'active_queue_id'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let valid = if let Some(ref aid) = active_exists {
            let exists: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM queues WHERE id = ?1",
                    params![aid],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            exists > 0
        } else {
            false
        };
        if !valid {
            let first_id: String = tx
                .query_row(
                    "SELECT id FROM queues ORDER BY created_at ASC, rowid ASC LIMIT 1",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES ('active_queue_id', ?1)",
                params![first_id],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn get_queue_conn(conn: &Connection, queue_id: &str) -> Result<Option<Queue>, String> {
    let header: Option<(String, String, usize, f64, i64, i64)> = conn
        .query_row(
            "SELECT id, name, current_index, saved_position_sec, created_at, updated_at
             FROM queues WHERE id = ?1",
            params![queue_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get::<_, i64>(2)?.max(0) as usize,
                    sanitize_pos_sec(r.get(3)?),
                    r.get(4)?,
                    r.get(5)?,
                ))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;

    let Some((id, name, current_index, saved_position_sec, created_at, updated_at)) = header else {
        return Ok(None);
    };

    let mut stmt = conn
        .prepare("SELECT track_id FROM queue_tracks WHERE queue_id = ?1 ORDER BY position ASC")
        .map_err(|e| e.to_string())?;
    let track_ids: Vec<String> = stmt
        .query_map(params![id], |r| r.get(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let clamped_index = if track_ids.is_empty() {
        0
    } else {
        current_index.min(track_ids.len() - 1)
    };
    let clamped_pos = if track_ids.is_empty() {
        0.0
    } else {
        saved_position_sec
    };

    Ok(Some(Queue {
        id,
        name,
        track_ids,
        current_index: clamped_index,
        saved_position_sec: clamped_pos,
        created_at,
        updated_at,
    }))
}

fn set_queue_tracks_in_tx(
    tx: &Transaction<'_>,
    queue_id: &str,
    track_ids: &[String],
    start_index: usize,
    saved_position_sec: f64,
) -> Result<Queue, String> {
    let exists: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM queues WHERE id = ?1",
            params![queue_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if exists == 0 {
        return Err("Queue not found".to_string());
    }

    {
        let mut check_stmt = tx
            .prepare_cached("SELECT COUNT(*) FROM tracks WHERE id = ?1")
            .map_err(|e| e.to_string())?;
        for tid in track_ids {
            let track_exists: i64 = check_stmt
                .query_row(params![tid], |r| r.get(0))
                .map_err(|e| e.to_string())?;
            if track_exists == 0 {
                return Err(format!("Track not found: {tid}"));
            }
        }
    }

    let now = Utc::now().timestamp();
    let clamped_idx = if track_ids.is_empty() {
        0
    } else {
        start_index.min(track_ids.len() - 1)
    };
    let clean_pos = if track_ids.is_empty() {
        0.0
    } else {
        sanitize_pos_sec(saved_position_sec)
    };

    tx.execute(
        "DELETE FROM queue_tracks WHERE queue_id = ?1",
        params![queue_id],
    )
    .map_err(|e| e.to_string())?;
    {
        let mut ins_stmt = tx
            .prepare_cached(
                "INSERT INTO queue_tracks (queue_id, position, track_id) VALUES (?1, ?2, ?3)",
            )
            .map_err(|e| e.to_string())?;
        for (idx, tid) in track_ids.iter().enumerate() {
            ins_stmt
                .execute(params![queue_id, idx as i64, tid])
                .map_err(|e| e.to_string())?;
        }
    }
    tx.execute(
        "UPDATE queues SET current_index = ?2, saved_position_sec = ?3, updated_at = ?4 WHERE id = ?1",
        params![queue_id, clamped_idx as i64, clean_pos, now],
    )
    .map_err(|e| e.to_string())?;

    get_queue_conn(tx, queue_id)?.ok_or_else(|| "Queue not found".to_string())
}

struct PreQueueCursor {
    current_index: usize,
    saved_position_sec: f64,
    had_tracks: bool,
}

fn snapshot_queue_cursors_in_tx(
    tx: &Transaction<'_>,
) -> Result<HashMap<String, PreQueueCursor>, String> {
    let mut stmt = tx
        .prepare("SELECT id, current_index, saved_position_sec FROM queues")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?.max(0) as usize,
                sanitize_pos_sec(r.get::<_, f64>(2)?),
            ))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let mut out = HashMap::with_capacity(rows.len());
    for (qid, cur_idx, saved_pos) in rows {
        let len: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM queue_tracks WHERE queue_id = ?1",
                params![qid],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        out.insert(
            qid,
            PreQueueCursor {
                current_index: cur_idx,
                saved_position_sec: saved_pos,
                had_tracks: len > 0,
            },
        );
    }
    Ok(out)
}

fn recompact_all_positions_and_cursors(
    tx: &Transaction<'_>,
    pre_cursors: &HashMap<String, PreQueueCursor>,
) -> Result<(), String> {
    let queue_ids: Vec<String> = {
        let mut stmt = tx.prepare("SELECT id FROM queues").map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };

    {
        let mut sel_qt = tx
            .prepare_cached(
                "SELECT position, track_id FROM queue_tracks WHERE queue_id = ?1 ORDER BY position ASC",
            )
            .map_err(|e| e.to_string())?;
        let mut del_qt = tx
            .prepare_cached("DELETE FROM queue_tracks WHERE queue_id = ?1")
            .map_err(|e| e.to_string())?;
        let mut ins_qt = tx
            .prepare_cached(
                "INSERT INTO queue_tracks (queue_id, position, track_id) VALUES (?1, ?2, ?3)",
            )
            .map_err(|e| e.to_string())?;
        let mut upd_q = tx
            .prepare_cached(
                "UPDATE queues SET current_index = ?2, saved_position_sec = ?3 WHERE id = ?1",
            )
            .map_err(|e| e.to_string())?;

        for qid in queue_ids {
            let surviving: Vec<(usize, String)> = sel_qt
                .query_map(params![qid], |r| {
                    Ok((r.get::<_, i64>(0)?.max(0) as usize, r.get::<_, String>(1)?))
                })
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;

            del_qt.execute(params![qid]).map_err(|e| e.to_string())?;
            for (idx, (_, tid)) in surviving.iter().enumerate() {
                ins_qt
                    .execute(params![qid, idx as i64, tid])
                    .map_err(|e| e.to_string())?;
            }

            if let Some(prev) = pre_cursors.get(&qid) {
                let (next_idx, next_pos) = if surviving.is_empty() || !prev.had_tracks {
                    (0usize, 0.0f64)
                } else if let Some(new_pos) = surviving
                    .iter()
                    .position(|(old_pos, _)| *old_pos == prev.current_index)
                {
                    (new_pos, prev.saved_position_sec)
                } else {
                    let before_count = surviving
                        .iter()
                        .filter(|(old_pos, _)| *old_pos < prev.current_index)
                        .count();
                    (before_count.min(surviving.len() - 1), 0.0f64)
                };

                upd_q
                    .execute(params![qid, next_idx as i64, next_pos])
                    .map_err(|e| e.to_string())?;
            }
        }
    }

    let pl_ids: Vec<String> = {
        let mut stmt = tx
            .prepare("SELECT id FROM playlists")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };
    for pid in pl_ids {
        recompact_playlist(tx, &pid)?;
    }
    Ok(())
}

fn recompact_playlist(tx: &Transaction<'_>, playlist_id: &str) -> Result<(), String> {
    let tids: Vec<String> = {
        let mut stmt = tx
            .prepare(
                "SELECT track_id FROM playlist_tracks WHERE playlist_id = ?1 ORDER BY position ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![playlist_id], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };
    tx.execute(
        "DELETE FROM playlist_tracks WHERE playlist_id = ?1",
        params![playlist_id],
    )
    .map_err(|e| e.to_string())?;
    let mut ins_stmt = tx
        .prepare_cached(
            "INSERT INTO playlist_tracks (playlist_id, position, track_id) VALUES (?1, ?2, ?3)",
        )
        .map_err(|e| e.to_string())?;
    for (idx, tid) in tids.iter().enumerate() {
        ins_stmt
            .execute(params![playlist_id, idx as i64, tid])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn migrate_schema(conn: &Connection) -> Result<(), String> {
    let version: u32 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if version < 1 {
        let existing_cols: HashSet<String> = {
            let mut stmt = conn
                .prepare("PRAGMA table_info(tracks)")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(1))
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?
                .into_iter()
                .map(|c| c.to_ascii_lowercase())
                .collect()
        };
        for (col, sql_ty) in [
            ("disc_number", "INTEGER"),
            ("bit_depth", "INTEGER"),
            ("channels", "INTEGER"),
            ("replay_gain_db", "REAL"),
        ] {
            if !existing_cols.contains(col) {
                conn.execute(&format!("ALTER TABLE tracks ADD COLUMN {col} {sql_ty}"), [])
                    .map_err(|e| format!("Migration failed adding {col}: {e}"))?;
            }
        }
        conn.execute_batch("PRAGMA user_version = 1;")
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn map_track_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Track> {
    Ok(Track {
        id: row.get(0)?,
        file_path: row.get(1)?,
        folder_path: row.get(2)?,
        file_name: row.get(3)?,
        title: row.get(4)?,
        artist: row.get(5)?,
        album: row.get(6)?,
        album_artist: row.get(7)?,
        genre: row.get(8)?,
        year: row
            .get::<_, Option<i64>>(9)?
            .and_then(|v| u32::try_from(v).ok()),
        track_number: row
            .get::<_, Option<i64>>(10)?
            .and_then(|v| u32::try_from(v).ok()),
        duration_sec: sanitize_pos_sec(row.get(11)?),
        bitrate_kbps: row
            .get::<_, Option<i64>>(12)?
            .and_then(|v| u32::try_from(v).ok()),
        sample_rate: row
            .get::<_, Option<i64>>(13)?
            .and_then(|v| u32::try_from(v).ok()),
        format: row.get(14)?,
        cover_path: row.get(15)?,
        has_lyrics: row.get::<_, i64>(16)? != 0,
        is_favorite: row.get::<_, i64>(17)? != 0,
        play_count: row.get::<_, i64>(18)?.max(0) as u32,
        last_played_at: row.get(19)?,
        added_at: row.get(20)?,
        file_modified_at: row.get(21)?,
        file_size_bytes: row.get::<_, i64>(22)?.max(0) as u64,
        disc_number: row
            .get::<_, Option<i64>>(23)?
            .and_then(|v| u32::try_from(v).ok()),
        bit_depth: row
            .get::<_, Option<i64>>(24)?
            .and_then(|v| u32::try_from(v).ok()),
        channels: row
            .get::<_, Option<i64>>(25)?
            .and_then(|v| u16::try_from(v).ok()),
        replay_gain_db: row.get(26)?,
    })
}

pub fn folder_dedup_key(raw: &str) -> String {
    let norm = normalize_path_str(raw);
    if cfg!(target_os = "windows") {
        norm.to_lowercase()
    } else {
        norm
    }
}

#[cfg(target_os = "windows")]
pub fn normalize_path_str(raw: &str) -> String {
    let s = raw.trim().replace('/', "\\");
    if s.is_empty() {
        return String::new();
    }
    let stripped = if let Some(unc_rest) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc_rest}")
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        s
    };

    let bytes = stripped.as_bytes();
    // Preserve drive root like "C:\" even if given "C:\\\\"
    if bytes.len() >= 3 && bytes[1] == b':' && bytes[2] == b'\\' {
        let trimmed = stripped.trim_end_matches('\\');
        if trimmed.len() == 2 {
            return format!(r"{trimmed}\");
        }
        return trimmed.to_string();
    }

    if stripped.len() > 2 && stripped.ends_with('\\') && !stripped.starts_with(r"\\") {
        return stripped.trim_end_matches('\\').to_string();
    }
    if stripped.starts_with(r"\\") {
        let trimmed = stripped.trim_end_matches('\\');
        return trimmed.to_string();
    }
    stripped
}

#[cfg(not(target_os = "windows"))]
pub fn normalize_path_str(raw: &str) -> String {
    let s = raw.trim().replace('\\', "/");
    if s.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(s.len());
    let mut prev_slash = false;
    for ch in s.chars() {
        if ch == '/' {
            if !prev_slash {
                out.push('/');
                prev_slash = true;
            }
        } else {
            out.push(ch);
            prev_slash = false;
        }
    }
    if out.len() > 1 {
        out.trim_end_matches('/').to_string()
    } else {
        out
    }
}

pub fn is_path_under(file_path: &str, folder: &str) -> bool {
    let fp = folder_dedup_key(file_path);
    let fl = folder_dedup_key(folder);
    if fl.is_empty() {
        return false;
    }
    if fp == fl {
        return true;
    }
    let sep = if cfg!(target_os = "windows") { '\\' } else { '/' };
    let prefix = if fl.ends_with(sep) {
        fl
    } else {
        format!("{fl}{sep}")
    };
    fp.starts_with(&prefix)
}

pub fn make_track_id(file_path: &Path) -> String {
    let key = folder_dedup_key(&file_path.to_string_lossy());
    format!("{:x}", md5::compute(key.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TempDb {
        dir: PathBuf,
        db: Database,
    }

    impl TempDb {
        fn new(label: &str) -> Self {
            let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let dir = std::env::temp_dir().join(format!("musicolet_db_test_{label}_{nanos}_{seq}"));
            let db = Database::init_in_dir(&dir).expect("init_in_dir failed");
            Self { dir, db }
        }
    }

    impl Drop for TempDb {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn schema_migration_upgrades_legacy_v0_table() {
        let dir = std::env::temp_dir().join(format!(
            "musicolet_v0_migrate_{}_{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("musicolet_studio.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "
                CREATE TABLE tracks (
                    id TEXT PRIMARY KEY,
                    file_path TEXT UNIQUE NOT NULL,
                    folder_path TEXT NOT NULL,
                    file_name TEXT NOT NULL,
                    title TEXT NOT NULL,
                    artist TEXT NOT NULL,
                    album TEXT NOT NULL,
                    album_artist TEXT NOT NULL,
                    genre TEXT NOT NULL,
                    year INTEGER,
                    track_number INTEGER,
                    duration_sec REAL NOT NULL,
                    bitrate_kbps INTEGER,
                    sample_rate INTEGER,
                    format TEXT NOT NULL,
                    cover_path TEXT,
                    has_lyrics INTEGER NOT NULL DEFAULT 0,
                    is_favorite INTEGER NOT NULL DEFAULT 0,
                    play_count INTEGER NOT NULL DEFAULT 0,
                    last_played_at INTEGER,
                    added_at INTEGER NOT NULL,
                    file_modified_at INTEGER NOT NULL,
                    file_size_bytes INTEGER NOT NULL
                );
                PRAGMA user_version = 0;
                ",
            )
            .unwrap();
        }
        let db = Database::init_in_dir(&dir).unwrap();
        let tr = make_track("t_mig", r"C:\Music", "song.mp3", 1);
        seed_tracks(&db, &[tr]);
        let fetched = db.get_track_by_id("t_mig").unwrap().unwrap();
        assert_eq!(fetched.disc_number, Some(1));
        assert_eq!(fetched.bit_depth, Some(16));
        assert_eq!(fetched.channels, Some(2));
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn make_track(id: &str, folder: &str, name: &str, track_no: u32) -> Track {
        let file_path = format!(r"{folder}\{name}");
        Track {
            id: id.to_string(),
            file_path,
            folder_path: folder.to_string(),
            file_name: name.to_string(),
            title: format!("Title {id}"),
            artist: "Artist".to_string(),
            album: "Album".to_string(),
            album_artist: "Artist".to_string(),
            genre: "Rock".to_string(),
            year: Some(2024),
            track_number: Some(track_no),
            duration_sec: 180.0,
            bitrate_kbps: Some(320),
            sample_rate: Some(44100),
            disc_number: Some(1),
            bit_depth: Some(16),
            channels: Some(2),
            replay_gain_db: None,
            format: "MP3".to_string(),
            cover_path: None,
            has_lyrics: false,
            is_favorite: false,
            play_count: 0,
            last_played_at: None,
            added_at: 1000,
            file_modified_at: 2000,
            file_size_bytes: 12345,
        }
    }

    fn seed_tracks(db: &Database, tracks: &[Track]) {
        let ids: HashSet<String> = tracks.iter().map(|t| t.id.clone()).collect();
        db.upsert_scanned_tracks(tracks, &ids).unwrap();
    }

    #[test]
    fn path_normalization_handles_unc_and_drive_roots() {
        #[cfg(target_os = "windows")]
        {
            assert_eq!(normalize_path_str(r"\\?\C:\Music\"), r"C:\Music");
            assert_eq!(normalize_path_str(r"\\?\C:\\\\"), r"C:\");
            assert_eq!(normalize_path_str(r"C:/Music/Rock/"), r"C:\Music\Rock");
            assert_eq!(
                normalize_path_str(r"\\?\UNC\nas\share\Music\"),
                r"\\nas\share\Music"
            );
            assert!(is_path_under(r"C:\Music\Rock\a.mp3", r"c:/music/"));
            assert!(!is_path_under(r"C:\Music2\a.mp3", r"C:\Music"));
            assert!(is_path_under(r"C:\a.mp3", r"C:\"));
        }
        #[cfg(not(target_os = "windows"))]
        {
            assert_eq!(normalize_path_str("/home/user/Music/"), "/home/user/Music");
            assert_eq!(normalize_path_str("///"), "/");
            assert!(is_path_under("/home/user/Music/a.mp3", "/home/user/Music/"));
            assert!(!is_path_under("/home/user/Music2/a.mp3", "/home/user/Music"));
            assert!(!is_path_under("/home/user/music/a.mp3", "/home/user/Music"));
        }
    }

    #[test]
    fn default_queue_and_rapid_queue_creation_work() {
        let t = TempDb::new("queues");
        let queues = t.db.get_all_queues().unwrap();
        assert_eq!(queues.len(), 1);
        assert_eq!(queues[0].id, "main");
        assert_eq!(
            t.db.get_setting("active_queue_id").unwrap().as_deref(),
            Some("main")
        );

        let q1 = t.db.create_queue("Same Name").unwrap();
        let q2 = t.db.create_queue("Same Name").unwrap();
        assert_ne!(q1.id, q2.id);

        let empty_named = t.db.create_queue("   ").unwrap();
        assert_eq!(empty_named.name, "New Queue");

        assert!(t.db.rename_queue(&q1.id, "  ").is_err());
        assert!(t.db.rename_queue("missing_q", "X").is_err());
        t.db.rename_queue(&q1.id, "Workout").unwrap();
        assert_eq!(t.db.get_queue(&q1.id).unwrap().unwrap().name, "Workout");
    }

    #[test]
    fn multi_queue_cursor_save_restore_and_delete() {
        let t = TempDb::new("cursors");
        let tracks = vec![
            make_track("t1", r"C:\Music", "01.mp3", 1),
            make_track("t2", r"C:\Music", "02.mp3", 2),
            make_track("t3", r"C:\Music", "03.mp3", 3),
        ];
        seed_tracks(&t.db, &tracks);

        let q2 = t.db.create_queue("Chill").unwrap();
        t.db.set_queue_tracks(
            "main",
            &["t1".into(), "t2".into(), "t3".into()],
            1,
            42.5,
        )
        .unwrap();
        t.db.set_queue_tracks(&q2.id, &["t3".into(), "t1".into()], 1, 99.0)
            .unwrap();

        t.db.save_queue_playback_cursor("main", 2, -10.0).unwrap();
        let main_q = t.db.get_queue("main").unwrap().unwrap();
        assert_eq!(main_q.current_index, 2);
        assert_eq!(main_q.saved_position_sec, 0.0);

        t.db.save_queue_playback_cursor("main", 1, f64::NAN).unwrap();
        let main_q = t.db.get_queue("main").unwrap().unwrap();
        assert_eq!(main_q.saved_position_sec, 0.0);

        let dup = t.db.duplicate_queue(&q2.id).unwrap();
        assert_eq!(dup.track_ids, vec!["t3", "t1"]);
        assert_eq!(dup.current_index, 1);
        assert_eq!(dup.saved_position_sec, 99.0);

        assert!(t.db.delete_queue("missing_q").is_err());
        t.db.delete_queue("main").unwrap();
        let next_active = t.db.get_setting("active_queue_id").unwrap().unwrap();
        assert_eq!(next_active, q2.id);

        t.db.delete_queue(&dup.id).unwrap();
        assert!(t.db.delete_queue(&q2.id).is_err());
    }

    #[test]
    fn queue_mutations_enqueue_reorder_remove_and_clear() {
        let t = TempDb::new("qmut");
        let tracks = vec![
            make_track("t1", r"C:\Music", "01.mp3", 1),
            make_track("t2", r"C:\Music", "02.mp3", 2),
            make_track("t3", r"C:\Music", "03.mp3", 3),
            make_track("t4", r"C:\Music", "04.mp3", 4),
        ];
        seed_tracks(&t.db, &tracks);

        let (q, was_empty) = t
            .db
            .enqueue_tracks_checked("main", &["t1".into(), "t2".into()], "last")
            .unwrap();
        assert!(was_empty);
        assert_eq!(q.track_ids, vec!["t1", "t2"]);

        let (q, was_empty2) = t
            .db
            .enqueue_tracks_checked("main", &["t3".into()], "next")
            .unwrap();
        assert!(!was_empty2);
        assert_eq!(q.track_ids, vec!["t1", "t3", "t2"]);

        let q = t.db.enqueue_tracks("main", &["t4".into()], "last").unwrap();
        assert_eq!(q.track_ids, vec!["t1", "t3", "t2", "t4"]);

        // Reorder current index 0 -> 2
        let q = t.db.reorder_queue_track("main", 0, 2).unwrap();
        assert_eq!(q.track_ids, vec!["t3", "t2", "t1", "t4"]);
        assert_eq!(q.current_index, 2);

        // Move index 3 before current (3 -> 1): current should shift 2 -> 3
        let q = t.db.reorder_queue_track("main", 3, 1).unwrap();
        assert_eq!(q.track_ids, vec!["t3", "t4", "t2", "t1"]);
        assert_eq!(q.current_index, 3);

        // Remove track before current -> current shifts 3 -> 2
        let (q, removed_cur) = t.db.remove_queue_track("main", 0).unwrap();
        assert!(!removed_cur);
        assert_eq!(q.track_ids, vec!["t4", "t2", "t1"]);
        assert_eq!(q.current_index, 2);

        // Remove current track (last index 2) -> clamped to 1
        let (q, removed_cur) = t.db.remove_queue_track("main", 2).unwrap();
        assert!(removed_cur);
        assert_eq!(q.track_ids, vec!["t4", "t2"]);
        assert_eq!(q.current_index, 1);

        let q = t.db.clear_queue("main").unwrap();
        assert!(q.track_ids.is_empty());
        assert_eq!(q.current_index, 0);
        assert_eq!(q.saved_position_sec, 0.0);
    }

    #[test]
    fn track_cascade_deletion_recompacts_positions_and_preserves_cursor_even_with_duplicates() {
        let t = TempDb::new("cascade");
        let tracks = vec![
            make_track("t1", r"C:\A", "01.mp3", 1),
            make_track("t2", r"C:\B", "02.mp3", 2),
            make_track("t3", r"C:\B", "03.mp3", 3),
        ];
        t.db.add_folders(&[r"C:\A".into(), r"C:\B".into()]).unwrap();
        seed_tracks(&t.db, &tracks);

        // Queue has duplicate t2 at index 1 and 3; cursor is at second t2 (index 3) at 77.5s
        t.db.set_queue_tracks(
            "main",
            &["t1".into(), "t2".into(), "t3".into(), "t2".into()],
            3,
            77.5,
        )
        .unwrap();

        let q_del = t.db.create_queue("DeleteTarget").unwrap();
        t.db.set_queue_tracks(&q_del.id, &["t2".into(), "t1".into(), "t3".into()], 1, 50.0)
            .unwrap();

        // Removing folder C:\A deletes t1
        t.db.remove_folder(r"c:/a/").unwrap();

        let main_q = t.db.get_queue("main").unwrap().unwrap();
        assert_eq!(main_q.track_ids, vec!["t2", "t3", "t2"]);
        assert_eq!(main_q.current_index, 2);
        assert_eq!(main_q.saved_position_sec, 77.5);

        // q_del had t1 (the current track) deleted -> lands on next track t3 (index 1) and resets pos
        let q_del_after = t.db.get_queue(&q_del.id).unwrap().unwrap();
        assert_eq!(q_del_after.track_ids, vec!["t2", "t3"]);
        assert_eq!(q_del_after.current_index, 1);
        assert_eq!(q_del_after.saved_position_sec, 0.0);
    }

    #[test]
    fn rescan_upsert_preserves_favorites_and_play_stats() {
        let t = TempDb::new("upsert");
        let mut t1 = make_track("t1", r"C:\Music", "01.mp3", 1);
        let t2 = make_track("t2", r"C:\Music", "02.mp3", 2);
        seed_tracks(&t.db, &[t1.clone(), t2]);

        assert!(t.db.toggle_favorite("t1").unwrap());
        t.db.record_track_play("t1").unwrap();
        t.db.record_track_play("t1").unwrap();

        // Simulate rescan where t1 tags updated and t2 disappeared from disk
        t1.title = "Updated Title".to_string();
        t1.is_favorite = false;
        t1.play_count = 0;
        let valid: HashSet<String> = ["t1".to_string()].into_iter().collect();
        t.db.upsert_scanned_tracks(&[t1], &valid).unwrap();

        let all = t.db.get_all_tracks().unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].title, "Updated Title");
        assert!(all[0].is_favorite);
        assert_eq!(all[0].play_count, 2);
        assert!(all[0].last_played_at.is_some());
    }

    #[test]
    fn playlist_mutations_and_edge_cases() {
        let t = TempDb::new("playlists");
        let tracks = vec![
            make_track("t1", r"C:\Music", "01.mp3", 1),
            make_track("t2", r"C:\Music", "02.mp3", 2),
            make_track("t3", r"C:\Music", "03.mp3", 3),
        ];
        seed_tracks(&t.db, &tracks);

        let pl = t.db.create_playlist("  Roadtrip  ").unwrap();
        assert_eq!(pl.name, "Roadtrip");

        let pl_empty = t.db.create_playlist("   ").unwrap();
        assert_eq!(pl_empty.name, "New Playlist");

        assert!(t.db.rename_playlist(&pl.id, " ").is_err());
        assert!(t.db.rename_playlist("missing_pl", "Valid").is_err());
        t.db.rename_playlist(&pl.id, "Night Drive").unwrap();

        // Deduplicates existing & repeated inputs
        t.db.add_to_playlist(&pl.id, &["t1".into(), "t2".into(), "t1".into()])
            .unwrap();
        t.db.add_to_playlist(&pl.id, &["t2".into(), "t3".into()])
            .unwrap();

        assert!(t.db.add_to_playlist("missing_pl", &["t1".into()]).is_err());
        assert!(t.db.add_to_playlist(&pl.id, &["missing_track".into()]).is_err());

        t.db.remove_from_playlist(&pl.id, "t2").unwrap();
        let all = t.db.get_all_playlists().unwrap();
        let found = all.into_iter().find(|p| p.id == pl.id).unwrap();
        assert_eq!(found.name, "Night Drive");
        assert_eq!(found.track_ids, vec!["t1", "t3"]);

        assert!(t.db.remove_from_playlist("missing_pl", "t1").is_err());
        t.db.delete_playlist(&pl.id).unwrap();
        assert!(t.db.delete_playlist(&pl.id).is_err());
    }
}
