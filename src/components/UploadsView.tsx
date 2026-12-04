import { useEffect, useState } from 'react';
import { CheckCircle2, Copy, KeyRound, Link2, Unplug, UploadCloud } from 'lucide-react';
import { api } from '../lib/api.ts';
import { formatDateTime, UPLOAD_STATUS_META } from '../lib/format.ts';
import type { AppSettings, DashboardSummary, UploadJob, YouTubeOAuthInfo } from '../types.ts';

interface UploadsViewProps {
  jobs: UploadJob[];
  settings: AppSettings;
  summary: DashboardSummary | null;
  oauthInfo: YouTubeOAuthInfo | null;
  loading: boolean;
  onOAuthUpdated: (message: string) => Promise<void>;
  onOAuthError: (message: string) => void;
}

export function UploadsView({
  jobs,
  settings,
  summary,
  oauthInfo,
  loading,
  onOAuthUpdated,
  onOAuthError,
}: UploadsViewProps) {
  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [copiedUri, setCopiedUri] = useState(false);

  const currentOriginCallback = `${window.location.origin}/twitch/api/youtube/oauth/callback`;
  const isCurrentOriginAuthorized = Boolean(
    oauthInfo?.configured_redirect_uris.includes(currentOriginCallback)
  );

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const origin = event.origin;
      if (
        !origin.endsWith('.run.app') &&
        !origin.includes('localhost') &&
        !origin.includes('igrovoikompas.ru')
      ) {
        return;
      }
      if (event.data?.type === 'YOUTUBE_OAUTH_SUCCESS') {
        setConnecting(false);
        const title = event.data?.channelTitle ? ` (${String(event.data.channelTitle)})` : '';
        void onOAuthUpdated(`YouTube-канал${title} успешно подключён через OAuth 2.0.`);
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [onOAuthUpdated]);

  async function handleConnectOAuth() {
    setConnecting(true);
    try {
      const { url } = await api.getYouTubeOAuthUrl(currentOriginCallback);
      const popup = window.open(url, 'youtube_oauth_popup', 'width=620,height=720');
      if (!popup) {
        setConnecting(false);
        onOAuthError('Браузер заблокировал всплывающее окно авторизации Google. Разрешите pop-up окна для этого сайта.');
      }
    } catch (err) {
      setConnecting(false);
      onOAuthError(err instanceof Error ? err.message : 'Не удалось запустить YouTube OAuth.');
    }
  }

  async function handleDisconnect() {
    setDisconnecting(true);
    try {
      await api.disconnectYouTubeOAuth();
      await onOAuthUpdated('OAuth-подключение YouTube отключено.');
    } catch (err) {
      onOAuthError(err instanceof Error ? err.message : 'Ошибка отключения OAuth.');
    } finally {
      setDisconnecting(false);
    }
  }

  const quotaUsed = summary?.quota_used_today ?? 0;
  const quotaLimit = settings.youtube_daily_quota_limit || 10000;
  const pct = Math.min(100, Math.round((quotaUsed / Math.max(1, quotaLimit)) * 100));

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
              <UploadCloud className="w-4 h-4 text-violet-700 dark:text-violet-400" />
              <span>Квота YouTube Data API v3</span>
            </div>
            <span className="font-mono text-xs text-slate-600 dark:text-slate-400 tabular-nums">
              {quotaUsed.toLocaleString('ru-RU')} / {quotaLimit.toLocaleString('ru-RU')} ед.
            </span>
          </div>

          <div className="h-2 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
            <div className="h-full bg-violet-700 dark:bg-violet-500 transition-all" style={{ width: `${pct}%` }} />
          </div>

          <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
            Загрузка одного видео через <code className="font-mono">videos.insert</code> расходует 1 600 единиц квоты. Дневной лимит загрузок в настройках: {settings.max_uploads_per_day} роликов.
          </p>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
              <KeyRound className="w-4 h-4 text-slate-500 dark:text-slate-400" />
              <span>YouTube OAuth 2.0</span>
            </div>
            <span
              className={`inline-flex items-center gap-1 text-xs font-medium ${
                oauthInfo?.oauth_connected ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-400'
              }`}
            >
              {oauthInfo?.oauth_connected && <CheckCircle2 className="w-3.5 h-3.5" />}
              <span>
                {oauthInfo?.oauth_connected
                  ? 'Канал подключён'
                  : oauthInfo?.client_configured
                  ? 'OAuth-клиент готов, требуется вход'
                  : 'OAuth-клиент не загружен'}
              </span>
            </span>
          </div>

          <div className="text-xs text-slate-600 dark:text-slate-400 space-y-1">
            <div>
              Канал: <span className="font-medium text-slate-900 dark:text-slate-100">{oauthInfo?.channel_title || settings.youtube_channel_name}</span>
              {oauthInfo?.channel_id && (
                <span className="font-mono text-slate-400 dark:text-slate-500 ml-1.5">({oauthInfo.channel_id})</span>
              )}
            </div>
            {oauthInfo?.project_id && (
              <div>
                Google Cloud проект: <span className="font-mono text-slate-800 dark:text-slate-200">{oauthInfo.project_id}</span>
                {oauthInfo.client_id_masked && (
                  <span className="font-mono text-slate-500 dark:text-slate-400 ml-1.5">· {oauthInfo.client_id_masked}</span>
                )}
              </div>
            )}
            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate">
                Callback: {currentOriginCallback}
              </span>
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard.writeText(currentOriginCallback);
                  setCopiedUri(true);
                  setTimeout(() => setCopiedUri(false), 1500);
                }}
                className="text-xs text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 shrink-0 cursor-pointer inline-flex items-center gap-1"
                title="Скопировать Callback URI"
              >
                <Copy className="w-3 h-3" />
                <span>{copiedUri ? 'Скопировано' : 'Копировать'}</span>
              </button>
            </div>
          </div>

          {oauthInfo?.client_configured && !isCurrentOriginAuthorized && (
            <div className="p-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-md text-[11px] text-slate-600 dark:text-slate-300 leading-relaxed">
              В JSON-клиенте сейчас разрешён{' '}
              <code className="font-mono text-slate-800 dark:text-slate-200">
                {oauthInfo.configured_redirect_uris[0] || 'https://igrovoikompas.ru/twitch/api/youtube/oauth/callback'}
              </code>
              . Чтобы тестировать OAuth с текущего адреса предпросмотра, добавьте указанный выше Callback URI в Google Cloud Console → Credentials.
            </div>
          )}

          <div className="pt-1 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-slate-500 dark:text-slate-400">
              Доступ по умолчанию: <strong className="text-slate-800 dark:text-slate-200">{settings.youtube_default_privacy}</strong>
            </span>
            <div className="flex items-center gap-2">
              {oauthInfo?.oauth_connected && (
                <button
                  type="button"
                  disabled={disconnecting}
                  onClick={handleDisconnect}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-red-700 dark:text-red-300 border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/50 hover:bg-red-100 rounded-md cursor-pointer disabled:opacity-50"
                >
                  <Unplug className="w-3.5 h-3.5" />
                  <span>Отключить</span>
                </button>
              )}
              <button
                type="button"
                disabled={connecting || !oauthInfo?.client_configured}
                onClick={handleConnectOAuth}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-violet-700 hover:bg-violet-800 rounded-md cursor-pointer disabled:opacity-50"
              >
                <Link2 className="w-3.5 h-3.5" />
                <span>
                  {connecting
                    ? 'Ожидание Google...'
                    : oauthInfo?.oauth_connected
                    ? 'Переподключить YouTube'
                    : 'Подключить YouTube (OAuth 2.0)'}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">История и очередь загрузок (UploadJob)</h2>
          <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">Задач: {jobs.length}</span>
        </div>

        {loading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3].map((i) => (
              <div key={i} className="h-10 bg-slate-100 dark:bg-slate-800 rounded animate-pulse" />
            ))}
          </div>
        ) : jobs.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500 dark:text-slate-400">
            Очередь загрузок пока пуста.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-4 whitespace-nowrap">ID</th>
                  <th className="py-2.5 px-4">Видео</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">YouTube-канал</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Статус</th>
                  <th className="py-2.5 px-4 text-right whitespace-nowrap">Квота</th>
                  <th className="py-2.5 px-4 text-right whitespace-nowrap">Повторы</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Запланировано / Завершено</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-sm">
                {jobs.map((job) => {
                  const meta = UPLOAD_STATUS_META[job.status];
                  return (
                    <tr key={job.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                      <td className="py-2.5 px-4 font-mono text-xs text-slate-500 dark:text-slate-400 tabular-nums">#{job.id}</td>
                      <td className="py-2.5 px-4 text-slate-900 dark:text-slate-100 font-medium max-w-sm truncate">
                        {job.video_title || `Video #${job.video_id}`}
                      </td>
                      <td className="py-2.5 px-4 font-mono text-xs text-slate-600 dark:text-slate-400">{job.youtube_channel_id}</td>
                      <td className={`py-2.5 px-4 text-xs font-medium whitespace-nowrap ${meta.toneClass}`}>
                        {meta.label}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono text-xs text-slate-700 dark:text-slate-300 tabular-nums">
                        {job.quota_consumed}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono text-xs text-slate-600 dark:text-slate-400 tabular-nums">
                        {job.retry_count}
                      </td>
                      <td className="py-2.5 px-4 font-mono text-xs text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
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
