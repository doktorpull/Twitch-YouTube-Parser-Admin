import type { VideoStatus, UploadJobStatus, YouTubePrivacy } from '../types.ts';

export function formatDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return '0:00';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 МБ';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(2)} ГБ`;
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(0)} МБ`;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function getDaysUntil(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const diff = new Date(iso).getTime() - Date.now();
  return Math.ceil(diff / 86_400_000);
}

export const VIDEO_STATUS_META: Record<
  VideoStatus,
  { label: string; toneClass: string }
> = {
  discovered: { label: 'Обнаружено', toneClass: 'text-slate-600' },
  downloading: { label: 'Скачивается', toneClass: 'text-amber-700' },
  downloaded: { label: 'Скачано', toneClass: 'text-slate-700' },
  ai_processing: { label: 'AI-обработка', toneClass: 'text-violet-700' },
  ready_to_upload: { label: 'Готово к загрузке', toneClass: 'text-violet-700' },
  uploading: { label: 'Загружается', toneClass: 'text-amber-700' },
  published: { label: 'Опубликовано', toneClass: 'text-emerald-700' },
  error: { label: 'Ошибка', toneClass: 'text-red-700' },
};

export const UPLOAD_STATUS_META: Record<
  UploadJobStatus,
  { label: string; toneClass: string }
> = {
  queued: { label: 'В очереди', toneClass: 'text-slate-600' },
  uploading: { label: 'Загрузка', toneClass: 'text-amber-700' },
  completed: { label: 'Загружено', toneClass: 'text-emerald-700' },
  failed: { label: 'Сбой', toneClass: 'text-red-700' },
  quota_paused: { label: 'Пауза по квоте', toneClass: 'text-amber-700' },
};

export const PRIVACY_LABEL: Record<YouTubePrivacy, string> = {
  unlisted: 'По ссылке (Unlisted)',
  private: 'Приватное (Private)',
  public: 'Открытое (Public)',
};
