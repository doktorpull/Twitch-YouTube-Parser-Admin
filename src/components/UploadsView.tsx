import { CheckCircle2, KeyRound, UploadCloud } from 'lucide-react';
import { formatDateTime, UPLOAD_STATUS_META } from '../lib/format.ts';
import type { AppSettings, DashboardSummary, UploadJob } from '../types.ts';

interface UploadsViewProps {
  jobs: UploadJob[];
  settings: AppSettings;
  summary: DashboardSummary | null;
  loading: boolean;
  onToggleOAuth: () => Promise<void>;
}

export function UploadsView({
  jobs,
  settings,
  summary,
  loading,
  onToggleOAuth,
}: UploadsViewProps) {
  const quotaUsed = summary?.quota_used_today ?? 0;
  const quotaLimit = settings.youtube_daily_quota_limit || 10000;
  const pct = Math.min(100, Math.round((quotaUsed / Math.max(1, quotaLimit)) * 100));

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <UploadCloud className="w-4 h-4 text-violet-700" />
              <span>Квота YouTube Data API v3</span>
            </div>
            <span className="font-mono text-xs text-slate-600 tabular-nums">
              {quotaUsed.toLocaleString('ru-RU')} / {quotaLimit.toLocaleString('ru-RU')} ед.
            </span>
          </div>

          <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
            <div className="h-full bg-violet-700 transition-all" style={{ width: `${pct}%` }} />
          </div>

          <p className="text-xs text-slate-600 leading-relaxed">
            Загрузка одного видео через <code className="font-mono">videos.insert</code> расходует 1 600 единиц квоты. Дневной лимит загрузок в настройках: {settings.max_uploads_per_day} роликов.
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <KeyRound className="w-4 h-4 text-slate-500" />
              <span>YouTube OAuth 2.0 (серверные токены)</span>
            </div>
            <span
              className={`inline-flex items-center gap-1 text-xs font-medium ${
                settings.youtube_oauth_connected ? 'text-emerald-700' : 'text-amber-700'
              }`}
            >
              {settings.youtube_oauth_connected && <CheckCircle2 className="w-3.5 h-3.5" />}
              <span>{settings.youtube_oauth_connected ? 'Подключено' : 'Требуется OAuth в .env'}</span>
            </span>
          </div>

          <div className="text-xs text-slate-600 space-y-1">
            <div>Канал: <span className="font-medium text-slate-900">{settings.youtube_channel_name}</span></div>
            <div className="font-mono text-[11px] text-slate-500 truncate">
              Callback: http://igrovoikompas.ru/twitch/api/youtube/oauth/callback
            </div>
          </div>

          <div className="pt-1 flex items-center justify-between">
            <span className="text-xs text-slate-500">
              Видимость по умолчанию: <strong className="text-slate-800">{settings.youtube_default_privacy}</strong>
            </span>
            <button
              type="button"
              onClick={onToggleOAuth}
              className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded-md cursor-pointer"
            >
              {settings.youtube_oauth_connected ? 'Сбросить статус OAuth' : 'Отметить OAuth настроенным'}
            </button>
          </div>
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-900">История и очередь загрузок (UploadJob)</h2>
          <span className="text-xs text-slate-500 tabular-nums">Задач: {jobs.length}</span>
        </div>

        {loading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3].map((i) => (
              <div key={i} className="h-10 bg-slate-100 rounded animate-pulse" />
            ))}
          </div>
        ) : jobs.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">
            Очередь загрузок пока пуста.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <th className="py-2.5 px-4 whitespace-nowrap">ID</th>
                  <th className="py-2.5 px-4">Видео</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">YouTube-канал</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Статус</th>
                  <th className="py-2.5 px-4 text-right whitespace-nowrap">Квота</th>
                  <th className="py-2.5 px-4 text-right whitespace-nowrap">Повторы</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Запланировано / Завершено</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {jobs.map((job) => {
                  const meta = UPLOAD_STATUS_META[job.status];
                  return (
                    <tr key={job.id} className="hover:bg-slate-50">
                      <td className="py-2.5 px-4 font-mono text-xs text-slate-500 tabular-nums">#{job.id}</td>
                      <td className="py-2.5 px-4 text-slate-900 font-medium max-w-sm truncate">
                        {job.video_title || `Video #${job.video_id}`}
                      </td>
                      <td className="py-2.5 px-4 font-mono text-xs text-slate-600">{job.youtube_channel_id}</td>
                      <td className={`py-2.5 px-4 text-xs font-medium whitespace-nowrap ${meta.toneClass}`}>
                        {meta.label}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono text-xs text-slate-700 tabular-nums">
                        {job.quota_consumed}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono text-xs text-slate-600 tabular-nums">
                        {job.retry_count}
                      </td>
                      <td className="py-2.5 px-4 font-mono text-xs text-slate-500 tabular-nums whitespace-nowrap">
                        {job.completed_at ? formatDateTime(job.completed_at) : formatDateTime(job.scheduled_at)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
