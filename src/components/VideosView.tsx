import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  AlertCircle,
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
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../lib/api.ts';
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
  MediaCapabilities,
  Video,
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
  onCreateVideo: (data: { source_url: string; title?: string; youtube_privacy?: string }) => Promise<void>;
  onAdvanceVideo: (id: number) => Promise<void>;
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
  onAdvanceVideo,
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
  const [addError, setAddError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [busyVideoId, setBusyVideoId] = useState<number | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [confirmDeleteFile, setConfirmDeleteFile] = useState(false);
  const [copiedCmdIndex, setCopiedCmdIndex] = useState<number | null>(null);
  const [fileInfo, setFileInfo] = useState<VideoFileInfo | null>(null);
  const [fileInfoLoading, setFileInfoLoading] = useState(false);
  const [previewExpanded, setPreviewExpanded] = useState(false);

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
  }, [selectedVideo?.id, selectedVideo?.local_file_status, selectedVideo?.updated_at]);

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

  function isAiAllowedForVideo(video: Video): boolean {
    if (!video.channel_id) return settings.ai_clipping_enabled;
    const ch = channels.find((c) => c.id === video.channel_id);
    if (!ch || ch.ai_clipping_enabled === null) return settings.ai_clipping_enabled;
    return ch.ai_clipping_enabled;
  }

  async function handleAddVideo(e: FormEvent) {
    e.preventDefault();
    setAddError(null);
    setSubmitting(true);
    try {
      await onCreateVideo({
        source_url: sourceUrl,
        title: newTitle.trim() || undefined,
        youtube_privacy: newPrivacy,
      });
      setSourceUrl('');
      setNewTitle('');
      setAddModalOpen(false);
    } catch (err) {
      setAddError(err instanceof Error ? err.message : 'Ошибка добавления ссылки.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleAdvance(id: number) {
    setBusyVideoId(id);
    try {
      await onAdvanceVideo(id);
    } finally {
      setBusyVideoId(null);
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

  function nextActionLabel(status: VideoStatus): string | null {
    if (status === 'discovered') return 'Скачать (yt-dlp)';
    if (status === 'downloaded' || status === 'ai_processing') return 'К загрузке';
    if (status === 'ready_to_upload') return 'Загрузить на YouTube';
    return null;
  }

  return (
    <div className="space-y-4">
      {capabilities && !capabilities.ytDlpInstalled && (
        <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900 leading-relaxed">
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
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
          {FILTER_TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => onStatusFilterChange(tab.key)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                statusFilter === tab.key
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2.5">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Поиск по названию или ID..."
              className="pl-8 pr-3 py-1.5 text-xs bg-white border border-slate-300 rounded-lg text-slate-900 w-56 focus:outline-none focus:ring-2 focus:ring-violet-600"
            />
          </div>

          <button
            type="button"
            onClick={() => setAddModalOpen(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-violet-700 hover:bg-violet-800 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Разовая ссылка</span>
          </button>
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        {loading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className="h-11 bg-slate-100 rounded animate-pulse" />
            ))}
          </div>
        ) : filteredVideos.length === 0 ? (
          <div className="p-10 text-center">
            <Film className="w-7 h-7 text-slate-300 mx-auto mb-2" />
            <p className="text-sm text-slate-600 mb-3">По выбранному фильтру видео не найдено.</p>
            <button
              type="button"
              onClick={() => setAddModalOpen(true)}
              className="px-4 py-2 text-xs font-medium text-white bg-violet-700 hover:bg-violet-800 rounded-lg cursor-pointer"
            >
              Добавить ссылку на VOD или клип
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <th className="py-2.5 px-4">Видео и источник</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Длительность</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Статус</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Локальный файл (TTL 20 дн.)</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">YouTube</th>
                  <th className="py-2.5 px-4 text-right whitespace-nowrap">Управление</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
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
                      className="hover:bg-slate-50 cursor-pointer"
                    >
                      <td className="py-3 px-4 max-w-md">
                        <div className="font-medium text-slate-900 truncate">{v.title}</div>
                        <div className="text-xs text-slate-500 mt-0.5 flex items-center gap-1.5 font-mono">
                          <span>{v.twitch_video_id}</span>
                          <span aria-hidden="true">·</span>
                          <span>{v.channel_name || 'Разовая ссылка'}</span>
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
                              <span className="font-mono">{formatBytes(v.file_size_bytes)}</span>
                              <span aria-hidden="true" className="mx-1.5 text-slate-400">·</span>
                              <span className={daysLeft !== null && daysLeft <= 3 ? 'text-amber-700 font-medium' : 'text-slate-500'}>
                                {daysLeft !== null ? (daysLeft > 0 ? `осталось ${daysLeft} дн.` : 'истекает') : 'на диске'}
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
                                title="Удалить локальный файл с диска"
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-red-700 bg-white border border-slate-200 hover:bg-red-50 rounded-md cursor-pointer disabled:opacity-50"
                              >
                                <Trash2 className="w-3 h-3" />
                                <span>Удалить файл</span>
                              </button>
                            </>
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
          <div className="w-full max-w-xl bg-white h-full overflow-y-auto border-l border-slate-200 p-6 flex flex-col gap-6">
            <div className="flex items-start justify-between gap-4 border-b border-slate-200 pb-4">
              <div>
                <div className="text-xs font-mono text-slate-500 mb-1">
                  {selectedVideo.twitch_video_id} · {selectedVideo.channel_name || 'Разовая ссылка'}
                </div>
                <h3 className="text-lg font-semibold text-slate-900 leading-snug">{selectedVideo.title}</h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSelectedId(null);
                  setPreviewExpanded(false);
                }}
                className="p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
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
                    <span>{selectedVideo.local_path}</span>
                    {fileInfo && (
                      <span className="text-[11px] text-slate-500">
                        На диске: {formatBytes(fileInfo.disk_size_bytes)}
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
                      <span>Удалить локальный файл с диска</span>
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
                  onClick={async () => {
                    await onDeleteVideo(selectedVideo.id);
                    setSelectedId(null);
                  }}
                  className="text-xs font-medium text-red-600 hover:text-red-700 cursor-pointer"
                >
                  Удалить из базы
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

              {nextActionLabel(selectedVideo.status) && (
                <button
                  type="button"
                  disabled={busyVideoId === selectedVideo.id}
                  onClick={() => handleAdvance(selectedVideo.id)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-violet-700 hover:bg-violet-800 rounded-lg cursor-pointer disabled:opacity-50"
                >
                  <span>{nextActionLabel(selectedVideo.status)}</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {addModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/40 flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-6">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base font-semibold text-slate-900">Добавить разовую ссылку Twitch</h3>
              <button
                type="button"
                onClick={() => setAddModalOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleAddVideo} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Ссылка на VOD или клип</label>
                <input
                  type="url"
                  required
                  value={sourceUrl}
                  onChange={(e) => setSourceUrl(e.target.value)}
                  placeholder="https://www.twitch.tv/videos/2322554810"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-600"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Название (опция)</label>
                <input
                  type="text"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="Подставится автоматически из метаданных"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-600"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Доступ на YouTube</label>
                <select
                  value={newPrivacy}
                  onChange={(e) => setNewPrivacy(e.target.value as YouTubePrivacy)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-600"
                >
                  <option value="unlisted">По ссылке (Unlisted)</option>
                  <option value="private">Приватное (Private)</option>
                  <option value="public">Открытое (Public)</option>
                </select>
              </div>

              {addError && (
                <div className="p-2.5 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg">
                  {addError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setAddModalOpen(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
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
    </div>
  );
}
