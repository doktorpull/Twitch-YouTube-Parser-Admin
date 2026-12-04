import { AlertTriangle, CheckCircle2, HardDrive, Radio, Trash2, UploadCloud } from 'lucide-react';
import { formatBytes, formatDateTime, VIDEO_STATUS_META } from '../lib/format.ts';
import type { DashboardSummary, VideoStatus } from '../types.ts';

interface OverviewViewProps {
  summary: DashboardSummary | null;
  loading: boolean;
  onNavigateVideos: (status?: VideoStatus | 'all') => void;
  onRunCleanup: () => Promise<void>;
  cleanupBusy: boolean;
}

const PIPELINE_ORDER: VideoStatus[] = [
  'discovered',
  'downloading',
  'downloaded',
  'ai_processing',
  'ready_to_upload',
  'uploading',
  'published',
  'error',
];

export function OverviewView({
  summary,
  loading,
  onNavigateVideos,
  onRunCleanup,
  cleanupBusy,
}: OverviewViewProps) {
  if (loading || !summary) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="h-28 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg animate-pulse" />
          ))}
        </div>
        <div className="h-64 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg animate-pulse" />
      </div>
    );
  }

  const quotaPercent = Math.min(
    100,
    Math.round((summary.quota_used_today / Math.max(1, summary.quota_limit_daily)) * 100)
  );

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400 mb-2">
            <span>Каналы Twitch</span>
            <Radio className="w-4 h-4 text-slate-400 dark:text-slate-500" />
          </div>
          <div className="text-2xl font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums">
            {summary.active_channels} / {summary.total_channels}
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1.5">
            Активный polling через yt-dlp --flat-playlist
          </p>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400 mb-2">
            <span>Всего видео в базе</span>
            <CheckCircle2 className="w-4 h-4 text-slate-400 dark:text-slate-500" />
          </div>
          <div className="text-2xl font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums">
            {summary.total_videos}
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1.5 tabular-nums">
            Опубликовано: {summary.videos_by_status.published} · Ошибки: {summary.videos_by_status.error}
          </p>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400 mb-2">
            <span>Квота YouTube API</span>
            <UploadCloud className="w-4 h-4 text-slate-400 dark:text-slate-500" />
          </div>
          <div className="text-2xl font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums">
            {summary.quota_used_today.toLocaleString('ru-RU')}
          </div>
          <div className="mt-2 h-1.5 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
            <div
              className="h-full bg-violet-700 dark:bg-violet-500 transition-all"
              style={{ width: `${quotaPercent}%` }}
            />
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1.5 tabular-nums">
            Лимит {summary.quota_limit_daily.toLocaleString('ru-RU')} ед. · Загрузок: {summary.uploads_today}/{summary.max_uploads_per_day}
          </p>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400 mb-2">
            <span>Локальный кэш (TTL 20 дн.)</span>
            <HardDrive className="w-4 h-4 text-slate-400 dark:text-slate-500" />
          </div>
          <div className="text-2xl font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums">
            {formatBytes(summary.local_storage_bytes)}
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1.5 tabular-nums">
            Файлов на диске: {summary.local_files_count} · Скоро автоудаление: {summary.expiring_soon_count}
          </p>
        </div>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5">
        <div className="flex flex-wrap items-center justify-between gap-4 mb-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Состояние жизненного цикла видео</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Нажмите на этап, чтобы открыть отфильтрованный список роликов
            </p>
          </div>
          <button
            type="button"
            onClick={onRunCleanup}
            disabled={cleanupBusy}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <Trash2 className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
            <span>{cleanupBusy ? 'Очистка...' : 'Проверить TTL (20 дн.)'}</span>
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2">
          {PIPELINE_ORDER.map((statusKey) => {
            const meta = VIDEO_STATUS_META[statusKey];
            const count = summary.videos_by_status[statusKey] || 0;
            return (
              <button
                key={statusKey}
                type="button"
                onClick={() => onNavigateVideos(statusKey)}
                className="text-left p-3 border border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/80 rounded-lg transition-colors cursor-pointer"
              >
                <div className={`text-xs font-medium truncate ${meta.toneClass}`}>{meta.label}</div>
                <div className="text-xl font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums mt-1">{count}</div>
              </button>
            );
          })}
        </div>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Журнал событий воркеров и админки</h2>
          <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            Последних записей: {summary.recent_logs.length}
          </span>
        </div>

        {summary.recent_logs.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500 dark:text-slate-400">
            События появятся после опроса каналов или обработки видео.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-4 whitespace-nowrap">Время</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Источник</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Уровень</th>
                  <th className="py-2.5 px-4">Событие</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-sm">
                {summary.recent_logs.map((log) => (
                  <tr key={log.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                    <td className="py-2.5 px-4 font-mono text-xs text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
                      {formatDateTime(log.created_at)}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-xs text-slate-700 dark:text-slate-300 whitespace-nowrap">
                      {log.source}
                    </td>
                    <td className="py-2.5 px-4 text-xs whitespace-nowrap">
                      {log.level === 'error' ? (
                        <span className="inline-flex items-center gap-1 text-red-700 dark:text-red-400 font-medium">
                          <AlertTriangle className="w-3.5 h-3.5" />
                          Ошибка
                        </span>
                      ) : log.level === 'warning' ? (
                        <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-400 font-medium">
                          <AlertTriangle className="w-3.5 h-3.5" />
                          Предупр.
                        </span>
                      ) : (
                        <span className="text-slate-600 dark:text-slate-400">Инфо</span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-slate-700 dark:text-slate-300 text-xs sm:text-sm">{log.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
