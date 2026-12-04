import { useState, type FormEvent } from 'react';
import { ExternalLink, Pause, Play, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { formatDateTime } from '../lib/format.ts';
import type { AppSettings, Channel } from '../types.ts';

interface ChannelsViewProps {
  channels: Channel[];
  settings: AppSettings;
  loading: boolean;
  onCreateChannel: (data: {
    twitch_url: string;
    name?: string;
    poll_interval_minutes: number;
    auto_upload: boolean;
    ai_clipping_enabled: boolean | null;
  }) => Promise<void>;
  onUpdateChannel: (id: number, data: Partial<Channel>) => Promise<void>;
  onDeleteChannel: (id: number) => Promise<void>;
  onPollChannel: (id: number) => Promise<void>;
}

export function ChannelsView({
  channels,
  settings,
  loading,
  onCreateChannel,
  onUpdateChannel,
  onDeleteChannel,
  onPollChannel,
}: ChannelsViewProps) {
  const [modalOpen, setModalOpen] = useState(false);
  const [twitchUrl, setTwitchUrl] = useState('');
  const [name, setName] = useState('');
  const [pollInterval, setPollInterval] = useState(settings.poll_interval_default || 15);
  const [autoUpload, setAutoUpload] = useState(true);
  const [aiMode, setAiMode] = useState<'inherit' | 'on' | 'off'>('inherit');
  const [submitting, setSubmitting] = useState(false);
  const [pollingId, setPollingId] = useState<number | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  async function handleAdd(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    setSubmitting(true);
    try {
      await onCreateChannel({
        twitch_url: twitchUrl,
        name: name.trim() || undefined,
        poll_interval_minutes: pollInterval,
        auto_upload: autoUpload,
        ai_clipping_enabled: aiMode === 'inherit' ? null : aiMode === 'on',
      });
      setTwitchUrl('');
      setName('');
      setAiMode('inherit');
      setModalOpen(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Ошибка добавления канала.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handlePoll(id: number) {
    setPollingId(id);
    try {
      await onPollChannel(id);
    } finally {
      setPollingId(null);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Отслеживаемые каналы Twitch</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Polling через yt-dlp --flat-playlist без использования Twitch Helix API
          </p>
        </div>
        <button
          type="button"
          onClick={() => setModalOpen(true)}
          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-violet-700 hover:bg-violet-800 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
        >
          <Plus className="w-4 h-4" />
          <span>Добавить канал</span>
        </button>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        {loading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3].map((i) => (
              <div key={i} className="h-10 bg-slate-100 dark:bg-slate-800 rounded animate-pulse" />
            ))}
          </div>
        ) : channels.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-sm text-slate-600 dark:text-slate-400 mb-3">Каналы Twitch ещё не добавлены.</p>
            <button
              type="button"
              onClick={() => setModalOpen(true)}
              className="px-4 py-2 text-xs font-medium text-white bg-violet-700 hover:bg-violet-800 rounded-lg cursor-pointer"
            >
              Добавить первый канал
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-4 whitespace-nowrap">Канал</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Интервал</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Автозагрузка</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">AI-нарезка</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Последний опрос</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Состояние</th>
                  <th className="py-2.5 px-4 text-right whitespace-nowrap">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-sm">
                {channels.map((ch) => {
                  const aiDisplay =
                    ch.ai_clipping_enabled === null
                      ? `По умолч. (${settings.ai_clipping_enabled ? 'Вкл' : 'Выкл'})`
                      : ch.ai_clipping_enabled
                      ? 'Включена'
                      : 'Выключена';

                  return (
                    <tr key={ch.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                      <td className="py-3 px-4">
                        <div className="font-medium text-slate-900 dark:text-slate-100">{ch.name}</div>
                        <a
                          href={ch.twitch_url}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-xs text-slate-500 dark:text-slate-400 hover:text-violet-700 dark:hover:text-violet-400 font-mono"
                        >
                          <span>{ch.twitch_url.replace('https://www.', '')}</span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      </td>
                      <td className="py-3 px-4 font-mono text-xs text-slate-700 dark:text-slate-300 tabular-nums whitespace-nowrap">
                        {ch.poll_interval_minutes} мин
                      </td>
                      <td className="py-3 px-4 text-xs whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => onUpdateChannel(ch.id, { auto_upload: !ch.auto_upload })}
                          className={`font-medium cursor-pointer hover:underline ${
                            ch.auto_upload ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          {ch.auto_upload ? 'Вкл (Unlisted)' : 'Вручную'}
                        </button>
                      </td>
                      <td className="py-3 px-4 text-xs whitespace-nowrap">
                        <select
                          aria-label={`AI-нарезка для ${ch.name}`}
                          value={
                            ch.ai_clipping_enabled === null
                              ? 'inherit'
                              : ch.ai_clipping_enabled
                              ? 'on'
                              : 'off'
                          }
                          onChange={(e) => {
                            const v = e.target.value;
                            onUpdateChannel(ch.id, {
                              ai_clipping_enabled: v === 'inherit' ? null : v === 'on',
                            });
                          }}
                          className="px-2 py-1 text-xs bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-violet-600"
                        >
                          <option value="inherit">{aiDisplay}</option>
                          <option value="on">Всегда Вкл</option>
                          <option value="off">Всегда Выкл</option>
                        </select>
                      </td>
                      <td className="py-3 px-4 font-mono text-xs text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
                        {formatDateTime(ch.last_polled_at)}
                      </td>
                      <td className="py-3 px-4 text-xs font-medium whitespace-nowrap">
                        <span className={ch.is_active ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'}>
                          {ch.is_active ? 'Активен' : 'На паузе'}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handlePoll(ch.id)}
                            disabled={pollingId === ch.id}
                            title="Проверить новые VOD сейчас"
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-md cursor-pointer disabled:opacity-50"
                          >
                            <RefreshCw className={`w-3.5 h-3.5 ${pollingId === ch.id ? 'animate-spin' : ''}`} />
                            <span>Опрос</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => onUpdateChannel(ch.id, { is_active: !ch.is_active })}
                            title={ch.is_active ? 'Поставить на паузу' : 'Возобновить'}
                            className="p-1.5 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-md cursor-pointer"
                          >
                            {ch.is_active ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                          </button>
                          <button
                            type="button"
                            onClick={() => onDeleteChannel(ch.id)}
                            title="Удалить канал"
                            className="p-1.5 text-red-600 dark:text-red-400 hover:text-red-700 dark:hover:text-red-300 border border-slate-200 dark:border-slate-700 rounded-md cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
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

      {modalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/40 flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 text-slate-900 dark:text-slate-100">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">Добавить канал Twitch</h3>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleAdd} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">URL канала Twitch</label>
                <input
                  type="url"
                  required
                  value={twitchUrl}
                  onChange={(e) => setTwitchUrl(e.target.value)}
                  placeholder="https://www.twitch.tv/igrovoikompas_live"
                  className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-600 placeholder:text-slate-400"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Название (опция)</label>
                  <input
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Из URL"
                    className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-600 placeholder:text-slate-400"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Интервал опроса (мин)</label>
                  <input
                    type="number"
                    min={5}
                    max={1440}
                    value={pollInterval}
                    onChange={(e) => setPollInterval(Number(e.target.value))}
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-600"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">AI-нарезка для канала</label>
                <select
                  value={aiMode}
                  onChange={(e) => setAiMode(e.target.value as 'inherit' | 'on' | 'off')}
                  className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-600"
                >
                  <option value="inherit">По глобальной настройке ({settings.ai_clipping_enabled ? 'Вкл' : 'Выкл'})</option>
                  <option value="on">Включить для канала</option>
                  <option value="off">Выключить для канала</option>
                </select>
              </div>

              <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoUpload}
                  onChange={(e) => setAutoUpload(e.target.checked)}
                  className="rounded border-slate-300 dark:border-slate-700 text-violet-700 focus:ring-violet-600"
                />
                <span>Автоматически загружать на YouTube (Unlisted)</span>
              </label>

              {formError && (
                <div className="p-2.5 text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded-lg">
                  {formError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Отмена
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 text-xs font-medium text-white bg-violet-700 hover:bg-violet-800 rounded-lg disabled:opacity-50 cursor-pointer"
                >
                  {submitting ? 'Сохранение...' : 'Добавить'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
