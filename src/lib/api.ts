import type {
  AppSettings,
  AuthStatus,
  Channel,
  DashboardSummary,
  DiskSpaceInfo,
  DockerBundleFile,
  DownloadQuality,
  InsufficientDiskSpaceDetails,
  MediaCapabilities,
  S3TestResult,
  FtpTestResult,
  UploadJob,
  Video,
  VideoEstimateResponse,
  VideoFileInfo,
  YouTubeOAuthInfo,
} from '../types.ts';

export class InsufficientDiskSpaceError extends Error {
  details: InsufficientDiskSpaceDetails;

  constructor(details: InsufficientDiskSpaceDetails) {
    super(details.error);
    this.name = 'InsufficientDiskSpaceError';
    this.details = details;
  }
}

let memoryToken: string | null = null;

export function setAuthToken(token: string | null): void {
  memoryToken = token;
}

export function getAuthToken(): string | null {
  return memoryToken;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (memoryToken) {
    headers.set('Authorization', `Bearer ${memoryToken}`);
  }

  let res: Response;
  try {
    res = await fetch(`/twitch/api${path}`, {
      ...init,
      headers,
    });
  } catch (networkErr) {
    const raw = networkErr instanceof Error ? networkErr.message : 'Failed to fetch';
    throw new Error(
      `Не удалось получить ответ от сервера (${raw}). Возможные причины: бэкенд не перезапущен/упал на VPS или Nginx закрыл соединение по таймауту (60 сек).`
    );
  }

  const text = await res.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    if (!res.ok) {
      throw new Error(`Ошибка сервера (${res.status}): ${text.slice(0, 150) || res.statusText}`);
    }
    throw new Error(`Сервер вернул недействительный JSON (${text.slice(0, 80)}...). Проверьте доступность API.`);
  }

  if (!res.ok) {
    let errorMessage = `Ошибка сервера (${res.status})`;
    if (data?.code === 'INSUFFICIENT_DISK_SPACE') {
      throw new InsufficientDiskSpaceError(data as InsufficientDiskSpaceDetails);
    }
    if (data?.error) {
      errorMessage = data.error;
    }
    throw new Error(errorMessage);
  }

  return data as T;
}

export const api = {
  getAuthStatus: () => request<AuthStatus>('/auth/status'),
  login: (username: string, password: string) =>
    request<{ token: string; username: string }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  setupAdmin: (username: string, password: string) =>
    request<{ token: string; username: string }>('/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),

  getDashboard: () => request<DashboardSummary>('/dashboard'),

  listChannels: () => request<Channel[]>('/channels'),
  createChannel: (data: {
    twitch_url: string;
    name?: string;
    poll_interval_minutes: number;
    auto_upload: boolean;
    ai_clipping_enabled: boolean | null;
  }) =>
    request<Channel>('/channels', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateChannel: (id: number, data: Partial<Channel>) =>
    request<Channel>(`/channels/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  deleteChannel: (id: number) =>
    request<{ deleted: boolean; id: number }>(`/channels/${id}`, {
      method: 'DELETE',
    }),
  pollChannel: (id: number) =>
    request<{ channel: Channel; discoveredCount: number; mode: string; message?: string }>(
      `/channels/${id}/poll`,
      { method: 'POST' }
    ),

  listVideos: () => request<Video[]>('/videos'),
  estimateVideo: (source_url: string) =>
    request<VideoEstimateResponse>('/videos/estimate', {
      method: 'POST',
      body: JSON.stringify({ source_url }),
    }),
  createVideo: (data: {
    source_url: string;
    title?: string;
    youtube_privacy?: string;
    download_quality?: DownloadQuality;
    duration_seconds?: number;
    estimated_size_bytes?: number;
    auto_upload?: boolean;
    auto_delete?: boolean;
  }) =>
    request<Video>('/videos', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  startAutoQueue: () =>
    request<{ started: boolean; video: Video | null; message: string }>('/videos/start-queue', {
      method: 'POST',
    }),
  updateVideo: (id: number, data: Partial<Video>) =>
    request<Video>(`/videos/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  advanceVideo: (id: number) =>
    request<Video>(`/videos/${id}/advance`, {
      method: 'POST',
    }),
  cancelDownload: (id: number) =>
    request<Video>(`/videos/${id}/cancel-download`, {
      method: 'POST',
    }),
  retryVideo: (id: number) =>
    request<Video>(`/videos/${id}/retry`, {
      method: 'POST',
    }),
  deleteLocalFile: (id: number) =>
    request<Video>(`/videos/${id}/local-file`, {
      method: 'DELETE',
    }),
  deleteVideo: (id: number) =>
    request<{ deleted: boolean; id: number }>(`/videos/${id}`, {
      method: 'DELETE',
    }),
  analyzeVideoAi: (id: number) =>
    request<Video>(`/videos/${id}/ai-analyze`, {
      method: 'POST',
    }),
  getVideoFileInfo: (id: number) => request<VideoFileInfo>(`/videos/${id}/file-info`),

  listUploads: () => request<UploadJob[]>('/uploads'),

  getYouTubeOAuthInfo: () => request<YouTubeOAuthInfo>('/youtube/oauth/status'),
  getYouTubeOAuthUrl: (redirectUri: string) =>
    request<{ url: string; redirectUri: string }>(
      `/youtube/oauth/url?redirect_uri=${encodeURIComponent(redirectUri)}`
    ),
  disconnectYouTubeOAuth: () =>
    request<YouTubeOAuthInfo>('/youtube/oauth/disconnect', { method: 'POST' }),

  getSystemCapabilities: () => request<MediaCapabilities>('/system/capabilities'),
  getDiskInfo: () => request<DiskSpaceInfo>('/system/disk'),
  testS3Connection: (data: {
    s3_bucket: string;
    s3_endpoint: string;
    s3_region: string;
    s3_force_path_style: boolean;
  }) =>
    request<S3TestResult>('/system/s3-test', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  testFtpConnection: (data: {
    ftp_host: string;
    ftp_port: number;
    ftp_user: string;
    ftp_password: string;
    ftp_secure: boolean;
    ftp_remote_dir: string;
  }) =>
    request<FtpTestResult>('/system/ftp-test', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  getSettings: () => request<AppSettings>('/settings'),
  updateSettings: (data: Partial<AppSettings>) =>
    request<AppSettings>('/settings', {
      method: 'PUT',
      body: JSON.stringify(data),
    }),

  runCleanup: () =>
    request<{ deletedCount: number; freedBytes: number }>('/maintenance/cleanup-expired', {
      method: 'POST',
    }),
  clearTemporaryTables: () =>
    request<{ deletedVideos: number; deletedJobs: number; deletedLogs: number; deletedFiles: number }>(
      '/maintenance/clear-temporary',
      { method: 'POST' }
    ),

  getDockerFiles: () => request<DockerBundleFile[]>('/docker-bundle/files'),

  downloadDockerZip: async () => {
    const headers = new Headers();
    if (memoryToken) {
      headers.set('Authorization', `Bearer ${memoryToken}`);
    }
    const res = await fetch('/twitch/api/docker-bundle/download', { headers });
    if (!res.ok) {
      throw new Error('Не удалось скачать Docker Compose архив.');
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'twitch-youtube-docker-bundle.zip';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },
};
