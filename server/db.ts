import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ActivityLog,
  AiHighlightClip,
  AppSettings,
  Channel,
  DashboardSummary,
  LocalFileStatus,
  UploadJob,
  Video,
  VideoStatus,
  YouTubePrivacy,
} from '../src/types.ts';
import { resolveSafeStoragePath } from './security.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DB_PATH = path.join(DATA_DIR, 'twitch_parser.db');
export const STORAGE_DIR = path.resolve(process.cwd(), process.env.STORAGE_DIR || 'storage/videos');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(STORAGE_DIR, { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
  CREATE TABLE IF NOT EXISTS channels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    twitch_url TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1,
    poll_interval_minutes INTEGER NOT NULL DEFAULT 15,
    auto_upload INTEGER NOT NULL DEFAULT 1,
    ai_clipping_enabled INTEGER,
    last_polled_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS videos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id INTEGER REFERENCES channels(id) ON DELETE SET NULL,
    source_url TEXT NOT NULL,
    twitch_video_id TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    duration_seconds INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'discovered',
    local_path TEXT,
    file_size_bytes INTEGER NOT NULL DEFAULT 0,
    video_resolution TEXT,
    local_file_status TEXT NOT NULL DEFAULT 'none',
    downloaded_at TEXT,
    retention_expires_at TEXT,
    local_file_deleted_at TEXT,
    youtube_video_id TEXT,
    youtube_privacy TEXT NOT NULL DEFAULT 'unlisted',
    youtube_title TEXT,
    youtube_description TEXT,
    youtube_tags_json TEXT NOT NULL DEFAULT '[]',
    ai_clips_json TEXT NOT NULL DEFAULT '[]',
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS upload_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    youtube_channel_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    quota_consumed INTEGER NOT NULL DEFAULT 0,
    retry_count INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    scheduled_at TEXT NOT NULL,
    completed_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS download_archive (
    twitch_video_id TEXT PRIMARY KEY,
    source_url TEXT NOT NULL,
    recorded_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS admin_credentials (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    username TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS activity_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    level TEXT NOT NULL DEFAULT 'info',
    source TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`);

// Safe column migration for existing SQLite databases on VPS
const videoColumns = db.prepare('PRAGMA table_info(videos)').all() as Array<{ name: string }>;
if (!videoColumns.some((c) => c.name === 'video_resolution')) {
  db.exec('ALTER TABLE videos ADD COLUMN video_resolution TEXT;');
}

export const DEFAULT_SETTINGS: AppSettings = {
  ai_clipping_enabled: false,
  download_quality: 'best',
  poll_interval_default: 15,
  max_uploads_per_day: 6,
  youtube_default_privacy: 'unlisted',
  retention_days: 20,
  storage_backend: 'local',
  s3_bucket: '',
  s3_endpoint: '',
  youtube_channel_name: 'Игровой Компас — VOD Архив',
  youtube_oauth_connected: false,
  youtube_daily_quota_limit: 10000,
};

function nowIso(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

export function addLog(level: 'info' | 'warning' | 'error', source: string, message: string): void {
  db.prepare('INSERT INTO activity_logs (level, source, message, created_at) VALUES (?, ?, ?, ?)').run(
    level,
    source,
    message,
    nowIso()
  );
}

export function getSettings(): AppSettings {
  const rows = db.prepare('SELECT key, value_json FROM settings').all() as Array<{ key: string; value_json: string }>;
  const merged: AppSettings = { ...DEFAULT_SETTINGS };
  for (const row of rows) {
    try {
      const val = JSON.parse(row.value_json);
      if (row.key in merged) {
        (merged as unknown as Record<string, unknown>)[row.key] = val;
      }
    } catch {
      // Ignore malformed JSON entries
    }
  }
  return merged;
}

export function updateSettings(partial: Partial<AppSettings>): AppSettings {
  const current = getSettings();
  const allowedQualities = ['best', '1080p', '720p', '480p', '360p'];
  const nextQuality = allowedQualities.includes(String(partial.download_quality))
    ? (partial.download_quality as AppSettings['download_quality'])
    : current.download_quality;

  const next: AppSettings = {
    ...current,
    ...partial,
    download_quality: nextQuality,
    retention_days: Math.max(1, Math.min(365, Number(partial.retention_days ?? current.retention_days) || 20)),
    poll_interval_default: Math.max(5, Math.min(1440, Number(partial.poll_interval_default ?? current.poll_interval_default) || 15)),
    max_uploads_per_day: Math.max(1, Math.min(50, Number(partial.max_uploads_per_day ?? current.max_uploads_per_day) || 6)),
    youtube_daily_quota_limit: Math.max(1600, Number(partial.youtube_daily_quota_limit ?? current.youtube_daily_quota_limit) || 10000),
  };

  const stmt = db.prepare(
    'INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at'
  );
  const ts = nowIso();
  for (const [k, v] of Object.entries(next)) {
    stmt.run(k, JSON.stringify(v), ts);
  }
  return next;
}

function seedInitialData(): void {
  const existingSettings = db.prepare('SELECT COUNT(*) AS cnt FROM settings').get() as { cnt: number };
  if (existingSettings.cnt === 0) {
    updateSettings(DEFAULT_SETTINGS);
  }

  const existingChannels = db.prepare('SELECT COUNT(*) AS cnt FROM channels').get() as { cnt: number };
  if (existingChannels.cnt > 0) return;

  const day = 86_400_000;
  const hour = 3_600_000;

  const insertChannel = db.prepare(`
    INSERT INTO channels (twitch_url, name, is_active, poll_interval_minutes, auto_upload, ai_clipping_enabled, last_polled_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const ch1 = insertChannel.run(
    'https://www.twitch.tv/igrovoikompas_live',
    'igrovoikompas_live',
    1,
    15,
    1,
    1,
    nowIso(-hour),
    nowIso(-25 * day)
  ).lastInsertRowid as number;

  const ch2 = insertChannel.run(
    'https://www.twitch.tv/stray_stream',
    'stray_stream',
    1,
    30,
    1,
    null,
    nowIso(-2 * hour),
    nowIso(-12 * day)
  ).lastInsertRowid as number;

  const ch3 = insertChannel.run(
    'https://www.twitch.tv/retro_speedruns',
    'retro_speedruns',
    0,
    60,
    0,
    0,
    nowIso(-3 * day),
    nowIso(-18 * day)
  ).lastInsertRowid as number;

  const insertVideo = db.prepare(`
    INSERT INTO videos (
      channel_id, source_url, twitch_video_id, title, duration_seconds, status,
      local_path, file_size_bytes, local_file_status, downloaded_at, retention_expires_at,
      local_file_deleted_at, youtube_video_id, youtube_privacy, youtube_title,
      youtube_description, youtube_tags_json, ai_clips_json, error_message, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // 1. Published video with local file still present (3 days left until 20-day auto cleanup)
  const v1 = insertVideo.run(
    ch1,
    'https://www.twitch.tv/videos/2319485102',
    'v2319485102',
    'Разбор патча 2.1 и прохождение рейда без смертей',
    7420,
    'published',
    'v2319485102.mp4',
    4_820_410_368,
    'present',
    nowIso(-17 * day),
    nowIso(3 * day),
    null,
    'dQw4w9WgXcQ',
    'unlisted',
    'Разбор патча 2.1 и полное прохождение рейда — Twitch VOD',
    'Запись стрима с канала igrovoikompas_live. Автоматический перенос архива.',
    JSON.stringify(['twitch', 'vod', 'igrovoikompas', 'гайд']),
    JSON.stringify([]),
    null,
    nowIso(-17 * day),
    nowIso(-17 * day)
  ).lastInsertRowid as number;

  // Create a lightweight placeholder local file on disk for v1 so manual file deletion actually unlinks a real file
  const v1Path = resolveSafeStoragePath(STORAGE_DIR, 'v2319485102.mp4');
  if (!fs.existsSync(v1Path)) {
    fs.writeFileSync(v1Path, 'TWITCH_VOD_PLACEHOLDER_v2319485102');
  }

  // 2. Published video whose local file was manually deleted after upload
  const v2 = insertVideo.run(
    ch1,
    'https://www.twitch.tv/videos/2318011290',
    'v2318011290',
    'Ночной марафон Elden Ring: все боссы DLC',
    12940,
    'published',
    null,
    7_912_300_000,
    'deleted',
    nowIso(-22 * day),
    nowIso(-2 * day),
    nowIso(-2 * day),
    '9bZkp7q19f0',
    'unlisted',
    'Ночной марафон Elden Ring DLC — полная запись стрима',
    'Архив трансляции.',
    JSON.stringify(['elden ring', 'twitch vod', 'прохождение']),
    JSON.stringify([]),
    null,
    nowIso(-22 * day),
    nowIso(-2 * day)
  ).lastInsertRowid as number;

  // 3. Ready to upload (downloaded 1 day ago, 19 days left)
  const v3Path = resolveSafeStoragePath(STORAGE_DIR, 'v2321990441.mp4');
  if (!fs.existsSync(v3Path)) {
    fs.writeFileSync(v3Path, 'TWITCH_VOD_PLACEHOLDER_v2321990441');
  }
  const v3 = insertVideo.run(
    ch2,
    'https://www.twitch.tv/videos/2321990441',
    'v2321990441',
    'Тестируем новую мету в CS2 и общаемся с чатом',
    5280,
    'ready_to_upload',
    'v2321990441.mp4',
    3_210_980_000,
    'present',
    nowIso(-day),
    nowIso(19 * day),
    null,
    null,
    'unlisted',
    'Новая мета в CS2 — запись трансляции',
    'Обсуждение обновлений и матчи на FACEIT.',
    JSON.stringify(['cs2', 'faceit', 'twitch']),
    JSON.stringify([
      {
        title: 'Клатч 1 в 4 на Mirage',
        startTime: '00:18:10',
        endTime: '00:19:45',
        reason: 'Резкий всплеск сообщений в чате и серия фрагов',
        ffmpegCommand: 'ffmpeg -ss 00:18:10 -to 00:19:45 -i v2321990441.mp4 -c copy clip_1.mp4',
      },
    ]),
    null,
    nowIso(-day),
    nowIso(-4 * hour)
  ).lastInsertRowid as number;

  // 4. Discovered one-off VOD waiting in queue
  insertVideo.run(
    null,
    'https://www.twitch.tv/videos/2322554810',
    'v2322554810',
    'Интервью с разработчиками инди-шутера (разовая ссылка)',
    3150,
    'discovered',
    null,
    0,
    'none',
    null,
    null,
    null,
    null,
    'unlisted',
    null,
    null,
    JSON.stringify([]),
    JSON.stringify([]),
    null,
    nowIso(-3 * hour),
    nowIso(-3 * hour)
  );

  // 5. Error state example (retryable)
  insertVideo.run(
    ch3,
    'https://www.twitch.tv/videos/2320102933',
    'v2320102933',
    'Спидран Half-Life 2 Any% — попытка мирового рекорда',
    4120,
    'error',
    null,
    0,
    'none',
    null,
    null,
    null,
    null,
    'unlisted',
    null,
    null,
    JSON.stringify([]),
    JSON.stringify([]),
    'yt-dlp: HTTP Error 403 при получении HLS-сегмента, требуется повтор',
    nowIso(-6 * hour),
    nowIso(-5 * hour)
  );

  const insertArchive = db.prepare('INSERT OR IGNORE INTO download_archive (twitch_video_id, source_url, recorded_at) VALUES (?, ?, ?)');
  insertArchive.run('v2319485102', 'https://www.twitch.tv/videos/2319485102', nowIso(-17 * day));
  insertArchive.run('v2318011290', 'https://www.twitch.tv/videos/2318011290', nowIso(-22 * day));
  insertArchive.run('v2321990441', 'https://www.twitch.tv/videos/2321990441', nowIso(-day));

  const insertJob = db.prepare(`
    INSERT INTO upload_jobs (video_id, youtube_channel_id, status, quota_consumed, retry_count, error_message, scheduled_at, completed_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertJob.run(v1, 'UC_igrovoikompas_vod', 'completed', 1600, 0, null, nowIso(-17 * day), nowIso(-17 * day), nowIso(-17 * day));
  insertJob.run(v2, 'UC_igrovoikompas_vod', 'completed', 1600, 0, null, nowIso(-22 * day), nowIso(-22 * day), nowIso(-22 * day));
  insertJob.run(v3, 'UC_igrovoikompas_vod', 'queued', 0, 0, null, nowIso(hour), null, nowIso(-2 * hour));

  addLog('info', 'worker-discovery', 'Проверка канала igrovoikompas_live через yt-dlp --flat-playlist завершена (новых VOD: 0).');
  addLog('info', 'worker-cleanup', 'Автоочистка (TTL 20 дн.): удалён локальный файл для v2318011290 (7.37 ГБ освобождено).');
  addLog('warning', 'worker-download', 'Ошибка сегмента при загрузке v2320102933 — задача переведена в статус error.');
}

seedInitialData();

export function runRetentionCleanup(): { deletedCount: number; freedBytes: number } {
  const now = nowIso();
  const expired = db
    .prepare(
      `SELECT id, twitch_video_id, local_path, file_size_bytes
       FROM videos
       WHERE local_file_status = 'present'
         AND retention_expires_at IS NOT NULL
         AND retention_expires_at <= ?`
    )
    .all(now) as Array<{ id: number; twitch_video_id: string; local_path: string | null; file_size_bytes: number }>;

  let deletedCount = 0;
  let freedBytes = 0;

  for (const row of expired) {
    if (row.local_path) {
      try {
        const fullPath = resolveSafeStoragePath(STORAGE_DIR, row.local_path);
        if (fs.existsSync(fullPath)) {
          fs.unlinkSync(fullPath);
        }
      } catch {
        // Ignore missing or external path errors cleanly
      }
    }
    db.prepare(
      `UPDATE videos
       SET local_path = NULL, local_file_status = 'deleted', local_file_deleted_at = ?, updated_at = ?
       WHERE id = ?`
    ).run(now, now, row.id);
    deletedCount += 1;
    freedBytes += Number(row.file_size_bytes || 0);
    addLog('info', 'worker-cleanup', `Автоудаление (TTL 20 дней): локальный файл ${row.twitch_video_id} удалён с диска.`);
  }

  return { deletedCount, freedBytes };
}

export function deleteLocalVideoFile(videoId: number): Video | null {
  const row = db.prepare('SELECT * FROM videos WHERE id = ?').get(videoId) as Record<string, unknown> | undefined;
  if (!row) return null;

  const localPath = typeof row.local_path === 'string' ? row.local_path : null;
  if (localPath) {
    const fullPath = resolveSafeStoragePath(STORAGE_DIR, localPath);
    if (fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
    }
  }

  const ts = nowIso();
  db.prepare(
    `UPDATE videos
     SET local_path = NULL, local_file_status = 'deleted', local_file_deleted_at = ?, updated_at = ?
     WHERE id = ?`
  ).run(ts, ts, videoId);

  addLog('info', 'admin-panel', `Локальный файл видео ${String(row.twitch_video_id)} удалён вручную администратором.`);
  return getVideoById(videoId);
}

function mapChannelRow(row: Record<string, unknown>): Channel {
  return {
    id: Number(row.id),
    twitch_url: String(row.twitch_url),
    name: String(row.name),
    is_active: Boolean(row.is_active),
    poll_interval_minutes: Number(row.poll_interval_minutes),
    auto_upload: Boolean(row.auto_upload),
    ai_clipping_enabled: row.ai_clipping_enabled === null || row.ai_clipping_enabled === undefined ? null : Boolean(row.ai_clipping_enabled),
    last_polled_at: row.last_polled_at ? String(row.last_polled_at) : null,
    created_at: String(row.created_at),
  };
}

function mapVideoRow(row: Record<string, unknown>): Video {
  let tags: string[] = [];
  let clips: AiHighlightClip[] = [];
  try {
    tags = JSON.parse(String(row.youtube_tags_json || '[]'));
  } catch {
    tags = [];
  }
  try {
    clips = JSON.parse(String(row.ai_clips_json || '[]'));
  } catch {
    clips = [];
  }

  return {
    id: Number(row.id),
    channel_id: row.channel_id !== null && row.channel_id !== undefined ? Number(row.channel_id) : null,
    channel_name: row.channel_name ? String(row.channel_name) : null,
    source_url: String(row.source_url),
    twitch_video_id: String(row.twitch_video_id),
    title: String(row.title),
    duration_seconds: Number(row.duration_seconds || 0),
    status: String(row.status) as VideoStatus,
    local_path: row.local_path ? String(row.local_path) : null,
    file_size_bytes: Number(row.file_size_bytes || 0),
    video_resolution: row.video_resolution ? String(row.video_resolution) : null,
    local_file_status: String(row.local_file_status || 'none') as LocalFileStatus,
    downloaded_at: row.downloaded_at ? String(row.downloaded_at) : null,
    retention_expires_at: row.retention_expires_at ? String(row.retention_expires_at) : null,
    local_file_deleted_at: row.local_file_deleted_at ? String(row.local_file_deleted_at) : null,
    youtube_video_id: row.youtube_video_id ? String(row.youtube_video_id) : null,
    youtube_privacy: (row.youtube_privacy ? String(row.youtube_privacy) : 'unlisted') as YouTubePrivacy,
    youtube_title: row.youtube_title ? String(row.youtube_title) : null,
    youtube_description: row.youtube_description ? String(row.youtube_description) : null,
    youtube_tags: Array.isArray(tags) ? tags : [],
    ai_clips: Array.isArray(clips) ? clips : [],
    error_message: row.error_message ? String(row.error_message) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function listChannels(): Channel[] {
  const rows = db.prepare('SELECT * FROM channels ORDER BY created_at DESC').all() as Array<Record<string, unknown>>;
  return rows.map(mapChannelRow);
}

export function getChannelById(id: number): Channel | null {
  const row = db.prepare('SELECT * FROM channels WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? mapChannelRow(row) : null;
}

export function listVideos(): Video[] {
  const rows = db
    .prepare(
      `SELECT v.*, c.name AS channel_name
       FROM videos v
       LEFT JOIN channels c ON c.id = v.channel_id
       ORDER BY v.updated_at DESC`
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map(mapVideoRow);
}

export function getVideoById(id: number): Video | null {
  const row = db
    .prepare(
      `SELECT v.*, c.name AS channel_name
       FROM videos v
       LEFT JOIN channels c ON c.id = v.channel_id
       WHERE v.id = ?`
    )
    .get(id) as Record<string, unknown> | undefined;
  return row ? mapVideoRow(row) : null;
}

export function listUploadJobs(): UploadJob[] {
  const rows = db
    .prepare(
      `SELECT j.*, v.title AS video_title
       FROM upload_jobs j
       JOIN videos v ON v.id = j.video_id
       ORDER BY j.created_at DESC`
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: Number(row.id),
    video_id: Number(row.video_id),
    video_title: row.video_title ? String(row.video_title) : undefined,
    youtube_channel_id: String(row.youtube_channel_id),
    status: String(row.status) as UploadJob['status'],
    quota_consumed: Number(row.quota_consumed || 0),
    retry_count: Number(row.retry_count || 0),
    error_message: row.error_message ? String(row.error_message) : null,
    scheduled_at: String(row.scheduled_at),
    completed_at: row.completed_at ? String(row.completed_at) : null,
    created_at: String(row.created_at),
  }));
}

export function getDashboardSummary(): DashboardSummary {
  const settings = getSettings();
  const channels = listChannels();
  const videos = listVideos();

  const statuses: Record<VideoStatus, number> = {
    discovered: 0,
    downloading: 0,
    downloaded: 0,
    ai_processing: 0,
    ready_to_upload: 0,
    uploading: 0,
    published: 0,
    error: 0,
  };

  let localFilesCount = 0;
  let localStorageBytes = 0;
  let expiringSoonCount = 0;
  const threeDaysAhead = Date.now() + 3 * 86_400_000;

  for (const v of videos) {
    statuses[v.status] = (statuses[v.status] || 0) + 1;
    if (v.local_file_status === 'present') {
      localFilesCount += 1;
      localStorageBytes += v.file_size_bytes;
      if (v.retention_expires_at && new Date(v.retention_expires_at).getTime() <= threeDaysAhead) {
        expiringSoonCount += 1;
      }
    }
  }

  const startOfDay = new Date();
  startOfDay.setUTCHours(0, 0, 0, 0);
  const quotaRow = db
    .prepare(
      `SELECT COALESCE(SUM(quota_consumed), 0) AS quota_sum, COUNT(*) AS uploads_cnt
       FROM upload_jobs
       WHERE created_at >= ? AND status = 'completed'`
    )
    .get(startOfDay.toISOString()) as { quota_sum: number; uploads_cnt: number };

  const recentLogs = db
    .prepare('SELECT * FROM activity_logs ORDER BY id DESC LIMIT 12')
    .all() as Array<Record<string, unknown>>;

  return {
    total_channels: channels.length,
    active_channels: channels.filter((c) => c.is_active).length,
    videos_by_status: statuses,
    total_videos: videos.length,
    local_files_count: localFilesCount,
    local_storage_bytes: localStorageBytes,
    expiring_soon_count: expiringSoonCount,
    quota_used_today: Number(quotaRow?.quota_sum || 0),
    quota_limit_daily: settings.youtube_daily_quota_limit,
    uploads_today: Number(quotaRow?.uploads_cnt || 0),
    max_uploads_per_day: settings.max_uploads_per_day,
    recent_logs: recentLogs.map((l) => ({
      id: Number(l.id),
      level: String(l.level) as ActivityLog['level'],
      source: String(l.source),
      message: String(l.message),
      created_at: String(l.created_at),
    })),
  };
}
