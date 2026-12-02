import { useEffect, useState, type FormEvent } from 'react';
import { Save, Shield, Trash2 } from 'lucide-react';
import type { AppSettings, AuthStatus, DownloadQuality, YouTubePrivacy } from '../types.ts';

interface SettingsViewProps {
  settings: AppSettings;
  authStatus: AuthStatus;
  onSave: (next: Partial<AppSettings>) => Promise<void>;
  onClearTemporary: () => Promise<void>;
}

export function SettingsView({ settings, authStatus, onSave, onClearTemporary }: SettingsViewProps) {
  const [form, setForm] = useState<AppSettings>(settings);
  const [saving, setSaving] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);

  useEffect(() => {
    setForm(settings);
  }, [settings]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      await onSave(form);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="max-w-3xl space-y-6">
      <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
        <div>
          <h2 className="text-base font-semibold text-slate-900">AI-модуль и нарезка (опционально)</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            По умолчанию выключен. Можно переопределить индивидуально в настройках каждого канала Twitch.
          </p>
        </div>

        <label className="flex items-start gap-3 p-3.5 bg-slate-50 border border-slate-200 rounded-lg cursor-pointer">
          <input
            type="checkbox"
            checked={form.ai_clipping_enabled}
            onChange={(e) => setForm({ ...form, ai_clipping_enabled: e.target.checked })}
            className="mt-0.5 rounded border-slate-300 text-violet-700 focus:ring-violet-600"
          />
          <div>
            <div className="text-sm font-medium text-slate-900">Включить AI-обработку (Gemini + FFmpeg хайлайты)</div>
            <div className="text-xs text-slate-600 mt-0.5">
              Генерирует заголовки, описания, теги для YouTube и таймкоды хайлайтов для нарезки. В Docker соответствует профилю <code className="font-mono">--profile ai</code>.
            </div>
          </div>
        </label>
      </div>

      <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
        <h2 className="text-base font-semibold text-slate-900">Параметры загрузки и хранения</h2>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Интервал опроса каналов по умолчанию (мин)
            </label>
            <input
              type="number"
              min={5}
              max={1440}
              value={form.poll_interval_default}
              onChange={(e) => setForm({ ...form, poll_interval_default: Number(e.target.value) })}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-600"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Автоочистка локальных файлов (дней)
            </label>
            <input
              type="number"
              min={1}
              max={365}
              value={form.retention_days}
              onChange={(e) => setForm({ ...form, retention_days: Number(e.target.value) })}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-600"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Максимум загрузок на YouTube в сутки
            </label>
            <input
              type="number"
              min={1}
              max={50}
              value={form.max_uploads_per_day}
              onChange={(e) => setForm({ ...form, max_uploads_per_day: Number(e.target.value) })}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-600"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Статус публикации на YouTube по умолчанию
            </label>
            <select
              value={form.youtube_default_privacy}
              onChange={(e) =>
                setForm({ ...form, youtube_default_privacy: e.target.value as YouTubePrivacy })
              }
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-600"
            >
              <option value="unlisted">Доступ по ссылке (Unlisted)</option>
              <option value="private">Приватное (Private)</option>
              <option value="public">Открытое (Public)</option>
            </select>
          </div>
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">
            Качество видео при скачивании с Twitch (yt-dlp)
          </label>
          <select
            value={form.download_quality || 'best'}
            onChange={(e) => setForm({ ...form, download_quality: e.target.value as DownloadQuality })}
            className="w-full sm:w-96 px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-600"
          >
            <option value="best">Максимальное (Source / лучшее доступное, обычно 1080p60)</option>
            <option value="1080p">До 1080p (Full HD)</option>
            <option value="720p">До 720p (HD — экономия места и быстрая загрузка)</option>
            <option value="480p">До 480p (SD — компактный размер)</option>
            <option value="360p">До 360p (Минимальный размер)</option>
          </select>
          <p className="text-xs text-slate-500 mt-1">
            По умолчанию «Максимальное» скачивает исходный поток стрима (~2.5–3.5 ГБ за час при 1080p60). Выбор «До 720p» снижает объём примерно в 2 раза.
          </p>
        </div>

        <div className="pt-2 border-t border-slate-100 space-y-3">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Бэкенд хранения файлов</label>
            <select
              value={form.storage_backend}
              onChange={(e) => setForm({ ...form, storage_backend: e.target.value as 'local' | 's3' })}
              className="w-full sm:w-64 px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-600"
            >
              <option value="local">Локальный Docker Volume (/data/videos)</option>
              <option value="s3">S3-совместимое хранилище</option>
            </select>
          </div>

          {form.storage_backend === 's3' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">S3 Bucket</label>
                <input
                  type="text"
                  value={form.s3_bucket}
                  onChange={(e) => setForm({ ...form, s3_bucket: e.target.value })}
                  placeholder="igrovoikompas-vods"
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">S3 Endpoint URL</label>
                <input
                  type="url"
                  value={form.s3_endpoint}
                  onChange={(e) => setForm({ ...form, s3_endpoint: e.target.value })}
                  placeholder="https://storage.yandexcloud.net"
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
                />
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
          <Shield className="w-4 h-4 text-slate-500" />
          <span>Авторизация админки (серверный файл секретов)</span>
        </div>
        <p className="text-xs text-slate-600 leading-relaxed">
          Текущий источник учётных данных: <code className="font-mono text-slate-900">{authStatus.source}</code>.
          На продакшн-сервере логин и пароль администратора хранятся в закрытом файле{' '}
          <code className="font-mono text-slate-900">./secrets/admin.env</code> с правами <code className="font-mono">0600</code>{' '}
          (вне директории статики и заблокированы правилами Nginx).
        </p>
      </div>

      <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-3">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
          <Trash2 className="w-4 h-4 text-slate-500" />
          <span>Очистка таблиц и временных данных</span>
        </div>
        <p className="text-xs text-slate-600 leading-relaxed">
          Удаляет записи видео, историю загрузок на YouTube, кэш <code className="font-mono">download_archive</code>,
          журнал событий и временные файлы на диске (активные загрузки, каналы Twitch, настройки и OAuth YouTube сохраняются).
        </p>
        {!confirmClear ? (
          <button
            type="button"
            onClick={() => setConfirmClear(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-red-700 bg-red-50 border border-red-200 hover:bg-red-100 rounded-lg cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Очистить таблицы и временные файлы</span>
          </button>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={clearing}
              onClick={async () => {
                setClearing(true);
                try {
                  await onClearTemporary();
                  setConfirmClear(false);
                } finally {
                  setClearing(false);
                }
              }}
              className="px-3.5 py-2 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg cursor-pointer disabled:opacity-50"
            >
              {clearing ? 'Очистка...' : 'Подтвердить полную очистку'}
            </button>
            <button
              type="button"
              onClick={() => setConfirmClear(false)}
              className="px-3.5 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg cursor-pointer"
            >
              Отмена
            </button>
          </div>
        )}
      </div>

      <div className="flex justify-end">
        <button
          type="submit"
          disabled={saving}
          className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-medium text-white bg-violet-700 hover:bg-violet-800 rounded-lg cursor-pointer disabled:opacity-50"
        >
          <Save className="w-4 h-4" />
          <span>{saving ? 'Сохранение...' : 'Сохранить настройки'}</span>
        </button>
      </div>
    </form>
  );
}
