import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Film,
  HardDrive,
  Play,
  Plus,
  RotateCcw,
  Scissors,
  Search,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { api, InsufficientDiskSpaceError } from '../lib/api.ts';
import {
  formatBytes,
  formatDateTime,
  formatDuration,
  getDaysUntil,
  PRIVACY_LABEL,
  VIDEO_STATUS_META,
} from '../lib/format.ts';
import type {
  AppSettings,
  Channel,
  DiskSpaceInfo,
  DownloadQuality,
  InsufficientDiskSpaceDetails,
  MediaCapabilities,
  Video,
  VideoEstimateResponse,
  VideoFileInfo,
  VideoStatus,
  YouTubePrivacy,
} from '../types.ts';

interface VideosViewProps {
  videos: Video[];
  channels: Channel[];
  settings: AppSettings;
  capabilities: MediaCapabilities | null;
  statusFilter: VideoStatus | 'all';
  onStatusFilterChange: (next: VideoStatus | 'all') => void;
  loading: boolean;
  onCreateVideo: (data: {
    source_url: string;
    title?: string;
    youtube_privacy?: string;
    download_quality?: DownloadQuality;
    duration_seconds?: number;
    estimated_size_bytes?: number;
    auto_upload?: boolean;
    auto_delete?: boolean;
  }) => Promise<void>;
  onStartAutoQueue: () => Promise<void>;
  onAdvanceVideo: (id: number) => Promise<void>;
  onCancelDownload: (id: number) => Promise<void>;
  onRetryVideo: (id: number) => Promise<void>;
  onDeleteLocalFile: (id: number) => Promise<void>;
  onDeleteVideo: (id: number) => Promise<void>;
  onUpdateVideo: (id: number, data: Partial<Video>) => Promise<void>;
  onAnalyzeAi: (id: number) => Promise<void>;
}

const FILTER_TABS: Array<{ key: VideoStatus | 'all'; label: string }> = [
  { key: 'all', label: 'Все' },
  { key: 'discovered', label: 'Обнаружено' },
  { key: 'downloaded', label: 'Скачано' },
  { key: 'ready_to_upload', label: 'Готово к загрузке' },
  { key: 'published', label: 'Опубликовано' },
  { key: 'error', label: 'Ошибки' },
];

export function VideosView({
  videos,
  channels,
  settings,
  capabilities,
  statusFilter,
  onStatusFilterChange,
  loading,
  onCreateVideo,
  onStartAutoQueue,
  onAdvanceVideo,
  onCancelDownload,
  onRetryVideo,
  onDeleteLocalFile,
  onDeleteVideo,
  onUpdateVideo,
  onAnalyzeAi,
}: VideosViewProps) {
  const [search, setSearch] = useState('');
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [sourceUrl, setSourceUrl] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [newPrivacy, setNewPrivacy] = useState<YouTubePrivacy>(settings.youtube_default_privacy);
  const [newQuality, setNewQuality] = useState<DownloadQuality>(settings.download_quality || 'best');
  const [newAutoUpload, setNewAutoUpload] = useState<boolean>(Boolean(settings.auto_upload_enabled));
  const [newAutoDelete, setNewAutoDelete] = useState<boolean>(Boolean(settings.auto_delete_after_upload));
  const [diskInfo, setDiskInfo] = useState<DiskSpaceInfo | null>(null);
  const [estimate, setEstimate] = useState<VideoEstimateResponse | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [estimateError, setEstimateError] = useState<string | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [busyVideoId, setBusyVideoId] = useState<number | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [confirmDeleteFile, setConfirmDeleteFile] = useState(false);
  const [confirmDeleteQueueId, setConfirmDeleteQueueId] = useState<number | null>(null);
  const [copiedCmdIndex, setCopiedCmdIndex] = useState<number | null>(null);
  const [fileInfo, setFileInfo] = useState<VideoFileInfo | null>(null);
  const [fileInfoLoading, setFileInfoLoading] = useState(false);
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const [queueStarting, setQueueStarting] = useState(false);
  const [diskWarning, setDiskWarning] = useState<InsufficientDiskSpaceDetails | null>(null);
  const [diskWarningQuality, setDiskWarningQuality] = useState<DownloadQuality>('720p');
  const [retryingDiskAction, setRetryingDiskAction] = useState(false);

  const selectedVideo = useMemo(
    () => videos.find((v) => v.id === selectedId) || null,
    [videos, selectedId]
  );

  useEffect(() => {
    if (!selectedVideo || selectedVideo.local_file_status !== 'present') {
      setFileInfo(null);
      setFileInfoLoading(false);
      return;
    }

    let cancelled = false;
    setFileInfoLoading(true);
    api
      .getVideoFileInfo(selectedVideo.id)
      .then((info) => {
        if (!cancelled) setFileInfo(info);
      })
      .catch(() => {
        if (!cancelled) setFileInfo(null);
      })
      .finally(() => {
        if (!cancelled) setFileInfoLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedVideo?.id, selectedVideo?.local_file_status]);

  const filteredVideos = useMemo(() => {
    const q = search.trim().toLowerCase();
    return videos.filter((v) => {
      if (statusFilter !== 'all' && v.status !== statusFilter) return false;
      if (!q) return true;
      return (
        v.title.toLowerCase().includes(q) ||
        v.twitch_video_id.toLowerCase().includes(q) ||
        (v.channel_name || '').toLowerCase().includes(q)
      );
    });
  }, [videos, statusFilter, search]);

  function getEffectiveAutoUpload(video: Video): boolean {
    if (video.auto_upload !== null && video.auto_upload !== undefined) return Boolean(video.auto_upload);
    return Boolean(settings.auto_upload_enabled);
  }

  function getEffectiveAutoDelete(video: Video): boolean {
    if (video.auto_delete !== null && video.auto_delete !== undefined) return Boolean(video.auto_delete);
    return Boolean(settings.auto_delete_after_upload);
  }

  function suggestLowerQuality(q: DownloadQuality): DownloadQuality {
    if (q === 'best' || q === '1080p') return '720p';
    if (q === '720p') return '480p';
    return '360p';
  }

  const hasActiveTransfer = useMemo(
    () => videos.some((v) => v.status === 'downloading' || v.status === 'uploading'),
    [videos]
  );

  const autoQueuePendingCount = useMemo(
    () =>
      videos.filter(
        (v) => v.status === 'discovered' && getEffectiveAutoUpload(v) && getEffectiveAutoDelete(v)
      ).length,
    [videos, settings.auto_upload_enabled, settings.auto_delete_after_upload]
  );

  function isAiAllowedForVideo(video: Video): boolean {
    if (!video.channel_id) return settings.ai_clipping_enabled;
    const ch = channels.find((c) => c.id === video.channel_id);
    if (!ch || ch.ai_clipping_enabled === null) return settings.ai_clipping_enabled;
    return ch.ai_clipping_enabled;
  }

  function openAddModal() {
    setNewPrivacy(settings.youtube_default_privacy);
    setNewQuality(settings.download_quality || 'best');
    setNewAutoUpload(Boolean(settings.auto_upload_enabled));
    setNewAutoDelete(Boolean(settings.auto_delete_after_upload));
    setEstimate(null);
    setEstimateError(null);
    setAddError(null);
    setAddModalOpen(true);
    api
      .getDiskInfo()
      .then((d) => setDiskInfo(d))
      .catch(() => setDiskInfo(null));
  }

  async function runEstimate(urlToCheck: string) {
    const trimmed = urlToCheck.trim();
    if (!trimmed) return;
    setEstimating(true);
    setEstimateError(null);
    try {
      const res = await api.estimateVideo(trimmed);
      setEstimate(res);
      setDiskInfo(res.disk);
      if (!newTitle.trim() && res.title) {
        setNewTitle(res.title);
      }
    } catch (err) {
      setEstimate(null);
      setEstimateError(err instanceof Error ? err.message : 'Не удалось рассчитать размер видео.');
    } finally {
      setEstimating(false);
    }
  }

  useEffect(() => {
    if (!addModalOpen) return;
    const trimmed = sourceUrl.trim();
    if (!/^https?:\/\/(www\.|m\.)?(twitch\.tv\/videos\/\d+|clips\.twitch\.tv\/[a-zA-Z0-9_-]+)/i.test(trimmed)) {
      return;
    }
    const timer = setTimeout(() => {
      void runEstimate(trimmed);
    }, 550);
    return () => clearTimeout(timer);
  }, [sourceUrl, addModalOpen]);

  async function handleAddVideo(e: FormEvent) {
    e.preventDefault();
    setAddError(null);
    setSubmitting(true);
    try {
      const chosenEstimate = estimate?.estimates.find((item) => item.quality === newQuality);
      await onCreateVideo({
        source_url: sourceUrl,
        title: newTitle.trim() || undefined,
        youtube_privacy: newPrivacy,
        download_quality: newQuality,
        duration_seconds: estimate?.duration_seconds || undefined,
        estimated_size_bytes: chosenEstimate?.estimated_bytes || undefined,
        auto_upload: newAutoUpload,
        auto_delete: newAutoDelete,
      });
      setSourceUrl('');
      setNewTitle('');
      setEstimate(null);
      setAddModalOpen(false);
    } catch (err) {
      setAddError(err instanceof Error ? err.message : 'Ошибка добавления ссылки.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCancelDownload(id: number) {
    setBusyVideoId(id);
    try {
      await onCancelDownload(id);
    } finally {
      setBusyVideoId(null);
    }
  }

  async function handleAdvance(id: number) {
    setBusyVideoId(id);
    try {
      await onAdvanceVideo(id);
    } catch (err) {
      if (err instanceof InsufficientDiskSpaceError) {
        setDiskWarning(err.details);
        setDiskWarningQuality(suggestLowerQuality(err.details.quality));
      }
    } finally {
      setBusyVideoId(null);
    }
  }

  async function handleStartAutoQueue() {
    setQueueStarting(true);
    try {
      await onStartAutoQueue();
    } catch (err) {
      if (err instanceof InsufficientDiskSpaceError) {
        setDiskWarning(err.details);
        setDiskWarningQuality(suggestLowerQuality(err.details.quality));
      }
    } finally {
      setQueueStarting(false);
    }
  }

  async function handleRetryWithLowerQuality() {
    if (!diskWarning) return;
    const targetId = diskWarning.video_id;
    setRetryingDiskAction(true);
    try {
      await onUpdateVideo(targetId, { download_quality: diskWarningQuality });
      setDiskWarning(null);
      await onAdvanceVideo(targetId);
    } catch (err) {
      if (err instanceof InsufficientDiskSpaceError) {
        setDiskWarning(err.details);
        setDiskWarningQuality(suggestLowerQuality(err.details.quality));
      }
    } finally {
      setRetryingDiskAction(false);
    }
  }

  async function handleAiAnalyze(id: number) {
    setAiBusy(true);
    try {
      await onAnalyzeAi(id);
    } finally {
      setAiBusy(false);
    }
  }

  async function handleDeleteLocal(id: number) {
    setBusyVideoId(id);
    try {
      await onDeleteLocalFile(id);
      setConfirmDeleteFile(false);
    } finally {
      setBusyVideoId(null);
    }
  }

  async function handleDeleteFromQueue(id: number) {
    setBusyVideoId(id);
    try {
      await onDeleteVideo(id);
      setConfirmDeleteQueueId(null);
      if (selectedId === id) {
        setSelectedId(null);
        setPreviewExpanded(false);
      }
    } finally {
      setBusyVideoId(null);
    }
  }

  function nextActionLabel(status: VideoStatus): string | null {
    if (status === 'discovered') return 'Скачать (yt-dlp)';
    if (status === 'downloaded' || status === 'ai_processing') return 'К загрузке';
    if (status === 'ready_to_upload') return 'Загрузить на YouTube';
    return null;
  }

  return (
    <div className="space-y-4">
      {capabilities && !capabilities.ytDlpInstalled && (
        <div className="p-3.5 bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-900 rounded-lg text-xs text-amber-900 dark:text-amber-200 leading-relaxed">
          На этом сервере не обнаружен бинарник <code className="font-mono font-semibold">yt-dlp</code>
          {!capabilities.ffmpegInstalled && (
            <>
              {' '}и <code className="font-mono font-semibold">ffmpeg</code>
            </>
          )}
          . Реальное скачивание VOD с Twitch требует установленного <code className="font-mono">yt-dlp</code> на сервере (например,{' '}
          <code className="font-mono">pip install yt-dlp</code>) или запуска воркеров через Docker Compose.
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
          {FILTER_TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => onStatusFilterChange(tab.key)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                statusFilter === tab.key
                  ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Поиск по названию или ID..."
              className="pl-8 pr-3 py-1.5 text-xs bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 w-56 focus:outline-none focus:ring-2 focus:ring-violet-600 placeholder:text-slate-400"
            />
          </div>

          {autoQueuePendingCount > 0 && (
            <button
              type="button"
              disabled={queueStarting || hasActiveTransfer}
              onClick={() => void handleStartAutoQueue()}
              title={
                hasActiveTransfer
                  ? 'Очередь автоматически продолжит работу после завершения текущего видео и освобождения места'
                  : 'Поочерёдно скачать, загрузить на YouTube и удалить файлы'
              }
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-violet-900 dark:text-violet-200 bg-violet-50 dark:bg-violet-950/60 border border-violet-300 dark:border-violet-900 hover:bg-violet-100 dark:hover:bg-violet-900 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <Play className="w-3.5 h-3.5" />
              <span>
                {queueStarting ? 'Запуск...' : `Запустить авто-очередь (${autoQueuePendingCount})`}
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={openAddModal}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-violet-700 hover:bg-violet-800 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Разовая ссылка</span>
          </button>
        </div>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        {loading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className="h-11 bg-slate-100 dark:bg-slate-800 rounded animate-pulse" />
            ))}
          </div>
        ) : filteredVideos.length === 0 ? (
          <div className="p-10 text-center">
            <Film className="w-7 h-7 text-slate-300 dark:text-slate-600 mx-auto mb-2" />
            <p className="text-sm text-slate-600 dark:text-slate-400 mb-3">По выбранному фильтру видео не найдено.</p>
            <button
              type="button"
              onClick={openAddModal}
              className="px-4 py-2 text-xs font-medium text-white bg-violet-700 hover:bg-violet-800 rounded-lg cursor-pointer"
            >
              Добавить ссылку на VOD или клип
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-4">Видео и источник</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Длительность</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Статус</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Локальный файл (TTL 20 дн.)</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">YouTube</th>
                  <th className="py-2.5 px-4 text-right whitespace-nowrap">Управление</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-sm">
                {filteredVideos.map((v) => {
                  const statusMeta = VIDEO_STATUS_META[v.status];
                  const daysLeft = getDaysUntil(v.retention_expires_at);
                  const stepLabel = nextActionLabel(v.status);

                  return (
                    <tr
                      key={v.id}
                      onClick={() => {
                        setSelectedId(v.id);
                        setConfirmDeleteFile(false);
                        setPreviewExpanded(false);
                      }}
                      className="hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer"
                    >
                      <td className="py-3 px-4 max-w-md">
                        <div className="font-medium text-slate-900 dark:text-slate-100 truncate">{v.title}</div>
                        <div className="text-xs text-slate-500 mt-0.5 flex flex-wrap items-center gap-1.5 font-mono">
                          <span>{v.twitch_video_id}</span>
                          <span aria-hidden="true">·</span>
                          <span>{v.channel_name || 'Разовая ссылка'}</span>
                          {getEffectiveAutoUpload(v) && (
                            <span className="font-sans text-[10px] font-medium px-1.5 py-0.5 rounded bg-violet-50 text-violet-800 border border-violet-200">
                              Авто-YouTube
                            </span>
                          )}
                          {getEffectiveAutoDelete(v) && (
                            <span className="font-sans text-[10px] font-medium px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200">
                              Авто-удаление
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4 font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                        {formatDuration(v.duration_seconds)}
                      </td>
                      <td className="py-3 px-4 text-xs font-medium whitespace-nowrap">
                        <span className={`inline-flex items-center gap-1.5 ${statusMeta.toneClass}`}>
                          {v.status === 'published' && <CheckCircle2 className="w-3.5 h-3.5" />}
                          {v.status === 'error' && <AlertCircle className="w-3.5 h-3.5" />}
                          {v.status !== 'published' && v.status !== 'error' && <Clock className="w-3.5 h-3.5" />}
                          <span>{statusMeta.label}</span>
                        </span>
                      </td>
                      <td className="py-3 px-4 text-xs whitespace-nowrap">
                        {v.local_file_status === 'present' ? (
                          <div>
                            <div className="text-slate-700 tabular-nums">
                              {v.storage_driver === 's3' && (
                                <span className="font-mono font-semibold text-violet-700 mr-1.5">S3</span>
                              )}
                              {v.storage_driver === 'ftp' && (
                                <span className="font-mono font-semibold text-sky-700 mr-1.5">FTP</span>
                              )}
                              <span className="font-mono">{formatBytes(v.file_size_bytes)}</span>
                              <span aria-hidden="true" className="mx-1.5 text-slate-400">·</span>
                              <span className={daysLeft !== null && daysLeft <= 3 ? 'text-amber-700 font-medium' : 'text-slate-500'}>
                                {daysLeft !== null
                                  ? daysLeft > 0
                                    ? `осталось ${daysLeft} дн.`
                                    : 'истекает'
                                  : v.storage_driver === 's3'
                                  ? 'в S3'
                                  : v.storage_driver === 'ftp'
                                  ? 'на FTP'
                                  : 'на диске'}
                              </span>
                            </div>
                            {v.video_resolution && (
                              <div className="text-[11px] font-mono text-slate-400 mt-0.5">{v.video_resolution}</div>
                            )}
                          </div>
                        ) : v.local_file_status === 'deleted' ? (
                          <span className="text-slate-400">Удалён с диска</span>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-xs whitespace-nowrap">
                        {v.youtube_video_id ? (
                          <a
                            href={`https://youtu.be/${v.youtube_video_id}`}
                            target="_blank"
                            rel="noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            className="inline-flex items-center gap-1 font-mono text-violet-700 hover:underline"
                          >
                            <span>{v.youtube_video_id}</span>
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        ) : (
                          <span className="text-slate-400">{PRIVACY_LABEL[v.youtube_privacy].split(' ')[0]}</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                        <div className="inline-flex items-center gap-1.5">
                          {stepLabel && (
                            <button
                              type="button"
                              disabled={busyVideoId === v.id}
                              onClick={() => handleAdvance(v.id)}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-md cursor-pointer disabled:opacity-50"
                            >
                              <span>{stepLabel}</span>
                              <ArrowRight className="w-3 h-3" />
                            </button>
                          )}
                          {v.status === 'downloading' && (
                            <button
                              type="button"
                              disabled={busyVideoId === v.id}
                              onClick={() => handleCancelDownload(v.id)}
                              title="Остановить скачивание и удалить временные фрагменты"
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-red-700 bg-red-50 border border-red-200 hover:bg-red-100 rounded-md cursor-pointer disabled:opacity-50"
                            >
                              <Square className="w-3 h-3" />
                              <span>Остановить</span>
                            </button>
                          )}
                          {v.status === 'error' && (
                            <button
                              type="button"
                              onClick={() => onRetryVideo(v.id)}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-amber-700 bg-amber-50 border border-amber-200 hover:bg-amber-100 rounded-md cursor-pointer"
                            >
                              <RotateCcw className="w-3 h-3" />
                              <span>Повтор</span>
                            </button>
                          )}
                          {v.local_file_status === 'present' && (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedId(v.id);
                                  setConfirmDeleteFile(false);
                                  setPreviewExpanded(true);
                                }}
                                title="Предпросмотр файла на сервере"
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-violet-700 bg-violet-50 border border-violet-200 hover:bg-violet-100 rounded-md cursor-pointer"
                              >
                                <Play className="w-3 h-3" />
                                <span>Предпросмотр</span>
                              </button>
                              <button
                                type="button"
                                disabled={busyVideoId === v.id}
                                onClick={() => handleDeleteLocal(v.id)}
                                title="Удалить локальный файл с диска (запись останется в очереди)"
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-amber-700 bg-white border border-slate-200 hover:bg-amber-50 rounded-md cursor-pointer disabled:opacity-50"
                              >
                                <Trash2 className="w-3 h-3" />
                                <span>Удалить файл</span>
                              </button>
                            </>
                          )}
                          {confirmDeleteQueueId === v.id ? (
                            <span className="inline-flex items-center gap-1 pl-1">
                              <button
                                type="button"
                                disabled={busyVideoId === v.id}
                                onClick={() => handleDeleteFromQueue(v.id)}
                                className="px-2 py-1.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-md cursor-pointer disabled:opacity-50"
                              >
                                Да, удалить
                              </button>
                              <button
                                type="button"
                                disabled={busyVideoId === v.id}
                                onClick={() => setConfirmDeleteQueueId(null)}
                                className="px-2 py-1.5 text-xs font-medium text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 rounded-md cursor-pointer"
                              >
                                Отмена
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              disabled={busyVideoId === v.id}
                              onClick={() => setConfirmDeleteQueueId(v.id)}
                              title="Удалить видео из очереди"
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-red-700 bg-white border border-slate-200 hover:bg-red-50 rounded-md cursor-pointer disabled:opacity-50"
                            >
                              <Trash2 className="w-3 h-3" />
                              <span>Удалить</span>
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {selectedVideo && (
        <div className="fixed inset-0 z-50 bg-slate-950/40 flex justify-end">
          <div className="w-full max-w-xl bg-white dark:bg-slate-900 h-full overflow-y-auto border-l border-slate-200 dark:border-slate-800 p-6 flex flex-col gap-6 text-slate-900 dark:text-slate-100">
            <div className="flex items-start justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
              <div>
                <div className="text-xs font-mono text-slate-500 dark:text-slate-400 mb-1">
                  {selectedVideo.twitch_video_id} · {selectedVideo.channel_name || 'Разовая ссылка'}
                </div>
                <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-100 leading-snug">{selectedVideo.title}</h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSelectedId(null);
                  setPreviewExpanded(false);
                }}
                className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {selectedVideo.error_message && (
              <div className="p-3.5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800 space-y-2">
                <div className="font-semibold">Ошибка выполнения задачи</div>
                <p className="font-mono">{selectedVideo.error_message}</p>
                <button
                  type="button"
                  onClick={() => onRetryVideo(selectedVideo.id)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-white border border-red-300 text-red-700 rounded-md font-medium cursor-pointer hover:bg-red-50"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Сбросить в очередь</span>
                </button>
              </div>
            )}

            <div className="border border-slate-200 rounded-lg p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                  <HardDrive className="w-4 h-4 text-slate-500" />
                  <span>Локальный файл и автоочистка ({settings.retention_days} дн.)</span>
                </div>
                <span className="text-xs font-mono text-slate-500">
                  {selectedVideo.local_file_status === 'present'
                    ? formatBytes(fileInfo ? fileInfo.disk_size_bytes : selectedVideo.file_size_bytes)
                    : selectedVideo.local_file_status === 'deleted'
                    ? 'Удалён'
                    : 'Не скачан'}
                </span>
              </div>

              {selectedVideo.local_file_status === 'present' ? (
                <div className="space-y-3 text-xs text-slate-600">
                  <div className="font-mono bg-slate-50 border border-slate-200 rounded px-3 py-2 text-slate-800 flex flex-wrap items-center justify-between gap-2">
                    <span>
                      {selectedVideo.storage_driver === 's3'
                        ? `s3://${settings.s3_bucket || 'bucket'}/`
                        : selectedVideo.storage_driver === 'ftp'
                        ? `ftp://${settings.ftp_host || 'ftp'}${settings.ftp_remote_dir || '/twitch_videos'}/`
                        : ''}
                      {selectedVideo.local_path}
                    </span>
                    {fileInfo && (
                      <span className="text-[11px] text-slate-500">
                        {selectedVideo.storage_driver === 's3'
                          ? 'В S3'
                          : selectedVideo.storage_driver === 'ftp'
                          ? 'На FTP'
                          : 'На диске'}
                        : {formatBytes(fileInfo.disk_size_bytes)}
                        {fileInfo.resolution ? ` · ${fileInfo.resolution}` : ''}
                        {fileInfo.fps ? ` @ ${fileInfo.fps}fps` : ''}
                        {fileInfo.video_codec ? ` (${fileInfo.video_codec.toUpperCase()})` : ''}
                      </span>
                    )}
                  </div>

                  {fileInfoLoading && (
                    <div className="text-xs text-slate-500">Проверка параметров видеофайла на сервере...</div>
                  )}

                  {fileInfo?.warning && (
                    <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900 leading-relaxed">
                      {fileInfo.warning}
                    </div>
                  )}

                  {fileInfo?.is_playable && fileInfo.stream_url && (
                    <div className="space-y-2">
                      {!previewExpanded ? (
                        <button
                          type="button"
                          onClick={() => setPreviewExpanded(true)}
                          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-violet-700 bg-violet-50 border border-violet-200 hover:bg-violet-100 rounded-lg cursor-pointer"
                        >
                          <Play className="w-3.5 h-3.5" />
                          <span>Открыть предпросмотр видео с сервера</span>
                        </button>
                      ) : (
                        <div className="space-y-2">
                          <video
                            key={fileInfo.stream_url}
                            controls
                            preload="metadata"
                            src={fileInfo.stream_url}
                            className="w-full rounded-lg bg-slate-950 aspect-video border border-slate-200"
                          />
                          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                            <span>
                              {fileInfo.resolution || 'Разрешение определено потоком'}
                              {fileInfo.fps ? ` · ${fileInfo.fps} fps` : ''}
                              {fileInfo.bitrate_kbps ? ` · ~${fileInfo.bitrate_kbps} кбит/с` : ''}
                            </span>
                            <a
                              href={`${fileInfo.stream_url}&download=1`}
                              className="inline-flex items-center gap-1 text-violet-700 hover:underline font-medium"
                            >
                              <Download className="w-3 h-3" />
                              <span>Скачать MP4 себе</span>
                            </a>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      Скачано: {formatDateTime(selectedVideo.downloaded_at)} · Автоудаление:{' '}
                      {formatDateTime(selectedVideo.retention_expires_at)}
                    </span>
                  </div>

                  {!confirmDeleteFile ? (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteFile(true)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-red-700 bg-red-50 border border-red-200 hover:bg-red-100 rounded-lg cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>
                        {selectedVideo.storage_driver === 's3'
                          ? 'Удалить объект из S3'
                          : selectedVideo.storage_driver === 'ftp'
                          ? 'Удалить файл с FTP'
                          : 'Удалить локальный файл с диска'}
                      </span>
                    </button>
                  ) : (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={busyVideoId === selectedVideo.id}
                        onClick={() => handleDeleteLocal(selectedVideo.id)}
                        className="px-3 py-1.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-md cursor-pointer"
                      >
                        Подтвердить удаление файла
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteFile(false)}
                        className="px-3 py-1.5 text-xs font-medium text-slate-600 border border-slate-300 rounded-md cursor-pointer"
                      >
                        Отмена
                      </button>
                    </div>
                  )}
                </div>
              ) : selectedVideo.local_file_status === 'deleted' ? (
                <p className="text-xs text-slate-500">
                  Локальный файл удалён {formatDateTime(selectedVideo.local_file_deleted_at)}. Запись в базе и ссылка на YouTube сохранены.
                </p>
              ) : (
                <p className="text-xs text-slate-500">
                  Файл ещё не загружен на локальный volume. Нажмите «Скачать (yt-dlp)», чтобы поместить ролик в локальное хранилище на {settings.retention_days} дн.
                </p>
              )}
            </div>

            <div className="border border-slate-200 rounded-lg p-4 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                  <Sparkles className="w-4 h-4 text-violet-700" />
                  <span>YouTube-метаданные и AI-нарезка</span>
                </div>

                {isAiAllowedForVideo(selectedVideo) ? (
                  <button
                    type="button"
                    disabled={aiBusy}
                    onClick={() => handleAiAnalyze(selectedVideo.id)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-violet-700 hover:bg-violet-800 rounded-lg cursor-pointer disabled:opacity-50 whitespace-nowrap"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>{aiBusy ? 'Генерация...' : 'Сгенерировать через Gemini'}</span>
                  </button>
                ) : (
                  <span className="text-xs text-slate-500">AI-модуль выключен в настройках</span>
                )}
              </div>

              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Заголовок YouTube</label>
                  <input
                    type="text"
                    value={selectedVideo.youtube_title ?? selectedVideo.title}
                    onChange={(e) => onUpdateVideo(selectedVideo.id, { youtube_title: e.target.value })}
                    className="w-full px-3 py-1.5 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-600"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Доступ на YouTube</label>
                  <select
                    value={selectedVideo.youtube_privacy}
                    onChange={(e) =>
                      onUpdateVideo(selectedVideo.id, { youtube_privacy: e.target.value as YouTubePrivacy })
                    }
                    className="w-full px-3 py-1.5 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-600"
                  >
                    <option value="unlisted">По ссылке (Unlisted) — по умолчанию</option>
                    <option value="private">Приватное (Private)</option>
                    <option value="public">Открытое (Public)</option>
                  </select>
                </div>

                {selectedVideo.status === 'discovered' && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Разрешение скачивания с Twitch
                    </label>
                    <select
                      value={selectedVideo.download_quality || settings.download_quality || 'best'}
                      onChange={(e) =>
                        onUpdateVideo(selectedVideo.id, { download_quality: e.target.value as DownloadQuality })
                      }
                      className="w-full px-3 py-1.5 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-600"
                    >
                      <option value="best">Максимальное (Source / лучшее доступное)</option>
                      <option value="1080p">До 1080p (Full HD)</option>
                      <option value="720p">До 720p (HD)</option>
                      <option value="480p">До 480p (SD)</option>
                      <option value="360p">До 360p</option>
                    </select>
                  </div>
                )}

                {selectedVideo.status !== 'published' && (
                  <div className="border border-slate-200 rounded-lg p-3 bg-slate-50 space-y-2">
                    <div className="text-xs font-medium text-slate-700">Автоматизация для этого видео</div>
                    <label className="flex items-start gap-2 text-xs text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={getEffectiveAutoUpload(selectedVideo)}
                        onChange={(e) => onUpdateVideo(selectedVideo.id, { auto_upload: e.target.checked })}
                        className="mt-0.5 rounded border-slate-300 text-violet-700 focus:ring-violet-600"
                      />
                      <span>Автоматически загрузить на YouTube после скачивания</span>
                    </label>
                    <label className="flex items-start gap-2 text-xs text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={getEffectiveAutoDelete(selectedVideo)}
                        onChange={(e) => onUpdateVideo(selectedVideo.id, { auto_delete: e.target.checked })}
                        className="mt-0.5 rounded border-slate-300 text-violet-700 focus:ring-violet-600"
                      />
                      <span>Автоматически удалить файл после публикации на YouTube</span>
                    </label>
                  </div>
                )}

                {selectedVideo.youtube_description && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">Описание</label>
                    <textarea
                      rows={3}
                      value={selectedVideo.youtube_description}
                      onChange={(e) => onUpdateVideo(selectedVideo.id, { youtube_description: e.target.value })}
                      className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-600"
                    />
                  </div>
                )}

                {selectedVideo.youtube_tags.length > 0 && (
                  <div className="text-xs text-slate-600">
                    <span className="font-medium text-slate-700">Теги: </span>
                    {selectedVideo.youtube_tags.join(' · ')}
                  </div>
                )}

                {selectedVideo.ai_clips.length > 0 && (
                  <div className="space-y-2 pt-2 border-t border-slate-100">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                      <Scissors className="w-3.5 h-3.5 text-violet-700" />
                      <span>Хайлайты для нарезки через FFmpeg</span>
                    </div>
                    {selectedVideo.ai_clips.map((clip, idx) => (
                      <div key={idx} className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-1.5">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-medium text-slate-900">{clip.title}</span>
                          <span className="font-mono text-slate-600 tabular-nums">
                            {clip.startTime} — {clip.endTime}
                          </span>
                        </div>
                        <p className="text-xs text-slate-600">{clip.reason}</p>
                        <div className="flex items-center justify-between gap-2 bg-slate-900 text-slate-100 px-2.5 py-1.5 rounded font-mono text-[11px]">
                          <code className="truncate">{clip.ffmpegCommand}</code>
                          <button
                            type="button"
                            onClick={() => {
                              navigator.clipboard.writeText(clip.ffmpegCommand);
                              setCopiedCmdIndex(idx);
                              setTimeout(() => setCopiedCmdIndex(null), 1500);
                            }}
                            className="text-slate-300 hover:text-white shrink-0 cursor-pointer"
                            title="Скопировать команду FFmpeg"
                          >
                            {copiedCmdIndex === idx ? (
                              <span className="text-[10px] text-emerald-400">Скопировано</span>
                            ) : (
                              <Copy className="w-3.5 h-3.5" />
                            )}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="mt-auto pt-4 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-4">
                <button
                  type="button"
                  disabled={busyVideoId === selectedVideo.id}
                  onClick={() => handleDeleteFromQueue(selectedVideo.id)}
                  className="inline-flex items-center gap-1 text-xs font-medium text-red-600 hover:text-red-700 cursor-pointer disabled:opacity-50"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Удалить из очереди</span>
                </button>

                {selectedVideo.status !== 'discovered' &&
                  selectedVideo.status !== 'downloading' &&
                  selectedVideo.status !== 'uploading' && (
                    <button
                      type="button"
                      onClick={() => onRetryVideo(selectedVideo.id)}
                      className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900 cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Сбросить и скачать заново</span>
                    </button>
                  )}
              </div>

              {selectedVideo.status === 'downloading' ? (
                <button
                  type="button"
                  disabled={busyVideoId === selectedVideo.id}
                  onClick={() => handleCancelDownload(selectedVideo.id)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg cursor-pointer disabled:opacity-50"
                >
                  <Square className="w-3.5 h-3.5" />
                  <span>Остановить скачивание</span>
                </button>
              ) : (
                nextActionLabel(selectedVideo.status) && (
                  <button
                    type="button"
                    disabled={busyVideoId === selectedVideo.id}
                    onClick={() => handleAdvance(selectedVideo.id)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-violet-700 hover:bg-violet-800 rounded-lg cursor-pointer disabled:opacity-50"
                  >
                    <span>{nextActionLabel(selectedVideo.status)}</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                )
              )}
            </div>
          </div>
        </div>
      )}

      {addModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/40 flex items-center justify-center p-4">
          <div className="w-full max-w-lg max-h-[90vh] overflow-y-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 text-slate-900 dark:text-slate-100">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">Добавить разовую ссылку Twitch</h3>
              <button
                type="button"
                onClick={() => setAddModalOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleAddVideo} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Ссылка на VOD или клип</label>
                <div className="flex gap-2">
                  <input
                    type="url"
                    required
                    value={sourceUrl}
                    onChange={(e) => setSourceUrl(e.target.value)}
                    placeholder="https://www.twitch.tv/videos/2322554810"
                    className="flex-1 min-w-0 px-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-600 placeholder:text-slate-400"
                  />
                  <button
                    type="button"
                    disabled={estimating || !sourceUrl.trim()}
                    onClick={() => void runEstimate(sourceUrl)}
                    className="px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-700 rounded-lg cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    {estimating ? 'Расчёт...' : 'Проверить'}
                  </button>
                </div>
              </div>

              {/* Disk capacity & estimated size panel */}
              <div className="border border-slate-200 dark:border-slate-700 rounded-lg p-3.5 bg-slate-50 dark:bg-slate-800/60 space-y-2.5">
                {settings.storage_backend === 'ftp' && settings.ftp_direct_stream ? (
                  <div className="flex items-start justify-between gap-2 text-xs">
                    <span className="font-medium text-sky-900 dark:text-sky-300">
                      Прямая запись на FTP ({settings.ftp_host || 'сервер не указан'})
                    </span>
                    <span className="text-[11px] font-medium text-sky-700 dark:text-sky-400 shrink-0">
                      Диск VPS не используется
                    </span>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                      <HardDrive className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
                      <span>Место на диске сервера</span>
                    </span>
                    <span className="font-mono text-slate-900 dark:text-slate-100 tabular-nums">
                      {diskInfo
                        ? `Свободно ${formatBytes(diskInfo.free_bytes)}${diskInfo.total_bytes > 0 ? ` из ${formatBytes(diskInfo.total_bytes)}` : ''}`
                        : 'Проверка...'}
                    </span>
                  </div>
                )}

                {estimating && (
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    Запрос доступных разрешений и расчёт размера файла с Twitch...
                  </div>
                )}

                {estimateError && (
                  <div className="text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded px-2.5 py-2">
                    {estimateError}
                  </div>
                )}

                {estimate?.warning && (
                  <div className="text-[11px] text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-900 rounded px-2.5 py-1.5">
                    {estimate.warning}
                  </div>
                )}

                {estimate && (
                  <div className="text-xs text-slate-600 dark:text-slate-400 flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-200 dark:border-slate-700">
                    <span className="truncate max-w-[300px] font-medium text-slate-800 dark:text-slate-200">
                      {estimate.title || estimate.twitch_video_id}
                    </span>
                    <span className="font-mono text-slate-500 dark:text-slate-400">
                      {estimate.duration_seconds ? formatDuration(estimate.duration_seconds) : 'Длительность неизвестна'}
                    </span>
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Разрешение скачивания с Twitch
                </label>
                <div className="space-y-1.5">
                  {(
                    estimate?.estimates || [
                      { quality: 'best' as DownloadQuality, label: 'Максимальное (Source)', resolution_label: 'Source', estimated_bytes: null, fits_on_disk: null, is_exact: false },
                      { quality: '1080p' as DownloadQuality, label: 'До 1080p (Full HD)', resolution_label: '1080p', estimated_bytes: null, fits_on_disk: null, is_exact: false },
                      { quality: '720p' as DownloadQuality, label: 'До 720p (HD)', resolution_label: '720p', estimated_bytes: null, fits_on_disk: null, is_exact: false },
                      { quality: '480p' as DownloadQuality, label: 'До 480p (SD)', resolution_label: '480p', estimated_bytes: null, fits_on_disk: null, is_exact: false },
                      { quality: '360p' as DownloadQuality, label: 'До 360p', resolution_label: '360p', estimated_bytes: null, fits_on_disk: null, is_exact: false },
                    ]
                  ).map((opt) => {
                    const selected = newQuality === opt.quality;
                    const isDirectFtp = settings.storage_backend === 'ftp' && settings.ftp_direct_stream;
                    const doesNotFit = !isDirectFtp && opt.fits_on_disk === false;
                    return (
                      <label
                        key={opt.quality}
                        className={`flex items-center justify-between gap-3 px-3 py-2 rounded-lg border text-xs cursor-pointer transition-colors ${
                          selected
                            ? doesNotFit
                              ? 'border-red-400 bg-red-50/70 dark:bg-red-950/50 dark:border-red-900'
                              : 'border-violet-600 bg-violet-50/60 dark:bg-violet-950/60 dark:border-violet-800'
                            : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-750'
                        }`}
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <input
                            type="radio"
                            name="download_quality"
                            value={opt.quality}
                            checked={selected}
                            onChange={() => setNewQuality(opt.quality)}
                            className="text-violet-700 dark:text-violet-500 focus:ring-violet-600"
                          />
                          <span className="font-medium text-slate-900 dark:text-slate-100">{opt.label}</span>
                          {opt.resolution_label && (
                            <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">({opt.resolution_label})</span>
                          )}
                        </span>
                        <span className="flex items-center gap-2 shrink-0 font-mono tabular-nums">
                          {opt.estimated_bytes !== null ? (
                            <>
                              <span className="text-slate-800 dark:text-slate-200">
                                {opt.is_exact ? '' : '~'}
                                {formatBytes(opt.estimated_bytes)}
                              </span>
                              {!isDirectFtp && opt.fits_on_disk === true && (
                                <span className="text-[11px] text-emerald-700 dark:text-emerald-400 font-sans font-medium">Влезет</span>
                              )}
                              {!isDirectFtp && opt.fits_on_disk === false && (
                                <span className="text-[11px] text-red-700 dark:text-red-400 font-sans font-medium">Не хватит места</span>
                              )}
                            </>
                          ) : (
                            <span className="text-slate-400 dark:text-slate-500 font-sans">—</span>
                          )}
                        </span>
                      </label>
                    );
                  })}
                </div>

                {(() => {
                  const isDirectFtp = settings.storage_backend === 'ftp' && settings.ftp_direct_stream;
                  const chosen = estimate?.estimates.find((item) => item.quality === newQuality);
                  if (isDirectFtp) {
                    return (
                      <div className="mt-2.5 p-2.5 text-xs text-sky-900 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/50 border border-sky-200 dark:border-sky-900 rounded-lg leading-relaxed">
                        Включена потоковая запись напрямую на FTP ({settings.ftp_host || 'не указан'}). Видео не будет сохраняться на диск VPS, а публикация на YouTube пойдёт напрямую с FTP.
                      </div>
                    );
                  }
                  if (!chosen || chosen.estimated_bytes === null || !diskInfo) return null;
                  if (chosen.fits_on_disk === false) {
                    return (
                      <div className="mt-2.5 p-2.5 text-xs text-amber-900 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-900 rounded-lg leading-relaxed">
                        Файл (~{formatBytes(chosen.estimated_bytes)}) сейчас может не поместиться на диск (свободно {formatBytes(diskInfo.free_bytes)}).
                        Вы можете добавить ссылку в очередь уже сейчас — свободное место будет повторно проверено при нажатии «Скачать» (или после освобождения места предыдущими задачами).
                      </div>
                    );
                  }
                  const remain = Math.max(0, diskInfo.free_bytes - chosen.estimated_bytes);
                  return (
                    <div className="mt-2.5 p-2.5 text-xs text-emerald-800 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-900 rounded-lg">
                      Места достаточно: после скачивания (~{formatBytes(chosen.estimated_bytes)}) останется около {formatBytes(remain)}.
                    </div>
                  );
                })()}
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Название (опция)</label>
                <input
                  type="text"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="Подставится автоматически из метаданных"
                  className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-600 placeholder:text-slate-400"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Доступ на YouTube</label>
                <select
                  value={newPrivacy}
                  onChange={(e) => setNewPrivacy(e.target.value as YouTubePrivacy)}
                  className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-600"
                >
                  <option value="unlisted">По ссылке (Unlisted)</option>
                  <option value="private">Приватное (Private)</option>
                  <option value="public">Открытое (Public)</option>
                </select>
              </div>

              <div className="border border-slate-200 dark:border-slate-700 rounded-lg p-3.5 bg-slate-50 dark:bg-slate-800/60 space-y-2.5">
                <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">Автоматизация после скачивания</div>
                <label className="flex items-start gap-2.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={newAutoUpload}
                    onChange={(e) => setNewAutoUpload(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 dark:border-slate-600 text-violet-700 dark:text-violet-500 focus:ring-violet-600"
                  />
                  <span>
                    <span className="font-medium text-slate-900 dark:text-slate-100">Автоматическая загрузка на YouTube</span>
                    <span className="block text-slate-500 dark:text-slate-400 mt-0.5">
                      После завершения yt-dlp ролик сразу отправится на YouTube (при исчерпании квоты загрузка поставится на паузу).
                    </span>
                  </span>
                </label>

                <label className="flex items-start gap-2.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={newAutoDelete}
                    onChange={(e) => setNewAutoDelete(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 dark:border-slate-600 text-violet-700 dark:text-violet-500 focus:ring-violet-600"
                  />
                  <span>
                    <span className="font-medium text-slate-900 dark:text-slate-100">Автоматическое удаление скачанного файла</span>
                    <span className="block text-slate-500 dark:text-slate-400 mt-0.5">
                      Сразу после успешной публикации на YouTube локальный файл (или объект S3) удалится для освобождения места.
                    </span>
                  </span>
                </label>

                {newAutoUpload && newAutoDelete && (
                  <div className="text-[11px] text-violet-900 dark:text-violet-200 bg-violet-50 dark:bg-violet-950/60 border border-violet-200 dark:border-violet-900 rounded px-2.5 py-2 leading-relaxed">
                    Поочерёдный режим активен: при запуске авто-очереди следующее видео начнёт скачиваться только после загрузки текущего на YouTube и освобождения места.
                  </div>
                )}
              </div>

              {addError && (
                <div className="p-2.5 text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded-lg">
                  {addError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setAddModalOpen(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Отмена
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 text-xs font-medium text-white bg-violet-700 hover:bg-violet-800 rounded-lg disabled:opacity-50 cursor-pointer"
                >
                  {submitting ? 'Добавление...' : 'Добавить в очередь'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {diskWarning && (
        <div className="fixed inset-0 z-[60] bg-slate-950/50 flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4 shadow-xl text-slate-900 dark:text-slate-100">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="p-2 bg-red-50 dark:bg-red-950/60 border border-red-200 dark:border-red-900 rounded-lg text-red-700 dark:text-red-300 shrink-0">
                  <AlertTriangle className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">Недостаточно свободного места</h3>
                  {diskWarning.video_title && (
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 line-clamp-1">{diskWarning.video_title}</p>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setDiskWarning(null)}
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg p-3.5 space-y-2 text-xs text-slate-800 dark:text-slate-200">
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-600 dark:text-slate-400">Свободно на диске сервера:</span>
                <span className="font-mono font-semibold text-red-700 dark:text-red-400 tabular-nums">
                  {formatBytes(diskWarning.free_bytes)}
                </span>
              </div>
              {diskWarning.required_bytes > 0 && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-600 dark:text-slate-400">Оценка файла ({diskWarning.quality}):</span>
                  <span className="font-mono text-slate-900 dark:text-slate-100 tabular-nums">
                    ~{formatBytes(diskWarning.required_bytes)}
                  </span>
                </div>
              )}
              <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-slate-200 dark:border-slate-700">
                <span className="text-slate-600 dark:text-slate-400">Требуется (с резервом 256 МБ):</span>
                <span className="font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                  {formatBytes(diskWarning.recommended_min_bytes)}
                </span>
              </div>
            </div>

            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              На сервере не хватает места для скачивания в качестве <code className="font-mono">{diskWarning.quality}</code>.
              Освободите место (например, удалив уже загруженные файлы) или выберите более низкое разрешение и повторите запуск.
            </p>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Выбрать разрешение пониже и скачать
              </label>
              <select
                value={diskWarningQuality}
                onChange={(e) => setDiskWarningQuality(e.target.value as DownloadQuality)}
                className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-600"
              >
                <option value="1080p">До 1080p (Full HD)</option>
                <option value="720p">До 720p (HD)</option>
                <option value="480p">До 480p (SD)</option>
                <option value="360p">До 360p</option>
              </select>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setDiskWarning(null)}
                className="px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
              >
                Закрыть
              </button>
              <button
                type="button"
                disabled={retryingDiskAction}
                onClick={() => void handleRetryWithLowerQuality()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-violet-700 hover:bg-violet-800 rounded-lg disabled:opacity-50 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{retryingDiskAction ? 'Проверка...' : 'Сменить качество и скачать'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
