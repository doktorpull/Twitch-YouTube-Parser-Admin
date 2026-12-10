import {
  addLog,
  db,
  deleteLocalVideoFile,
  getChannelById,
  getDashboardSummary,
  getSettings,
  getVideoById,
  listVideos,
  STORAGE_DIR,
} from './db.ts';
import { checkDiskSpaceForVideo, startRealDownloadJob } from './media.ts';
import { resolveSafeStoragePath } from './security.ts';
import { getYouTubeOAuthPublicInfo, uploadVideoToYouTubeReal } from './youtube.ts';
import type { AppSettings, DownloadQuality, Video } from '../src/types.ts';

export class InsufficientDiskError extends Error {
  freeBytes: number;
  requiredBytes: number;
  recommendedMinBytes: number;
  videoId: number;
  videoTitle: string;
  quality: DownloadQuality;

  constructor(params: {
    freeBytes: number;
    requiredBytes: number;
    recommendedMinBytes: number;
    videoId: number;
    videoTitle: string;
    quality: DownloadQuality;
  }) {
    super(
      `Недостаточно свободного места на диске сервера для скачивания «${params.videoTitle}» (${params.quality}).`
    );
    this.name = 'InsufficientDiskError';
    this.freeBytes = params.freeBytes;
    this.requiredBytes = params.requiredBytes;
    this.recommendedMinBytes = params.recommendedMinBytes;
    this.videoId = params.videoId;
    this.videoTitle = params.videoTitle;
    this.quality = params.quality;
  }
}

export class SequentialQueueBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SequentialQueueBusyError';
  }
}

export function resolveEffectiveAutoUpload(video: Video, settings: AppSettings): boolean {
  if (video.auto_upload !== null && video.auto_upload !== undefined) {
    return Boolean(video.auto_upload);
  }
  return Boolean(settings.auto_upload_enabled);
}

export function resolveEffectiveAutoDelete(video: Video, settings: AppSettings): boolean {
  if (video.auto_delete !== null && video.auto_delete !== undefined) {
    return Boolean(video.auto_delete);
  }
  return Boolean(settings.auto_delete_after_upload);
}

export function isQuotaExhausted(settings: AppSettings): boolean {
  const summary = getDashboardSummary();
  return (
    summary.quota_used_today + 1600 > summary.quota_limit_daily ||
    summary.uploads_today >= settings.max_uploads_per_day
  );
}

function hasActivePipelineTransfer(): boolean {
  const row = db
    .prepare("SELECT COUNT(*) AS cnt FROM videos WHERE status IN ('downloading', 'uploading')")
    .get() as { cnt: number };
  return Number(row?.cnt || 0) > 0;
}

function hasActiveYouTubeUpload(): boolean {
  const row = db
    .prepare("SELECT COUNT(*) AS cnt FROM videos WHERE status = 'uploading'")
    .get() as { cnt: number };
  return Number(row?.cnt || 0) > 0;
}

function isQuotaErrorFromYouTube(message: string): boolean {
  const low = message.toLowerCase();
  return (
    low.includes('quotaexceeded') ||
    low.includes('uploadlimitexceeded') ||
    low.includes('dailylimitexceeded') ||
    low.includes('quota')
  );
}

export async function startDownloadWithChecks(videoId: number): Promise<Video | null> {
  const video = getVideoById(videoId);
  if (!video) return null;

  const settings = getSettings();
  const isSequentialItem =
    resolveEffectiveAutoUpload(video, settings) && resolveEffectiveAutoDelete(video, settings);

  if (isSequentialItem && hasActivePipelineTransfer()) {
    throw new SequentialQueueBusyError(
      'Сейчас уже выполняется скачивание или загрузка другого ролика. Это видео добавлено в поочерёдную очередь и запустится автоматически после освобождения места.'
    );
  }

  const diskCheck = await checkDiskSpaceForVideo(video);
  if (!diskCheck.ok) {
    throw new InsufficientDiskError({
      freeBytes: diskCheck.freeBytes,
      requiredBytes: diskCheck.requiredBytes,
      recommendedMinBytes: diskCheck.recommendedMinBytes,
      videoId: video.id,
      videoTitle: video.title,
      quality: diskCheck.quality,
    });
  }

  const channel = video.channel_id ? getChannelById(video.channel_id) : null;
  const aiEnabled =
    channel?.ai_clipping_enabled !== null && channel?.ai_clipping_enabled !== undefined
      ? channel.ai_clipping_enabled
      : settings.ai_clipping_enabled;

  startRealDownloadJob(video, aiEnabled, (finishedId) => {
    void handleDownloadCompleted(finishedId);
  });

  return getVideoById(videoId);
}

export async function handleDownloadCompleted(videoId: number): Promise<void> {
  const video = getVideoById(videoId);
  if (!video || video.status !== 'ready_to_upload') return;

  const settings = getSettings();
  if (!resolveEffectiveAutoUpload(video, settings)) {
    return;
  }

  await triggerYouTubeUpload(videoId, { isAuto: true });
}

export async function processNextReadyToUpload(): Promise<void> {
  if (hasActiveYouTubeUpload()) return;
  const settings = getSettings();
  if (isQuotaExhausted(settings)) return;

  const readyVideos = listVideos()
    .filter((v) => v.status === 'ready_to_upload' && !v.error_message && resolveEffectiveAutoUpload(v, settings))
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id);

  if (readyVideos.length > 0) {
    await triggerYouTubeUpload(readyVideos[0].id, { isAuto: true });
  }
}

export async function triggerYouTubeUpload(
  videoId: number,
  opts: { isAuto?: boolean } = {}
): Promise<{ started: boolean; quotaPaused?: boolean; error?: string }> {
  const video = getVideoById(videoId);
  if (!video) {
    return { started: false, error: 'Видео не найдено.' };
  }

  if (hasActiveYouTubeUpload()) {
    if (opts.isAuto) {
      addLog(
        'info',
        'worker-upload',
        `Видео ${video.twitch_video_id} готово и ожидает в очереди загрузки на YouTube после завершения текущей публикации.`
      );
      return { started: false };
    }
    return {
      started: false,
      error: 'Сейчас уже выполняется загрузка другого видео на YouTube. Дождитесь её завершения.',
    };
  }

  const settings = getSettings();
  const now = new Date();
  const nowStr = now.toISOString();
  const oauthInfo = getYouTubeOAuthPublicInfo();
  const targetChannelId = oauthInfo.channel_id || 'UC_igrovoikompas_vod';

  if (isQuotaExhausted(settings)) {
    const pauseMsg =
      'Квота YouTube Data API v3 исчерпана на сегодня. Автозагрузка приостановлена до обновления квоты.';
    db.prepare(
      `INSERT INTO upload_jobs (video_id, youtube_channel_id, status, quota_consumed, retry_count, error_message, scheduled_at, created_at)
       VALUES (?, ?, 'quota_paused', 0, 0, ?, ?, ?)`
    ).run(video.id, targetChannelId, pauseMsg, new Date(now.getTime() + 86_400_000).toISOString(), nowStr);
    db.prepare('UPDATE videos SET error_message = ?, updated_at = ? WHERE id = ?').run(pauseMsg, nowStr, video.id);
    addLog('warning', 'worker-upload', `${video.twitch_video_id}: ${pauseMsg}`);
    return { started: false, quotaPaused: true, error: pauseMsg };
  }

  if (!video.local_path) {
    const msg = 'Видеофайл не найден. Сначала скачайте видео через yt-dlp.';
    return { started: false, error: msg };
  }

  if (opts.isAuto && !oauthInfo.oauth_connected) {
    const msg = 'Автозагрузка на YouTube приостановлена: подключите YouTube-канал через OAuth 2.0.';
    db.prepare('UPDATE videos SET error_message = ?, updated_at = ? WHERE id = ?').run(msg, nowStr, video.id);
    addLog('warning', 'worker-upload', `${video.twitch_video_id}: ${msg}`);
    return { started: false, error: msg };
  }

  const resolved =
    video.storage_driver === 's3' || video.storage_driver === 'ftp'
      ? null
      : resolveSafeStoragePath(STORAGE_DIR, video.local_path);

  db.prepare(`UPDATE videos SET status = 'uploading', error_message = NULL, updated_at = ? WHERE id = ?`).run(
    nowStr,
    video.id
  );
  addLog(
    'info',
    'worker-upload',
    `Начата ${opts.isAuto ? 'автоматическая ' : ''}загрузка ${video.twitch_video_id} на YouTube (${
      video.storage_driver === 's3' ? 'из S3' : video.storage_driver === 'ftp' ? 'с FTP' : 'с диска'
    })...`
  );

  void (async () => {
    try {
      const uploadRes = await uploadVideoToYouTubeReal(video, resolved);
      const doneStr = new Date().toISOString();
      const latestSettings = getSettings();

      db.prepare(
        `UPDATE videos
         SET status = 'published', youtube_video_id = ?, youtube_privacy = ?, error_message = NULL, updated_at = ?
         WHERE id = ?`
      ).run(uploadRes.youtubeVideoId, video.youtube_privacy || latestSettings.youtube_default_privacy, doneStr, video.id);

      db.prepare(
        `INSERT INTO upload_jobs (video_id, youtube_channel_id, status, quota_consumed, retry_count, scheduled_at, completed_at, created_at)
         VALUES (?, ?, 'completed', 1600, 0, ?, ?, ?)`
      ).run(video.id, targetChannelId, nowStr, doneStr, nowStr);

      addLog(
        'info',
        'worker-upload',
        `Видео ${video.twitch_video_id} опубликовано на YouTube (${uploadRes.youtubeVideoId}, статус: ${video.youtube_privacy}).`
      );

      const freshVideo = getVideoById(video.id);
      let shouldAdvanceSequentialQueue = false;
      if (freshVideo && resolveEffectiveAutoDelete(freshVideo, latestSettings)) {
        try {
          await deleteLocalVideoFile(video.id);
          addLog(
            'info',
            'worker-cleanup',
            `Автоудаление: файл ${video.twitch_video_id} удалён после публикации на YouTube, место освобождено.`
          );
          shouldAdvanceSequentialQueue = true;
        } catch (delErr) {
          addLog(
            'warning',
            'worker-cleanup',
            `Не удалось выполнить автоудаление ${video.twitch_video_id}: ${delErr instanceof Error ? delErr.message : 'unknown'}`
          );
        }
      }

      await processNextReadyToUpload();
      if (shouldAdvanceSequentialQueue && !hasActivePipelineTransfer()) {
        await processNextSequentialQueueItem();
      }
    } catch (err) {
      const failStr = new Date().toISOString();
      const msg = err instanceof Error ? err.message : 'Ошибка загрузки на YouTube.';
      if (isQuotaErrorFromYouTube(msg)) {
        const pauseMsg = `Квота YouTube Data API v3 исчерпана — загрузка приостановлена (${msg.slice(0, 140)}).`;
        db.prepare(`UPDATE videos SET status = 'ready_to_upload', error_message = ?, updated_at = ? WHERE id = ?`).run(
          pauseMsg,
          failStr,
          video.id
        );
        db.prepare(
          `INSERT INTO upload_jobs (video_id, youtube_channel_id, status, quota_consumed, retry_count, error_message, scheduled_at, created_at)
           VALUES (?, ?, 'quota_paused', 0, 0, ?, ?, ?)`
        ).run(video.id, targetChannelId, pauseMsg, new Date(Date.now() + 86_400_000).toISOString(), failStr);
        addLog('warning', 'worker-upload', `${video.twitch_video_id}: ${pauseMsg}`);
        return;
      }

      db.prepare(`UPDATE videos SET status = 'error', error_message = ?, updated_at = ? WHERE id = ?`).run(
        msg,
        failStr,
        video.id
      );
      db.prepare(
        `INSERT INTO upload_jobs (video_id, youtube_channel_id, status, quota_consumed, retry_count, error_message, scheduled_at, created_at)
         VALUES (?, ?, 'failed', 0, 0, ?, ?, ?)`
      ).run(video.id, targetChannelId, msg, nowStr, nowStr);
      addLog('error', 'worker-upload', `Сбой загрузки ${video.twitch_video_id}: ${msg}`);

      await processNextReadyToUpload();
    }
  })();

  return { started: true };
}

let queueAdvancing = false;

export async function processNextSequentialQueueItem(): Promise<{
  started: boolean;
  video: Video | null;
  message: string;
}> {
  if (queueAdvancing) {
    return { started: false, video: null, message: 'Очередь уже запускается.' };
  }
  queueAdvancing = true;
  try {
    if (hasActivePipelineTransfer()) {
      return {
        started: false,
        video: null,
        message: 'Дождитесь завершения текущего скачивания/загрузки и освобождения места.',
      };
    }

    const settings = getSettings();
    if (isQuotaExhausted(settings)) {
      const msg = 'Авто-очередь приостановлена: дневная квота YouTube Data API v3 исчерпана.';
      addLog('warning', 'worker-upload', msg);
      return { started: false, video: null, message: msg };
    }

    const allDiscovered = listVideos()
      .filter((v) => v.status === 'discovered')
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id);

    const nextVideo = allDiscovered.find(
      (v) => resolveEffectiveAutoUpload(v, settings) && resolveEffectiveAutoDelete(v, settings)
    );

    if (!nextVideo) {
      return {
        started: false,
        video: null,
        message: 'В очереди нет видео со включёнными автозагрузкой и автоудалением.',
      };
    }

    try {
      const startedVideo = await startDownloadWithChecks(nextVideo.id);
      addLog(
        'info',
        'worker-download',
        `Поочерёдная очередь: запущено скачивание ${nextVideo.twitch_video_id} (${nextVideo.title}).`
      );
      return {
        started: true,
        video: startedVideo,
        message: `Запущено поочерёдное скачивание «${nextVideo.title}».`,
      };
    } catch (err) {
      if (err instanceof InsufficientDiskError) {
        db.prepare('UPDATE videos SET error_message = ?, updated_at = ? WHERE id = ?').run(
          err.message,
          new Date().toISOString(),
          nextVideo.id
        );
        addLog('warning', 'worker-download', err.message);
        throw err;
      }
      throw err;
    }
  } finally {
    queueAdvancing = false;
  }
}
