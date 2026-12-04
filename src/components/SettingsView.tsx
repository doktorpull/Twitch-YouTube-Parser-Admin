import { useEffect, useState, type FormEvent } from 'react';
import { CheckCircle2, Cloud, Save, Shield, Trash2, AlertCircle } from 'lucide-react';
import { api } from '../lib/api.ts';
import type { AppSettings, AuthStatus, DownloadQuality, S3TestResult, YouTubePrivacy } from '../types.ts';

interface SettingsViewProps {
  settings: AppSettings;
  authStatus: AuthStatus;
  onSave: (next: Partial<AppSettings>) => Promise<void>;
  onClearTemporary: () => Promise<void>;
}

export function SettingsView({ settings, authStatus, onSave, onClearTemporary }: SettingsViewProps) {
  const [form, setForm] = useState<AppSettings>(settings);
  const [saving, setSaving] = useState(false);
  const [testingS3, setTestingS3] = useState(false);
  const [s3TestResult, setS3TestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [testingFtp, setTestingFtp] = useState(false);
  const [ftpTestResult, setFtpTestResult] = useState<{ ok: boolean; text: string } | null>(null);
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
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-6 space-y-5">
        <div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">AI-модуль и нарезка (опционально)</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            По умолчанию выключен. Можно переопределить индивидуально в настройках каждого канала Twitch.
          </p>
        </div>

        <label className="flex items-start gap-3 p-3.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg cursor-pointer">
          <input
            type="checkbox"
            checked={form.ai_clipping_enabled}
            onChange={(e) => setForm({ ...form, ai_clipping_enabled: e.target.checked })}
            className="mt-0.5 rounded border-slate-300 dark:border-slate-600 text-violet-700 dark:text-violet-500 focus:ring-violet-600"
          />
          <div>
            <div className="text-sm font-medium text-slate-900 dark:text-slate-100">Включить AI-обработку (Gemini + FFmpeg хайлайты)</div>
            <div className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
              Генерирует заголовки, описания, теги для YouTube и таймкоды хайлайтов для нарезки. В Docker соответствует профилю <code className="font-mono text-slate-800 dark:text-slate-200">--profile ai</code>.
            </div>
          </div>
        </label>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-6 space-y-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Автоматизация очереди (YouTube и очистка)</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            По умолчанию оба режима выключены. Их также можно включать или выключать отдельно для каждого видео при добавлении ссылки.
          </p>
        </div>

        <label className="flex items-start gap-3 p-3.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg cursor-pointer">
          <input
            type="checkbox"
            checked={Boolean(form.auto_upload_enabled)}
            onChange={(e) => setForm({ ...form, auto_upload_enabled: e.target.checked })}
            className="mt-0.5 rounded border-slate-300 dark:border-slate-600 text-violet-700 dark:text-violet-500 focus:ring-violet-600"
          />
          <div>
            <div className="text-sm font-medium text-slate-900 dark:text-slate-100">Автоматическая загрузка видео на YouTube</div>
            <div className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
              Сразу после скачивания видео система автоматически отправляет его на YouTube. Если дневная квота YouTube Data API v3 исчерпана, загрузка автоматически приостанавливается.
            </div>
          </div>
        </label>

        <label className="flex items-start gap-3 p-3.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg cursor-pointer">
          <input
            type="checkbox"
            checked={Boolean(form.split_long_videos_enabled)}
            onChange={(e) => setForm({ ...form, split_long_videos_enabled: e.target.checked })}
            className="mt-0.5 rounded border-slate-300 dark:border-slate-600 text-violet-700 dark:text-violet-500 focus:ring-violet-600"
          />
          <div>
            <div className="text-sm font-medium text-slate-900 dark:text-slate-100">Разделять ролики более 12 часов</div>
            <div className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
              При включении этой настройки ролики длительностью более 12 часов при добавлении в очередь будут автоматически разделены на части (1-я часть: 10 часов, 2-я часть: оставшееся время), и обе части будут последовательно выгружены на YouTube.
            </div>
          </div>
        </label>

        <label className="flex items-start gap-3 p-3.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg cursor-pointer">
          <input
            type="checkbox"
            checked={Boolean(form.auto_delete_after_upload)}
            onChange={(e) => setForm({ ...form, auto_delete_after_upload: e.target.checked })}
            className="mt-0.5 rounded border-slate-300 dark:border-slate-600 text-violet-700 dark:text-violet-500 focus:ring-violet-600"
          />
          <div>
            <div className="text-sm font-medium text-slate-900 dark:text-slate-100">Автоматическое удаление скачанного файла</div>
            <div className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
              После успешной загрузки видео на YouTube файл сразу удаляется с диска (или из S3). Если в очереди несколько видео со включёнными автозагрузкой и автоудалением, они обрабатываются строго по очереди: скачивание следующего начинается только после освобождения места.
            </div>
          </div>
        </label>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-6 space-y-4">
        <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Параметры загрузки и хранения</h2>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Интервал опроса каналов по умолчанию (мин)
            </label>
            <input
              type="number"
              min={5}
              max={1440}
              value={form.poll_interval_default}
              onChange={(e) => setForm({ ...form, poll_interval_default: Number(e.target.value) })}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-600"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Автоочистка локальных файлов (дней)
            </label>
            <input
              type="number"
              min={1}
              max={365}
              value={form.retention_days}
              onChange={(e) => setForm({ ...form, retention_days: Number(e.target.value) })}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-600"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Максимум загрузок на YouTube в сутки
            </label>
            <input
              type="number"
              min={1}
              max={50}
              value={form.max_uploads_per_day}
              onChange={(e) => setForm({ ...form, max_uploads_per_day: Number(e.target.value) })}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-600"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Статус публикации на YouTube по умолчанию
            </label>
            <select
              value={form.youtube_default_privacy}
              onChange={(e) =>
                setForm({ ...form, youtube_default_privacy: e.target.value as YouTubePrivacy })
              }
              className="w-full px-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-600"
            >
              <option value="unlisted">Доступ по ссылке (Unlisted)</option>
              <option value="private">Приватное (Private)</option>
              <option value="public">Открытое (Public)</option>
            </select>
          </div>
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
            Качество видео при скачивании с Twitch (yt-dlp)
          </label>
          <select
            value={form.download_quality || 'best'}
            onChange={(e) => setForm({ ...form, download_quality: e.target.value as DownloadQuality })}
            className="w-full sm:w-96 px-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-600"
          >
            <option value="best">Максимальное (Source / лучшее доступное, обычно 1080p60)</option>
            <option value="1080p">До 1080p (Full HD)</option>
            <option value="720p">До 720p (HD — экономия места и быстрая загрузка)</option>
            <option value="480p">До 480p (SD — компактный размер)</option>
            <option value="360p">До 360p (Минимальный размер)</option>
          </select>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            По умолчанию «Максимальное» скачивает исходный поток стрима (~2.5–3.5 ГБ за час при 1080p60). Выбор «До 720p» снижает объём примерно в 2 раза.
          </p>
        </div>

        <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-3">
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Бэкенд хранения файлов</label>
            <select
              value={form.storage_backend}
              onChange={(e) => setForm({ ...form, storage_backend: e.target.value as 'local' | 's3' | 'ftp' })}
              className="w-full sm:w-96 px-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-600"
            >
              <option value="local">Локальный Docker Volume (/data/videos)</option>
              <option value="s3">S3-совместимое хранилище</option>
              <option value="ftp">FTP / FTPS сервер (хостинг до 200 ГБ)</option>
            </select>
          </div>

          {form.storage_backend === 'ftp' && (
            <div className="p-4 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">FTP Host (адрес сервера)</label>
                  <input
                    type="text"
                    value={form.ftp_host}
                    onChange={(e) => setForm({ ...form, ftp_host: e.target.value })}
                    placeholder="ftp.myhosting.com или 192.168.1.50"
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">FTP Port</label>
                  <input
                    type="number"
                    value={form.ftp_port || 21}
                    onChange={(e) => setForm({ ...form, ftp_port: Number(e.target.value) })}
                    placeholder="21"
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">FTP Username (пользователь)</label>
                  <input
                    type="text"
                    value={form.ftp_user}
                    onChange={(e) => setForm({ ...form, ftp_user: e.target.value })}
                    placeholder="u12345_twitch"
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">FTP Password (пароль)</label>
                  <input
                    type="password"
                    value={form.ftp_password}
                    onChange={(e) => setForm({ ...form, ftp_password: e.target.value })}
                    placeholder={settings.ftp_password_masked || '••••••••'}
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Директория на сервере</label>
                  <input
                    type="text"
                    value={form.ftp_remote_dir || '/twitch_videos'}
                    onChange={(e) => setForm({ ...form, ftp_remote_dir: e.target.value })}
                    placeholder="/twitch_videos"
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>

              <div className="space-y-2.5">
                <label className="flex items-start gap-2 text-xs text-slate-800 dark:text-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.ftp_direct_stream ?? true}
                    onChange={(e) => setForm({ ...form, ftp_direct_stream: e.target.checked })}
                    className="mt-0.5 rounded border-slate-300 dark:border-slate-600 text-violet-700 dark:text-violet-500 focus:ring-violet-600"
                  />
                  <span>
                    <span className="font-medium">Скачивать напрямую на FTP-сервер (потоково, не занимать диск VPS)</span>
                    <span className="block text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">
                      Видеопоток с Twitch транслируется через <code className="font-mono">ffmpeg</code> сразу на FTP-хостинг (0 байт на диске VPS), а публикация на YouTube также идёт напрямую потоком с FTP.
                    </span>
                  </span>
                </label>

                <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.ftp_secure ?? false}
                    onChange={(e) => setForm({ ...form, ftp_secure: e.target.checked })}
                    className="rounded border-slate-300 dark:border-slate-600 text-violet-700 dark:text-violet-500 focus:ring-violet-600"
                  />
                  <span>Использовать FTP через TLS (FTPS)</span>
                </label>
              </div>

              <div className="p-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-xs space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                    {settings.ftp_credentials_configured || form.ftp_host ? (
                      <>
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                        <span>FTP настроен для подключения к {form.ftp_host || 'серверу'}</span>
                      </>
                    ) : (
                      <>
                        <AlertCircle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                        <span>FTP-параметры не заполнены</span>
                      </>
                    )}
                  </span>

                  <button
                    type="button"
                    disabled={testingFtp || !form.ftp_host.trim() || !form.ftp_user.trim()}
                    onClick={async () => {
                      setTestingFtp(true);
                      setFtpTestResult(null);
                      try {
                        const res = await api.testFtpConnection({
                          ftp_host: form.ftp_host,
                          ftp_port: form.ftp_port || 21,
                          ftp_user: form.ftp_user,
                          ftp_password: form.ftp_password,
                          ftp_secure: form.ftp_secure ?? false,
                          ftp_remote_dir: form.ftp_remote_dir || '/twitch_videos',
                        });
                        setFtpTestResult({ ok: true, text: res.message });
                      } catch (err) {
                        setFtpTestResult({
                          ok: false,
                          text: err instanceof Error ? err.message : 'Не удалось подключиться к FTP.',
                        });
                      } finally {
                        setTestingFtp(false);
                      }
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-violet-700 dark:text-violet-300 bg-violet-50 dark:bg-violet-950/60 border border-violet-200 dark:border-violet-900 hover:bg-violet-100 dark:hover:bg-violet-900 rounded-md cursor-pointer disabled:opacity-50"
                  >
                    <Cloud className="w-3.5 h-3.5" />
                    <span>{testingFtp ? 'Проверка...' : 'Проверить подключение по FTP'}</span>
                  </button>
                </div>

                <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                  Оптимально для хостинга с 200 ГБ: при включённой потоковой записи место на VPS вообще не расходуется (проверка свободного места на VPS отключается). Если галочку снять, файл сначала скачается на диск VPS, затем выгрузится на FTP и удалится с VPS.
                </p>

                {ftpTestResult && (
                  <div
                    className={`p-2.5 rounded border text-xs ${
                      ftpTestResult.ok
                        ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-900 text-emerald-800 dark:text-emerald-200'
                        : 'bg-red-50 dark:bg-red-950/50 border-red-200 dark:border-red-900 text-red-800 dark:text-red-200'
                    }`}
                  >
                    {ftpTestResult.text}
                  </div>
                )}
              </div>
            </div>
          )}

          {form.storage_backend === 's3' && (
            <div className="p-4 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">S3 Bucket</label>
                  <input
                    type="text"
                    value={form.s3_bucket}
                    onChange={(e) => setForm({ ...form, s3_bucket: e.target.value })}
                    placeholder="igrovoikompas-vods"
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">S3 Endpoint URL</label>
                  <input
                    type="url"
                    value={form.s3_endpoint}
                    onChange={(e) => setForm({ ...form, s3_endpoint: e.target.value })}
                    placeholder="https://storage.yandexcloud.net"
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">S3 Region</label>
                  <input
                    type="text"
                    value={form.s3_region || 'ru-central1'}
                    onChange={(e) => setForm({ ...form, s3_region: e.target.value })}
                    placeholder="ru-central1"
                    className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div className="flex items-end pb-1.5">
                  <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={form.s3_force_path_style ?? true}
                      onChange={(e) => setForm({ ...form, s3_force_path_style: e.target.checked })}
                      className="rounded border-slate-300 dark:border-slate-600 text-violet-700 dark:text-violet-500 focus:ring-violet-600"
                    />
                    <span>Path-Style URLs (для Timeweb / Selectel / MinIO / Yandex)</span>
                  </label>
                </div>
              </div>

              <div className="p-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-xs space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                    {settings.s3_credentials_configured ? (
                      <>
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                        <span>Ключи S3 подключены на сервере ({settings.s3_access_key_masked})</span>
                      </>
                    ) : (
                      <>
                        <AlertCircle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                        <span>Ключи S3_ACCESS_KEY и S3_SECRET_KEY не заданы на сервере</span>
                      </>
                    )}
                  </span>

                  <button
                    type="button"
                    disabled={testingS3 || !form.s3_bucket.trim() || !form.s3_endpoint.trim()}
                    onClick={async () => {
                      setTestingS3(true);
                      setS3TestResult(null);
                      try {
                        const res: S3TestResult = await api.testS3Connection({
                          s3_bucket: form.s3_bucket,
                          s3_endpoint: form.s3_endpoint,
                          s3_region: form.s3_region || 'ru-central1',
                          s3_force_path_style: form.s3_force_path_style ?? true,
                        });
                        setS3TestResult({ ok: true, text: res.message });
                      } catch (err) {
                        setS3TestResult({
                          ok: false,
                          text: err instanceof Error ? err.message : 'Не удалось подключиться к S3.',
                        });
                      } finally {
                        setTestingS3(false);
                      }
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-violet-700 dark:text-violet-300 bg-violet-50 dark:bg-violet-950/60 border border-violet-200 dark:border-violet-900 hover:bg-violet-100 dark:hover:bg-violet-900 rounded-md cursor-pointer disabled:opacity-50"
                  >
                    <Cloud className="w-3.5 h-3.5" />
                    <span>{testingS3 ? 'Проверка...' : 'Проверить подключение к S3'}</span>
                  </button>
                </div>

                <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                  Секретные ключи задаются только на сервере в <code className="font-mono text-slate-800 dark:text-slate-200">.env</code> (переменные{' '}
                  <code className="font-mono text-slate-800 dark:text-slate-200">S3_ACCESS_KEY</code> и{' '}
                  <code className="font-mono text-slate-800 dark:text-slate-200">S3_SECRET_KEY</code>). После скачивания через{' '}
                  <code className="font-mono">yt-dlp</code> ролик автоматически переносится в бакет S3 и удаляется с диска сервера, а предпросмотр и публикация на YouTube идут напрямую с S3.
                </p>

                {s3TestResult && (
                  <div
                    className={`p-2.5 rounded border text-xs ${
                      s3TestResult.ok
                        ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-900 text-emerald-800 dark:text-emerald-200'
                        : 'bg-red-50 dark:bg-red-950/50 border-red-200 dark:border-red-900 text-red-800 dark:text-red-200'
                    }`}
                  >
                    {s3TestResult.text}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-6 space-y-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
          <Shield className="w-4 h-4 text-slate-500 dark:text-slate-400" />
          <span>Авторизация админки (серверный файл секретов)</span>
        </div>
        <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
          Текущий источник учётных данных: <code className="font-mono text-slate-900 dark:text-slate-100">{authStatus.source}</code>.
          На продакшн-сервере логин и пароль администратора хранятся в закрытом файле{' '}
          <code className="font-mono text-slate-900 dark:text-slate-100">./secrets/admin.env</code> с правами <code className="font-mono">0600</code>{' '}
          (вне директории статики и заблокированы правилами Nginx).
        </p>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-6 space-y-3">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
          <Trash2 className="w-4 h-4 text-slate-500 dark:text-slate-400" />
          <span>Очистка таблиц и временных данных</span>
        </div>
        <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
          Удаляет записи видео, историю загрузок на YouTube, кэш <code className="font-mono">download_archive</code>,
          журнал событий и временные файлы на диске (активные загрузки, каналы Twitch, настройки и OAuth YouTube сохраняются).
        </p>
        {!confirmClear ? (
          <button
            type="button"
            onClick={() => setConfirmClear(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 hover:bg-red-100 dark:hover:bg-red-900 rounded-lg cursor-pointer"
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
              className="px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700 rounded-lg cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800"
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
