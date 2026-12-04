import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ActivityLog,
  AiHighlightClip,
  AppSettings,
  Channel,
  DashboardSummary,
  DownloadQuality,
  LocalFileStatus,
  UploadJob,
  Video,
  VideoStatus,
  YouTubePrivacy,
} from '../src/types.ts';
import { deleteS3Object, getS3CredentialsStatus } from './s3.ts';
import { deleteFtpObject, getFtpCredentialsStatus } from './ftp.ts';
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
    storage_driver TEXT NOT NULL DEFAULT 'local',
    file_size_bytes INTEGER NOT NULL DEFAULT 0,
    estimated_size_bytes INTEGER NOT NULL DEFAULT 0,
    video_resolution TEXT,
    download_quality TEXT,
    auto_upload INTEGER,
    auto_delete INTEGER,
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
if (!videoColumns.some((c) => c.name === 'download_quality')) {
  db.exec('ALTER TABLE videos ADD COLUMN download_quality TEXT;');
}
if (!videoColumns.some((c) => c.name === 'storage_driver')) {
  db.exec("ALTER TABLE videos ADD COLUMN storage_driver TEXT NOT NULL DEFAULT 'local';");
}
if (!videoColumns.some((c) => c.name === 'estimated_size_bytes')) {
  db.exec('ALTER TABLE videos ADD COLUMN estimated_size_bytes INTEGER NOT NULL DEFAULT 0;');
}
if (!videoColumns.some((c) => c.name === 'auto_upload')) {
  db.exec('ALTER TABLE videos ADD COLUMN auto_upload INTEGER;');
}
if (!videoColumns.some((c) => c.name === 'auto_delete')) {
  db.exec('ALTER TABLE videos ADD COLUMN auto_delete INTEGER;');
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
  s3_region: 'ru-central1',
  s3_force_path_style: true,
  ftp_host: '',
  ftp_port: 21,
  ftp_user: '',
  ftp_password: '',
  ftp_secure: false,
  ftp_remote_dir: '/twitch_videos',
  ftp_direct_stream: true,
  auto_upload_enabled: false,
  auto_delete_after_upload: false,
  youtube_channel_name: 'Игровой Компас — VOD Архив',
  youtube_oauth_connected: false,
  youtube_daily_quota_limit: 10000,
  split_long_videos_enabled: false,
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
  const s3Env = getS3CredentialsStatus();
  if (!merged.s3_bucket && s3Env.envBucket) merged.s3_bucket = s3Env.envBucket;
  if (!merged.s3_endpoint && s3Env.envEndpoint) merged.s3_endpoint = s3Env.envEndpoint;
  if (!merged.s3_region && s3Env.envRegion) merged.s3_region = s3Env.envRegion;

  const ftpEnv = getFtpCredentialsStatus();
  if (!merged.ftp_host && ftpEnv.envHost) merged.ftp_host = ftpEnv.envHost;
  if (!merged.ftp_port && ftpEnv.envPort) merged.ftp_port = ftpEnv.envPort;
  if (!merged.ftp_user && ftpEnv.envUser) merged.ftp_user = ftpEnv.envUser;
  if (!merged.ftp_remote_dir && ftpEnv.envRemoteDir) merged.ftp_remote_dir = ftpEnv.envRemoteDir;
  merged.ftp_credentials_configured = ftpEnv.configured || Boolean(merged.ftp_host && merged.ftp_user);
  merged.ftp_password_masked = (process.env.FTP_PASSWORD || merged.ftp_password) ? '****' : null;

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
    s3_region: typeof partial.s3_region === 'string' && partial.s3_region.trim() ? partial.s3_region.trim() : current.s3_region || 'ru-central1',
    s3_force_path_style:
      partial.s3_force_path_style !== undefined ? Boolean(partial.s3_force_path_style) : current.s3_force_path_style,
    ftp_port: Math.max(1, Math.min(65535, Number(partial.ftp_port ?? current.ftp_port) || 21)),
    ftp_secure: partial.ftp_secure !== undefined ? Boolean(partial.ftp_secure) : current.ftp_secure,
    ftp_direct_stream:
      partial.ftp_direct_stream !== undefined ? Boolean(partial.ftp_direct_stream) : current.ftp_direct_stream,
    retention_days: Math.max(1, Math.min(365, Number(partial.retention_days ?? current.retention_days) || 20)),
    poll_interval_default: Math.max(5, Math.min(1440, Number(partial.poll_interval_default ?? current.poll_interval_default) || 15)),
    max_uploads_per_day: Math.max(1, Math.min(50, Number(partial.max_uploads_per_day ?? current.max_uploads_per_day) || 6)),
    youtube_daily_quota_limit: Math.max(1600, Number(partial.youtube_daily_quota_limit ?? current.youtube_daily_quota_limit) || 10000),
    split_long_videos_enabled:
      partial.split_long_videos_enabled !== undefined ? Boolean(partial.split_long_videos_enabled) : current.split_long_videos_enabled,
  };

  const stmt = db.prepare(
    'INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at'
  );
  const ts = nowIso();
  for (const [k, v] of Object.entries(next)) {
    if (
      k === 's3_credentials_configured' ||
      k === 's3_access_key_masked' ||
      k === 'ftp_credentials_configured' ||
      k === 'ftp_password_masked'
    ) {
      continue;
    }
    stmt.run(k, JSON.stringify(v), ts);
  }
  return next;
}

function seedInitialData(): void {
  const existingSettings = db.prepare('SELECT COUNT(*) AS cnt FROM settings').get() as { cnt: number };
  if (existingSettings.cnt === 0) {
    const s3Env = getS3CredentialsStatus();
    updateSettings({
      ...DEFAULT_SETTINGS,
      storage_backend:
        process.env.STORAGE_BACKEND === 's3'
          ? 's3'
          : process.env.STORAGE_BACKEND === 'ftp'
          ? 'ftp'
          : 'local',
      s3_bucket: s3Env.envBucket,
      s3_endpoint: s3Env.envEndpoint,
      s3_region: s3Env.envRegion,
      s3_force_path_style: s3Env.envForcePathStyle,
    });
  }
}

function purgeDemoSeedData(): void {
  const alreadyPurged = db
    .prepare("SELECT value_json FROM settings WHERE key = 'demo_data_purged_v1'")
    .get() as { value_json: string } | undefined;
  if (alreadyPurged) return;

  const demoVideoIds = ['v2319485102', 'v2318011290', 'v2321990441', 'v2322554810', 'v2320102933'];
  const demoChannelUrls = [
    'https://www.twitch.tv/igrovoikompas_live',
    'https://www.twitch.tv/stray_stream',
    'https://www.twitch.tv/retro_speedruns',
  ];

  // Unlink any tiny stub/placeholder files created by earlier versions
  try {
    for (const fileName of fs.readdirSync(STORAGE_DIR)) {
      const full = path.join(STORAGE_DIR, fileName);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && st.size < 1024 && (fileName.endsWith('.mp4') || fileName.endsWith('.part'))) {
          const head = fs.readFileSync(full, 'utf8').slice(0, 32);
          if (head.startsWith('TWITCH_VOD_') || demoVideoIds.some((id) => fileName.startsWith(id))) {
            fs.unlinkSync(full);
          }
        }
      } catch {
        // ignore individual file errors
      }
    }
  } catch {
    // ignore STORAGE_DIR read errors
  }

  for (const vid of demoVideoIds) {
    db.prepare('DELETE FROM videos WHERE twitch_video_id = ?').run(vid);
    db.prepare('DELETE FROM download_archive WHERE twitch_video_id = ?').run(vid);
  }

  // Also remove old stub records with fake yt_... IDs if they have no real file
  const stubVideos = db
    .prepare("SELECT id, twitch_video_id, local_path FROM videos WHERE youtube_video_id LIKE 'yt_%'")
    .all() as Array<{ id: number; twitch_video_id: string; local_path: string | null }>;
  for (const row of stubVideos) {
    if (row.local_path) {
      try {
        const p = resolveSafeStoragePath(STORAGE_DIR, row.local_path);
        if (fs.existsSync(p) && fs.statSync(p).size < 1024) {
          fs.unlinkSync(p);
        }
      } catch {
        // ignore
      }
    }
    db.prepare('DELETE FROM videos WHERE id = ?').run(row.id);
    db.prepare('DELETE FROM download_archive WHERE twitch_video_id = ?').run(row.twitch_video_id);
  }

  for (const url of demoChannelUrls) {
    db.prepare(
      `DELETE FROM channels
       WHERE twitch_url = ?
         AND NOT EXISTS (SELECT 1 FROM videos v WHERE v.channel_id = channels.id)`
    ).run(url);
  }

  // Remove orphaned upload_jobs and initial fake seed logs
  db.prepare('DELETE FROM upload_jobs WHERE video_id NOT IN (SELECT id FROM videos)').run();
  db.prepare(
    `DELETE FROM activity_logs
     WHERE message LIKE '%igrovoikompas_live%'
        OR message LIKE '%v2318011290%'
        OR message LIKE '%v2320102933%'`
  ).run();

  db.prepare(
    `INSERT INTO settings (key, value_json, updated_at)
     VALUES ('demo_data_purged_v1', 'true', ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  ).run(nowIso());
}

export async function clearTemporaryTables(): Promise<{
  deletedVideos: number;
  deletedJobs: number;
  deletedLogs: number;
  deletedFiles: number;
}> {
  const settings = getSettings();
  const videosToRemove = db
    .prepare("SELECT id, local_path, storage_driver FROM videos WHERE status NOT IN ('downloading', 'uploading')")
    .all() as Array<{ id: number; local_path: string | null; storage_driver: string | null }>;

  let deletedFiles = 0;
  for (const row of videosToRemove) {
    if (row.local_path) {
      if (row.storage_driver === 's3') {
        try {
          await deleteS3Object(
            {
              bucket: settings.s3_bucket,
              endpoint: settings.s3_endpoint,
              region: settings.s3_region,
              forcePathStyle: settings.s3_force_path_style,
            },
            row.local_path
          );
          deletedFiles += 1;
        } catch {
          // ignore S3 errors during bulk clear
        }
      } else if (row.storage_driver === 'ftp') {
        try {
          await deleteFtpObject(
            {
              host: settings.ftp_host,
              port: settings.ftp_port,
              user: settings.ftp_user,
              password: settings.ftp_password,
              secure: settings.ftp_secure,
              remote_dir: settings.ftp_remote_dir,
            },
            row.local_path
          );
          deletedFiles += 1;
        } catch {
          // ignore FTP errors during bulk clear
        }
      } else {
        try {
          const fullPath = resolveSafeStoragePath(STORAGE_DIR, row.local_path);
          if (fs.existsSync(fullPath)) {
            fs.unlinkSync(fullPath);
            deletedFiles += 1;
          }
        } catch {
          // ignore
        }
      }
    }
  }

  const vidRes = db.prepare("DELETE FROM videos WHERE status NOT IN ('downloading', 'uploading')").run();
  const jobRes = db.prepare('DELETE FROM upload_jobs WHERE video_id NOT IN (SELECT id FROM videos)').run();
  const logRes = db.prepare('DELETE FROM activity_logs').run();
  db.prepare('DELETE FROM download_archive').run();

  try {
    const archiveTxt = resolveSafeStoragePath(STORAGE_DIR, 'download-archive.txt');
    if (fs.existsSync(archiveTxt)) {
      fs.unlinkSync(archiveTxt);
    }
  } catch {
    // ignore
  }

  return {
    deletedVideos: Number(vidRes.changes || 0),
    deletedJobs: Number(jobRes.changes || 0),
    deletedLogs: Number(logRes.changes || 0),
    deletedFiles,
  };
}

seedInitialData();
purgeDemoSeedData();

export async function runRetentionCleanup(): Promise<{ deletedCount: number; freedBytes: number }> {
  const now = nowIso();
  const settings = getSettings();
  const expired = db
    .prepare(
      `SELECT id, twitch_video_id, local_path, storage_driver, file_size_bytes
       FROM videos
       WHERE local_file_status = 'present'
         AND retention_expires_at IS NOT NULL
         AND retention_expires_at <= ?`
    )
    .all(now) as Array<{
      id: number;
      twitch_video_id: string;
      local_path: string | null;
      storage_driver: string | null;
      file_size_bytes: number;
    }>;

  let deletedCount = 0;
  let freedBytes = 0;

  for (const row of expired) {
    if (row.local_path) {
      if (row.storage_driver === 's3') {
        try {
          await deleteS3Object(
            {
              bucket: settings.s3_bucket,
              endpoint: settings.s3_endpoint,
              region: settings.s3_region,
              forcePathStyle: settings.s3_force_path_style,
            },
            row.local_path
          );
        } catch {
          // Ignore missing S3 object cleanly
        }
      } else if (row.storage_driver === 'ftp') {
        try {
          await deleteFtpObject(
            {
              host: settings.ftp_host,
              port: settings.ftp_port,
              user: settings.ftp_user,
              password: settings.ftp_password,
              secure: settings.ftp_secure,
              remote_dir: settings.ftp_remote_dir,
            },
            row.local_path
          );
        } catch {
          // Ignore missing FTP object cleanly
        }
      } else {
        try {
          const fullPath = resolveSafeStoragePath(STORAGE_DIR, row.local_path);
          if (fs.existsSync(fullPath)) {
            fs.unlinkSync(fullPath);
          }
        } catch {
          // Ignore missing or external path errors cleanly
        }
      }
    }
    db.prepare(
      `UPDATE videos
       SET local_path = NULL, local_file_status = 'deleted', local_file_deleted_at = ?, updated_at = ?
       WHERE id = ?`
    ).run(now, now, row.id);
    deletedCount += 1;
    freedBytes += Number(row.file_size_bytes || 0);
    addLog(
      'info',
      'worker-cleanup',
      `Автоудаление (TTL ${settings.retention_days} дн.): файл ${row.twitch_video_id} удалён (${row.storage_driver === 's3' ? 'S3' : row.storage_driver === 'ftp' ? 'FTP' : 'диск'}).`
    );
  }

  return { deletedCount, freedBytes };
}

export async function deleteLocalVideoFile(videoId: number): Promise<Video | null> {
  const row = db.prepare('SELECT * FROM videos WHERE id = ?').get(videoId) as Record<string, unknown> | undefined;
  if (!row) return null;

  const localPath = typeof row.local_path === 'string' ? row.local_path : null;
  const storageDriver = row.storage_driver === 's3' ? 's3' : row.storage_driver === 'ftp' ? 'ftp' : 'local';
  const settings = getSettings();

  if (localPath) {
    if (storageDriver === 's3') {
      await deleteS3Object(
        {
          bucket: settings.s3_bucket,
          endpoint: settings.s3_endpoint,
          region: settings.s3_region,
          forcePathStyle: settings.s3_force_path_style,
        },
        localPath
      );
    } else if (storageDriver === 'ftp') {
      await deleteFtpObject(
        {
          host: settings.ftp_host,
          port: settings.ftp_port,
          user: settings.ftp_user,
          password: settings.ftp_password,
          secure: settings.ftp_secure,
          remote_dir: settings.ftp_remote_dir,
        },
        localPath
      );
    } else {
      const fullPath = resolveSafeStoragePath(STORAGE_DIR, localPath);
      if (fs.existsSync(fullPath)) {
        fs.unlinkSync(fullPath);
      }
    }
  }

  const ts = nowIso();
  db.prepare(
    `UPDATE videos
     SET local_path = NULL, local_file_status = 'deleted', local_file_deleted_at = ?, updated_at = ?
     WHERE id = ?`
  ).run(ts, ts, videoId);

  addLog(
    'info',
    'admin-panel',
    `Файл видео ${String(row.twitch_video_id)} удалён вручную администратором (${storageDriver === 's3' ? 'из S3' : storageDriver === 'ftp' ? 'с FTP' : 'с диска'}).`
  );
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
    storage_driver: row.storage_driver === 's3' ? 's3' : row.storage_driver === 'ftp' ? 'ftp' : 'local',
    file_size_bytes: Number(row.file_size_bytes || 0),
    estimated_size_bytes: Number(row.estimated_size_bytes || 0),
    video_resolution: row.video_resolution ? String(row.video_resolution) : null,
    download_quality: row.download_quality ? (String(row.download_quality) as DownloadQuality) : null,
    auto_upload:
      row.auto_upload === null || row.auto_upload === undefined ? null : Boolean(row.auto_upload),
    auto_delete:
      row.auto_delete === null || row.auto_delete === undefined ? null : Boolean(row.auto_delete),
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
