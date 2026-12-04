export type VideoStatus =
  | 'discovered'
  | 'downloading'
  | 'downloaded'
  | 'ai_processing'
  | 'ready_to_upload'
  | 'uploading'
  | 'published'
  | 'error';

export type LocalFileStatus = 'none' | 'present' | 'deleted';

export type YouTubePrivacy = 'unlisted' | 'private' | 'public';

export type UploadJobStatus = 'queued' | 'uploading' | 'completed' | 'failed' | 'quota_paused';

export type DownloadQuality = 'best' | '1080p' | '720p' | '480p' | '360p';

export interface AiHighlightClip {
  title: string;
  startTime: string;
  endTime: string;
  reason: string;
  ffmpegCommand: string;
}

export interface Channel {
  id: number;
  twitch_url: string;
  name: string;
  is_active: boolean;
  poll_interval_minutes: number;
  auto_upload: boolean;
  ai_clipping_enabled: boolean | null; // null = inherit global setting
  last_polled_at: string | null;
  created_at: string;
}

export interface Video {
  id: number;
  channel_id: number | null;
  channel_name?: string | null;
  source_url: string;
  twitch_video_id: string;
  title: string;
  duration_seconds: number;
  status: VideoStatus;
  local_path: string | null;
  storage_driver?: 'local' | 's3' | 'ftp';
  file_size_bytes: number;
  estimated_size_bytes?: number;
  video_resolution: string | null;
  download_quality: DownloadQuality | null;
  auto_upload: boolean | null;
  auto_delete: boolean | null;
  local_file_status: LocalFileStatus;
  downloaded_at: string | null;
  retention_expires_at: string | null;
  local_file_deleted_at: string | null;
  youtube_video_id: string | null;
  youtube_privacy: YouTubePrivacy;
  youtube_title: string | null;
  youtube_description: string | null;
  youtube_tags: string[];
  ai_clips: AiHighlightClip[];
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface UploadJob {
  id: number;
  video_id: number;
  video_title?: string;
  youtube_channel_id: string;
  status: UploadJobStatus;
  quota_consumed: number;
  retry_count: number;
  error_message: string | null;
  scheduled_at: string;
  completed_at: string | null;
  created_at: string;
}

export interface AppSettings {
  ai_clipping_enabled: boolean;
  download_quality: DownloadQuality;
  poll_interval_default: number;
  max_uploads_per_day: number;
  youtube_default_privacy: YouTubePrivacy;
  retention_days: number;
  storage_backend: 'local' | 's3' | 'ftp';
  s3_bucket: string;
  s3_endpoint: string;
  s3_region: string;
  s3_force_path_style: boolean;
  s3_credentials_configured?: boolean;
  s3_access_key_masked?: string | null;
  ftp_host: string;
  ftp_port: number;
  ftp_user: string;
  ftp_password: string;
  ftp_secure: boolean;
  ftp_remote_dir: string;
  ftp_direct_stream: boolean;
  ftp_credentials_configured?: boolean;
  ftp_password_masked?: string | null;
  auto_upload_enabled: boolean;
  auto_delete_after_upload: boolean;
  youtube_channel_name: string;
  youtube_oauth_connected: boolean;
  youtube_daily_quota_limit: number;
  split_long_videos_enabled: boolean;
}

export interface InsufficientDiskSpaceDetails {
  code: 'INSUFFICIENT_DISK_SPACE';
  error: string;
  free_bytes: number;
  required_bytes: number;
  recommended_min_bytes: number;
  video_id: number;
  video_title?: string;
  quality: DownloadQuality;
}

export interface S3TestResult {
  ok: boolean;
  bucket: string;
  endpoint: string;
  region: string;
  message: string;
}

export interface FtpTestResult {
  ok: boolean;
  host: string;
  port: number;
  remoteDir: string;
  message: string;
}

export interface ActivityLog {
  id: number;
  level: 'info' | 'warning' | 'error';
  source: string;
  message: string;
  created_at: string;
}

export interface DashboardSummary {
  total_channels: number;
  active_channels: number;
  videos_by_status: Record<VideoStatus, number>;
  total_videos: number;
  local_files_count: number;
  local_storage_bytes: number;
  expiring_soon_count: number;
  quota_used_today: number;
  quota_limit_daily: number;
  uploads_today: number;
  max_uploads_per_day: number;
  recent_logs: ActivityLog[];
}

export interface AuthStatus {
  configured: boolean;
  authenticated: boolean;
  username: string | null;
  source: 'server_file' | 'server_env' | 'preview_setup' | 'unconfigured';
}

export interface DockerBundleFile {
  path: string;
  language: string;
  description: string;
  content: string;
}

export interface YouTubeOAuthInfo {
  client_configured: boolean;
  config_source: 'server_env' | 'server_file' | 'unconfigured';
  project_id: string | null;
  client_id_masked: string | null;
  configured_redirect_uris: string[];
  oauth_connected: boolean;
  has_refresh_token: boolean;
  channel_id: string | null;
  channel_title: string;
  default_privacy: YouTubePrivacy;
}

export interface MediaCapabilities {
  ytDlpInstalled: boolean;
  ytDlpCommand: string | null;
  ffmpegInstalled: boolean;
}

export interface VideoFileInfo {
  exists_on_disk: boolean;
  disk_size_bytes: number;
  db_size_bytes: number;
  is_playable: boolean;
  resolution: string | null;
  fps: number | null;
  video_codec: string | null;
  audio_codec: string | null;
  bitrate_kbps: number | null;
  stream_url: string | null;
  warning: string | null;
}

export interface DiskSpaceInfo {
  free_bytes: number;
  total_bytes: number;
  storage_used_bytes: number;
}

export interface VideoEstimateOption {
  quality: DownloadQuality;
  label: string;
  resolution_label: string | null;
  estimated_bytes: number | null;
  fits_on_disk: boolean | null;
  is_exact: boolean;
}

export interface VideoEstimateResponse {
  normalized_url: string;
  twitch_video_id: string;
  title: string | null;
  duration_seconds: number | null;
  yt_dlp_available: boolean;
  disk: DiskSpaceInfo;
  estimates: VideoEstimateOption[];
  warning: string | null;
}
