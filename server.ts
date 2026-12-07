import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import 'dotenv/config';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import {
  claimFirstRunAdmin,
  getAuthStatus,
  requireAdmin,
  signSessionToken,
  signVideoStreamToken,
  verifyCredentials,
  verifyVideoStreamToken,
} from './server/auth.ts';
import {
  addLog,
  clearTemporaryTables,
  db,
  deleteLocalVideoFile,
  getChannelById,
  getDashboardSummary,
  getSettings,
  getVideoById,
  listChannels,
  listUploadJobs,
  listVideos,
  runRetentionCleanup,
  STORAGE_DIR,
  updateSettings,
} from './server/db.ts';
import { buildDockerBundleFiles, createDockerBundleZip } from './server/dockerBundle.ts';
import { generateVideoAiPackage } from './server/gemini.ts';
import {
  cleanupPartialVideoFiles,
  estimateTwitchVideoSizes,
  getDiskSpaceInfo,
  getMediaCapabilities,
  probeLocalMediaFile,
  probeTwitchVideoMetadata,
  resolveYtDlp,
  stopDownloadJob,
} from './server/media.ts';
import {
  InsufficientDiskError,
  processNextSequentialQueueItem,
  SequentialQueueBusyError,
  startDownloadWithChecks,
  triggerYouTubeUpload,
} from './server/pipeline.ts';
import {
  getS3CredentialsStatus,
  getS3ObjectStream,
  headS3Object,
  testS3Connection,
} from './server/s3.ts';
import {
  deleteFtpObject,
  getFtpCredentialsStatus,
  headFtpObject,
  pipeFtpObjectToWritable,
  readFtpObjectRange,
  testFtpConnection,
} from './server/ftp.ts';
import {
  resolveSafeStoragePath,
  sanitizeString,
  validateS3BucketName,
  validateS3EndpointUrl,
  validateS3Region,
  validateTwitchUrl,
} from './server/security.ts';
import {
  buildYouTubeOAuthUrl,
  clearStoredYouTubeTokens,
  exchangeCodeForYouTubeTokens,
  getYouTubeOAuthPublicInfo,
  verifyOAuthState,
} from './server/youtube.ts';
import type { DownloadQuality, VideoStatus, YouTubePrivacy } from './src/types.ts';

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const execFileAsync = promisify(execFile);

const app = express();
app.use(express.json({ limit: '1mb' }));

// Run retention cleanup at boot and every 6 hours
void runRetentionCleanup().catch(() => {});
setInterval(() => {
  void runRetentionCleanup().catch(() => {});
}, 6 * 60 * 60 * 1000);

const apiRouter = express.Router();

apiRouter.get('/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

apiRouter.get('/auth/status', (req, res) => {
  res.json(getAuthStatus(req));
});

apiRouter.post('/auth/setup', (req, res) => {
  try {
    const username = sanitizeString(req.body?.username, 40);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    claimFirstRunAdmin(username, password);
    const token = signSessionToken(username);
    addLog('info', 'auth', `Первичные учётные данные администратора (${username}) сохранены.`);
    res.json({ token, username });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Ошибка настройки доступа.' });
  }
});

apiRouter.post('/auth/login', (req, res) => {
  const username = sanitizeString(req.body?.username, 64);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!verifyCredentials(username, password)) {
    res.status(401).json({ error: 'Неверный логин или пароль администратора.' });
    return;
  }
  const token = signSessionToken(username);
  addLog('info', 'auth', `Администратор ${username} выполнил вход в панель.`);
  res.json({ token, username });
});

// Public OAuth callback endpoint (validated via HMAC-signed state)
apiRouter.get(['/youtube/oauth/callback', '/youtube/oauth/callback/'], async (req, res) => {
  const errorParam = typeof req.query?.error === 'string' ? req.query.error : '';
  const code = typeof req.query?.code === 'string' ? req.query.code : '';
  const state = typeof req.query?.state === 'string' ? req.query.state : '';

  if (errorParam) {
    res.status(400).send(`<html><body style="font-family:sans-serif;padding:24px;"><h3>Авторизация YouTube отменена</h3><p>${escapeHtml(errorParam)}</p></body></html>`);
    return;
  }

  try {
    if (!code || !state) {
      throw new Error('Отсутствуют параметры code или state.');
    }
    const { redirectUri } = verifyOAuthState(state);
    const result = await exchangeCodeForYouTubeTokens(code, redirectUri);

    const safeTitleJson = JSON.stringify(result.channelTitle);
    res.send(`<!doctype html>
<html lang="ru">
  <head><meta charset="utf-8"><title>YouTube OAuth подключён</title></head>
  <body style="font-family:sans-serif;padding:24px;color:#0f172a;">
    <h3>YouTube-канал подключён</h3>
    <p>Канал: ${escapeHtml(result.channelTitle)}</p>
    <p>Окно закроется автоматически...</p>
    <script>
      if (window.opener) {
        window.opener.postMessage({ type: 'YOUTUBE_OAUTH_SUCCESS', channelTitle: ${safeTitleJson} }, '*');
        window.close();
      } else {
        window.location.href = '/twitch/uploads';
      }
    </script>
  </body>
</html>`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Ошибка OAuth-авторизации';
    res.status(400).send(`<html><body style="font-family:sans-serif;padding:24px;color:#991b1b;"><h3>Ошибка подключения YouTube</h3><p>${escapeHtml(msg)}</p></body></html>`);
  }
});

// Range-capable local or S3 video stream endpoint authorized via short-lived video-scoped HMAC token or admin Bearer
apiRouter.get('/videos/:id/stream', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Некорректный ID видео.' });
    return;
  }

  const queryToken = typeof req.query?.token === 'string' ? req.query.token : '';
  const tokenOk = queryToken ? verifyVideoStreamToken(queryToken, id) : false;
  const bearerOk = !tokenOk && getAuthStatus(req).authenticated;
  if (!tokenOk && !bearerOk) {
    res.status(401).json({ error: 'Требуется авторизация для просмотра файла.' });
    return;
  }

  const video = getVideoById(id);
  if (!video || !video.local_path) {
    res.status(404).json({ error: 'Видеофайл не найден.' });
    return;
  }

  if (String(video.storage_driver) === 's3') {
    const settings = getSettings();
    const s3Cfg = {
      bucket: settings.s3_bucket,
      endpoint: settings.s3_endpoint,
      region: settings.s3_region,
      forcePathStyle: settings.s3_force_path_style,
    };
    try {
      const head = await headS3Object(s3Cfg, video.local_path);
      if (!head.exists) {
        res.status(404).json({ error: 'Файл отсутствует в S3-бакете.' });
        return;
      }
      if (head.sizeBytes < 1024) {
        res.status(422).json({ error: 'Файл в S3 слишком мал и не является видеофайлом.' });
        return;
      }

      if (req.query?.download === '1') {
        res.setHeader('Content-Disposition', `attachment; filename="${path.basename(video.local_path)}"`);
      }
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'private, no-store');

      const range = req.headers.range;
      if (range) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(range.trim());
        if (!match) {
          res.status(416).setHeader('Content-Range', `bytes */${head.sizeBytes}`).end();
          return;
        }
        const start = Number(match[1]);
        const end = match[2] ? Math.min(Number(match[2]), head.sizeBytes - 1) : head.sizeBytes - 1;
        if (start >= head.sizeBytes || start > end) {
          res.status(416).setHeader('Content-Range', `bytes */${head.sizeBytes}`).end();
          return;
        }
        const s3Stream = await getS3ObjectStream(s3Cfg, video.local_path, `bytes=${start}-${end}`);
        res.writeHead(206, {
          'Content-Range': s3Stream.contentRange || `bytes ${start}-${end}/${head.sizeBytes}`,
          'Content-Length': s3Stream.contentLength || end - start + 1,
          'Content-Type': s3Stream.contentType || 'video/mp4',
        });
        s3Stream.body.pipe(res);
        return;
      }

      const s3Stream = await getS3ObjectStream(s3Cfg, video.local_path);
      res.writeHead(200, {
        'Content-Length': s3Stream.contentLength || head.sizeBytes,
        'Content-Type': s3Stream.contentType || 'video/mp4',
      });
      s3Stream.body.pipe(res);
      return;
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'Ошибка чтения видео из S3.' });
      }
      return;
    }
  }

  if (String(video.storage_driver) === 'ftp') {
    const settings = getSettings();
    const ftpCfg = {
      host: settings.ftp_host,
      port: settings.ftp_port,
      user: settings.ftp_user,
      password: settings.ftp_password,
      secure: settings.ftp_secure,
      remote_dir: settings.ftp_remote_dir,
    };
    try {
      const head = await headFtpObject(ftpCfg, video.local_path);
      if (!head.exists || head.sizeBytes < 1024) {
        res.status(404).json({ error: 'Файл отсутствует на FTP-сервере.' });
        return;
      }
      if (req.query?.download === '1') {
        res.setHeader('Content-Disposition', `attachment; filename="${path.basename(video.local_path)}"`);
      }
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'private, no-store');

      const range = req.headers.range;
      if (range) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(range.trim());
        if (!match) {
          res.status(416).setHeader('Content-Range', `bytes */${head.sizeBytes}`).end();
          return;
        }
        const start = Number(match[1]);
        const hasExplicitEnd = Boolean(match[2]);
        const end = hasExplicitEnd ? Math.min(Number(match[2]), head.sizeBytes - 1) : head.sizeBytes - 1;
        if (start >= head.sizeBytes || start > end) {
          res.status(416).setHeader('Content-Range', `bytes */${head.sizeBytes}`).end();
          return;
        }

        const requestedLen = end - start + 1;
        if (hasExplicitEnd && requestedLen <= 8 * 1024 * 1024) {
          const buf = await readFtpObjectRange(ftpCfg, video.local_path, start, end);
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${start + buf.length - 1}/${head.sizeBytes}`,
            'Content-Length': buf.length,
            'Content-Type': 'video/mp4',
          });
          res.end(buf);
          return;
        }

        const passThrough = new PassThrough();
        let activeFtpClient: { close: () => void } | null = null;
        let clientDisconnected = false;
        req.on('close', () => {
          clientDisconnected = true;
          passThrough.destroy();
          try {
            activeFtpClient?.close();
          } catch {
            // ignore
          }
        });

        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${head.sizeBytes - 1}/${head.sizeBytes}`,
          'Content-Length': head.sizeBytes - start,
          'Content-Type': 'video/mp4',
        });
        passThrough.pipe(res);

        try {
          await pipeFtpObjectToWritable(ftpCfg, video.local_path, passThrough, start, {
            onClientReady: (client) => {
              activeFtpClient = client;
            },
          });
        } catch (streamErr) {
          if (!clientDisconnected) {
            throw streamErr;
          }
        }
        return;
      }

      const passThrough = new PassThrough();
      let activeFtpClient: { close: () => void } | null = null;
      let clientDisconnected = false;
      req.on('close', () => {
        clientDisconnected = true;
        passThrough.destroy();
        try {
          activeFtpClient?.close();
        } catch {
          // ignore
        }
      });

      res.writeHead(200, {
        'Content-Length': head.sizeBytes,
        'Content-Type': 'video/mp4',
      });
      passThrough.pipe(res);

      try {
        await pipeFtpObjectToWritable(ftpCfg, video.local_path, passThrough, 0, {
          onClientReady: (client) => {
            activeFtpClient = client;
          },
        });
      } catch (streamErr) {
        if (!clientDisconnected) {
          throw streamErr;
        }
      }
      return;
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'Ошибка чтения видео с FTP.' });
      }
      return;
    }
  }

  let fullPath: string;
  try {
    fullPath = resolveSafeStoragePath(STORAGE_DIR, video.local_path);
  } catch {
    res.status(400).json({ error: 'Недопустимый путь к файлу.' });
    return;
  }

  if (!fs.existsSync(fullPath)) {
    res.status(404).json({ error: 'Файл отсутствует на диске.' });
    return;
  }

  const stat = fs.statSync(fullPath);
  if (stat.size < 1024) {
    res.status(422).json({ error: 'Файл не является воспроизводимым видео (размер меньше 1 КБ).' });
    return;
  }

  const ext = path.extname(fullPath).toLowerCase();
  const mime =
    ext === '.webm'
      ? 'video/webm'
      : ext === '.mkv'
      ? 'video/x-matroska'
      : ext === '.ts'
      ? 'video/mp2t'
      : 'video/mp4';

  if (req.query?.download === '1') {
    res.setHeader('Content-Disposition', `attachment; filename="${path.basename(fullPath)}"`);
  }
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, no-store');

  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range.trim());
    if (!match) {
      res.status(416).setHeader('Content-Range', `bytes */${stat.size}`).end();
      return;
    }
    const start = Number(match[1]);
    const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
    if (start >= stat.size || start > end) {
      res.status(416).setHeader('Content-Range', `bytes */${stat.size}`).end();
      return;
    }
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Content-Length': chunkSize,
      'Content-Type': mime,
    });
    fs.createReadStream(fullPath, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, {
    'Content-Length': stat.size,
    'Content-Type': mime,
  });
  fs.createReadStream(fullPath).pipe(res);
});

// Protect all operational endpoints
apiRouter.use(requireAdmin);

apiRouter.get('/system/capabilities', async (_req, res) => {
  res.json(await getMediaCapabilities());
});

apiRouter.get('/system/disk', (_req, res) => {
  res.json(getDiskSpaceInfo());
});

apiRouter.get('/videos/:id/file-info', async (req, res) => {
  const id = Number(req.params.id);
  const video = getVideoById(id);
  if (!video) {
    res.status(404).json({ error: 'Видео не найдено.' });
    return;
  }

  const dbSize = Number(video.file_size_bytes || 0);
  if (!video.local_path) {
    res.json({
      exists_on_disk: false,
      disk_size_bytes: 0,
      db_size_bytes: dbSize,
      is_playable: false,
      resolution: null,
      fps: null,
      video_codec: null,
      audio_codec: null,
      bitrate_kbps: null,
      stream_url: null,
      warning: null,
    });
    return;
  }

  if (String(video.storage_driver) === 's3') {
    const settings = getSettings();
    try {
      const head = await headS3Object(
        {
          bucket: settings.s3_bucket,
          endpoint: settings.s3_endpoint,
          region: settings.s3_region,
          forcePathStyle: settings.s3_force_path_style,
        },
        video.local_path
      );
      if (!head.exists) {
        res.json({
          exists_on_disk: false,
          disk_size_bytes: 0,
          db_size_bytes: dbSize,
          is_playable: false,
          resolution: video.video_resolution,
          fps: null,
          video_codec: null,
          audio_codec: null,
          bitrate_kbps: null,
          stream_url: null,
          warning: `Объект ${video.local_path} не найден в S3-бакете ${settings.s3_bucket}.`,
        });
        return;
      }
      const auth = getAuthStatus(req);
      const streamToken = signVideoStreamToken(id, auth.username || 'admin');
      const isPlayable = head.sizeBytes >= 1024;
      res.json({
        exists_on_disk: true,
        disk_size_bytes: head.sizeBytes,
        db_size_bytes: dbSize,
        is_playable: isPlayable,
        resolution: video.video_resolution,
        fps: null,
        video_codec: 'MP4 (S3)',
        audio_codec: null,
        bitrate_kbps: null,
        stream_url: isPlayable ? `/twitch/api/videos/${id}/stream?token=${encodeURIComponent(streamToken)}` : null,
        warning: null,
      });
      return;
    } catch (err) {
      res.json({
        exists_on_disk: false,
        disk_size_bytes: 0,
        db_size_bytes: dbSize,
        is_playable: false,
        resolution: video.video_resolution,
        fps: null,
        video_codec: null,
        audio_codec: null,
        bitrate_kbps: null,
        stream_url: null,
        warning: err instanceof Error ? err.message : 'Не удалось проверить объект в S3-бакете.',
      });
      return;
    }
  }

  if (String(video.storage_driver) === 'ftp') {
    const settings = getSettings();
    try {
      const head = await headFtpObject(
        {
          host: settings.ftp_host,
          port: settings.ftp_port,
          user: settings.ftp_user,
          password: settings.ftp_password,
          secure: settings.ftp_secure,
          remote_dir: settings.ftp_remote_dir,
        },
        video.local_path
      );
      if (!head.exists) {
        res.json({
          exists_on_disk: false,
          disk_size_bytes: 0,
          db_size_bytes: dbSize,
          is_playable: false,
          resolution: video.video_resolution,
          fps: null,
          video_codec: null,
          audio_codec: null,
          bitrate_kbps: null,
          stream_url: null,
          warning: `Файл ${video.local_path} не найден на FTP-сервере ${settings.ftp_host}.`,
        });
        return;
      }
      const auth = getAuthStatus(req);
      const streamToken = signVideoStreamToken(id, auth.username || 'admin');
      const isPlayable = head.sizeBytes >= 1024;
      res.json({
        exists_on_disk: true,
        disk_size_bytes: head.sizeBytes,
        db_size_bytes: dbSize,
        is_playable: isPlayable,
        resolution: video.video_resolution,
        fps: null,
        video_codec: 'MP4 (FTP)',
        audio_codec: null,
        bitrate_kbps: null,
        stream_url: isPlayable ? `/twitch/api/videos/${id}/stream?token=${encodeURIComponent(streamToken)}` : null,
        warning: null,
      });
      return;
    } catch (err) {
      res.json({
        exists_on_disk: false,
        disk_size_bytes: 0,
        db_size_bytes: dbSize,
        is_playable: false,
        resolution: video.video_resolution,
        fps: null,
        video_codec: null,
        audio_codec: null,
        bitrate_kbps: null,
        stream_url: null,
        warning: err instanceof Error ? err.message : 'Не удалось проверить файл на FTP.',
      });
      return;
    }
  }

  let fullPath: string;
  try {
    fullPath = resolveSafeStoragePath(STORAGE_DIR, video.local_path);
  } catch {
    res.status(400).json({ error: 'Недопустимый путь к файлу.' });
    return;
  }

  if (!fs.existsSync(fullPath)) {
    res.json({
      exists_on_disk: false,
      disk_size_bytes: 0,
      db_size_bytes: dbSize,
      is_playable: false,
      resolution: null,
      fps: null,
      video_codec: null,
      audio_codec: null,
      bitrate_kbps: null,
      stream_url: null,
      warning: 'В базе указан локальный файл, но физически он не найден на диске в storage/videos/.',
    });
    return;
  }

  const stat = fs.statSync(fullPath);
  const probe = await probeLocalMediaFile(fullPath);

  if (probe.summaryLabel && probe.summaryLabel !== video.video_resolution) {
    db.prepare('UPDATE videos SET video_resolution = ?, file_size_bytes = ? WHERE id = ?').run(
      probe.summaryLabel,
      stat.size,
      id
    );
  }

  const auth = getAuthStatus(req);
  const streamToken = signVideoStreamToken(id, auth.username || 'admin');
  const streamUrl = probe.isPlayable ? `/twitch/api/videos/${id}/stream?token=${encodeURIComponent(streamToken)}` : null;

  let warning: string | null = null;
  if (stat.size < 1024) {
    warning = `На диске находится старый файл-заглушка (${stat.size} Б) вместо видео (в БД числилось ${(dbSize / (1024 * 1024)).toFixed(1)} МБ). Нажмите «Сбросить и скачать заново», чтобы загрузить настоящее видео через yt-dlp.`;
  } else if (!probe.isPlayable) {
    warning = 'Файл на диске не содержит корректного видеопотока MP4/WebM и не может быть воспроизведён.';
  } else if (Math.abs(stat.size - dbSize) > 1024 * 1024) {
    warning = `Размер в базе обновлён по факту на диске: ${(stat.size / (1024 * 1024)).toFixed(1)} МБ.`;
    db.prepare('UPDATE videos SET file_size_bytes = ? WHERE id = ?').run(stat.size, id);
  }

  res.json({
    exists_on_disk: true,
    disk_size_bytes: stat.size,
    db_size_bytes: dbSize,
    is_playable: probe.isPlayable,
    resolution: probe.resolution,
    fps: probe.fps,
    video_codec: probe.videoCodec,
    audio_codec: probe.audioCodec,
    bitrate_kbps: probe.bitrateKbps,
    stream_url: streamUrl,
    warning,
  });
});

apiRouter.get('/dashboard', (_req, res) => {
  res.json(getDashboardSummary());
});

apiRouter.get('/channels', (_req, res) => {
  res.json(listChannels());
});

apiRouter.post('/channels', (req, res) => {
  try {
    const parsed = validateTwitchUrl(String(req.body?.twitch_url || ''));
    if (parsed.kind !== 'channel' || !parsed.channelSlug) {
      res.status(400).json({ error: 'Укажите ссылку на канал Twitch, например https://www.twitch.tv/channel_name' });
      return;
    }

    const name = sanitizeString(req.body?.name, 80) || parsed.channelSlug;
    const pollInterval = Math.max(5, Math.min(1440, Number(req.body?.poll_interval_minutes) || getSettings().poll_interval_default));
    const autoUpload = req.body?.auto_upload !== false ? 1 : 0;
    const aiRaw = req.body?.ai_clipping_enabled;
    const aiVal = aiRaw === null || aiRaw === undefined ? null : aiRaw ? 1 : 0;

    const result = db
      .prepare(
        `INSERT INTO channels (twitch_url, name, is_active, poll_interval_minutes, auto_upload, ai_clipping_enabled, created_at)
         VALUES (?, ?, 1, ?, ?, ?, ?)`
      )
      .run(parsed.normalizedUrl, name, pollInterval, autoUpload, aiVal, new Date().toISOString());

    const created = getChannelById(Number(result.lastInsertRowid));
    addLog('info', 'channels', `Добавлен канал ${name} (${parsed.normalizedUrl}).`);
    res.status(201).json(created);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Не удалось добавить канал.';
    res.status(400).json({ error: msg.includes('UNIQUE') ? 'Этот канал уже добавлен в список мониторинга.' : msg });
  }
});

apiRouter.patch('/channels/:id', (req, res) => {
  const id = Number(req.params.id);
  const existing = getChannelById(id);
  if (!existing) {
    res.status(404).json({ error: 'Канал не найден.' });
    return;
  }

  const nextActive = req.body?.is_active !== undefined ? (req.body.is_active ? 1 : 0) : existing.is_active ? 1 : 0;
  const nextAutoUpload = req.body?.auto_upload !== undefined ? (req.body.auto_upload ? 1 : 0) : existing.auto_upload ? 1 : 0;
  const nextPoll =
    req.body?.poll_interval_minutes !== undefined
      ? Math.max(5, Math.min(1440, Number(req.body.poll_interval_minutes) || 15))
      : existing.poll_interval_minutes;

  let nextAi: number | null = existing.ai_clipping_enabled === null ? null : existing.ai_clipping_enabled ? 1 : 0;
  if ('ai_clipping_enabled' in (req.body || {})) {
    const raw = req.body.ai_clipping_enabled;
    nextAi = raw === null ? null : raw ? 1 : 0;
  }

  db.prepare(
    `UPDATE channels
     SET is_active = ?, auto_upload = ?, poll_interval_minutes = ?, ai_clipping_enabled = ?
     WHERE id = ?`
  ).run(nextActive, nextAutoUpload, nextPoll, nextAi, id);

  res.json(getChannelById(id));
});

apiRouter.delete('/channels/:id', (req, res) => {
  const id = Number(req.params.id);
  const existing = getChannelById(id);
  if (!existing) {
    res.status(404).json({ error: 'Канал не найден.' });
    return;
  }
  db.prepare('DELETE FROM channels WHERE id = ?').run(id);
  addLog('info', 'channels', `Канал ${existing.name} удалён из мониторинга.`);
  res.json({ deleted: true, id });
});

apiRouter.post('/channels/:id/poll', async (req, res) => {
  const id = Number(req.params.id);
  const channel = getChannelById(id);
  if (!channel) {
    res.status(404).json({ error: 'Канал не найден.' });
    return;
  }

  const now = new Date().toISOString();
  db.prepare('UPDATE channels SET last_polled_at = ? WHERE id = ?').run(now, id);

  // Attempt real yt-dlp --flat-playlist if binary exists on host
  try {
    const ytdlp = await resolveYtDlp();
    if (!ytdlp) {
      addLog('warning', 'worker-discovery', `Проверка ${channel.name}: бинарник yt-dlp не найден на сервере.`);
      res.json({
        channel: getChannelById(id),
        discoveredCount: 0,
        mode: 'missing-yt-dlp',
        message: 'Метка опроса обновлена, но yt-dlp не установлен на сервере (pip install yt-dlp).',
      });
      return;
    }

    const archivePath = resolveSafeStoragePath(STORAGE_DIR, 'download-archive.txt');
    const { stdout } = await execFileAsync(
      ytdlp.bin,
      [
        ...ytdlp.baseArgs,
        '--flat-playlist',
        '--dump-single-json',
        '--playlist-end',
        '5',
        '--download-archive',
        archivePath,
        `${channel.twitch_url}/videos`,
      ],
      { timeout: 20000 }
    );
    const parsed = JSON.parse(stdout || '{}') as { entries?: Array<{ id?: string; title?: string; url?: string; duration?: number }> };
    const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
    let added = 0;

    for (const entry of entries) {
      if (!entry.id) continue;
      const vidId = entry.id.startsWith('v') ? entry.id : `v${entry.id}`;
      const exists = db.prepare('SELECT id FROM videos WHERE twitch_video_id = ?').get(vidId);
      if (exists) continue;
      const sourceUrl = entry.url || `https://www.twitch.tv/videos/${vidId.replace(/^v/, '')}`;
      db.prepare(
        `INSERT INTO videos (channel_id, source_url, twitch_video_id, title, duration_seconds, status, youtube_privacy, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'discovered', ?, ?, ?)`
      ).run(
        channel.id,
        sourceUrl,
        vidId,
        sanitizeString(entry.title || `VOD ${vidId}`, 200),
        Math.round(Number(entry.duration || 0)),
        getSettings().youtube_default_privacy,
        now,
        now
      );
      added += 1;
    }

    addLog('info', 'worker-discovery', `Polling ${channel.name} (yt-dlp): найдено новых видео — ${added}.`);
    res.json({ channel: getChannelById(id), discoveredCount: added, mode: 'yt-dlp' });
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      addLog('warning', 'worker-discovery', `Проверка ${channel.name} через yt-dlp завершилась с ошибкой: ${err instanceof Error ? err.message : 'unknown'}`);
      res.status(502).json({ error: 'Не удалось выполнить yt-dlp --flat-playlist для этого канала.' });
      return;
    }

    // Host preview container doesn't have yt-dlp binary installed; record clean poll check
    addLog('info', 'worker-discovery', `Плановый опрос канала ${channel.name} выполнен (в контейнере предпросмотра yt-dlp не установлен — используется планировщик Docker-воркера).`);
    res.json({
      channel: getChannelById(id),
      discoveredCount: 0,
      mode: 'preview-scheduler',
      message: 'Метка опроса обновлена. В продакшн-окружении опрос выполняется через yt-dlp --flat-playlist в worker-discovery.',
    });
  }
});

apiRouter.get('/videos', (_req, res) => {
  res.json(listVideos());
});

apiRouter.post('/videos/estimate', async (req, res) => {
  try {
    const sourceUrl = String(req.body?.source_url || '');
    const estimate = await estimateTwitchVideoSizes(sourceUrl);
    res.json(estimate);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Не удалось рассчитать размер видео.';
    res.status(400).json({ error: msg });
  }
});

apiRouter.post('/videos', async (req, res) => {
  try {
    const parsed = validateTwitchUrl(String(req.body?.source_url || ''));
    if (parsed.kind === 'channel' || !parsed.twitchVideoId) {
      res.status(400).json({ error: 'Укажите прямую ссылку на VOD или клип Twitch (например, https://www.twitch.tv/videos/2322554810).' });
      return;
    }

    let title = sanitizeString(req.body?.title, 200);
    let duration = Number(req.body?.duration_seconds) || 0;

    if (!title || duration <= 0) {
      const probed = await probeTwitchVideoMetadata(parsed.normalizedUrl);
      if (!title && probed?.title) title = probed.title;
      if (duration <= 0 && probed?.durationSeconds) duration = probed.durationSeconds;
    }

    if (!title) {
      title = `Twitch ${parsed.kind === 'clip' ? 'клип' : 'VOD'} ${parsed.twitchVideoId}`;
    }
    duration = Math.max(0, Math.round(duration));

    const settings = getSettings();
    const privacy = (['unlisted', 'private', 'public'].includes(String(req.body?.youtube_privacy))
      ? String(req.body.youtube_privacy)
      : settings.youtube_default_privacy) as YouTubePrivacy;
    const allowedQualities: DownloadQuality[] = ['best', '1080p', '720p', '480p', '360p'];
    const downloadQuality = allowedQualities.includes(req.body?.download_quality)
      ? (req.body.download_quality as DownloadQuality)
      : settings.download_quality || 'best';
    const estimatedSizeBytes = Math.max(0, Math.round(Number(req.body?.estimated_size_bytes) || 0));
    const autoUploadVal =
      req.body?.auto_upload === true ? 1 : req.body?.auto_upload === false ? 0 : null;
    const autoDeleteVal =
      req.body?.auto_delete === true ? 1 : req.body?.auto_delete === false ? 0 : null;
    const now = new Date().toISOString();

    const result = db
      .prepare(
        `INSERT INTO videos (channel_id, source_url, twitch_video_id, title, duration_seconds, estimated_size_bytes, status, download_quality, auto_upload, auto_delete, youtube_privacy, created_at, updated_at)
         VALUES (NULL, ?, ?, ?, ?, ?, 'discovered', ?, ?, ?, ?, ?, ?)`
      )
      .run(
        parsed.normalizedUrl,
        parsed.twitchVideoId,
        title,
        duration,
        estimatedSizeBytes,
        downloadQuality,
        autoUploadVal,
        autoDeleteVal,
        privacy,
        now,
        now
      );

    const created = getVideoById(Number(result.lastInsertRowid));
    addLog('info', 'videos', `Добавлена разовая ссылка ${parsed.twitchVideoId} (${title}, качество: ${downloadQuality}).`);
    res.status(201).json(created);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Ошибка добавления видео.';
    res.status(400).json({ error: msg.includes('UNIQUE') ? 'Это видео уже находится в базе.' : msg });
  }
});

apiRouter.post('/videos/start-queue', async (_req, res) => {
  try {
    const result = await processNextSequentialQueueItem();
    res.status(result.started ? 202 : 200).json(result);
  } catch (err) {
    if (err instanceof InsufficientDiskError) {
      res.status(507).json({
        code: 'INSUFFICIENT_DISK_SPACE',
        error: err.message,
        free_bytes: err.freeBytes,
        required_bytes: err.requiredBytes,
        recommended_min_bytes: err.recommendedMinBytes,
        video_id: err.videoId,
        video_title: err.videoTitle,
        quality: err.quality,
      });
      return;
    }
    res.status(400).json({ error: err instanceof Error ? err.message : 'Не удалось запустить очередь.' });
  }
});

apiRouter.patch('/videos/:id', (req, res) => {
  const id = Number(req.params.id);
  const existing = getVideoById(id);
  if (!existing) {
    res.status(404).json({ error: 'Видео не найдено.' });
    return;
  }

  const nextTitle = req.body?.youtube_title !== undefined ? sanitizeString(req.body.youtube_title, 100) : existing.youtube_title;
  const nextDesc = req.body?.youtube_description !== undefined ? sanitizeString(req.body.youtube_description, 4000) : existing.youtube_description;
  const nextTags = Array.isArray(req.body?.youtube_tags)
    ? req.body.youtube_tags.map((t: unknown) => sanitizeString(t, 40)).filter(Boolean).slice(0, 15)
    : existing.youtube_tags;
  const nextPrivacy = (['unlisted', 'private', 'public'].includes(String(req.body?.youtube_privacy))
    ? String(req.body.youtube_privacy)
    : existing.youtube_privacy) as YouTubePrivacy;
  const allowedQualities: DownloadQuality[] = ['best', '1080p', '720p', '480p', '360p'];
  const nextQuality = allowedQualities.includes(req.body?.download_quality)
    ? (req.body.download_quality as DownloadQuality)
    : existing.download_quality;
  const nextEstimatedSize =
    req.body?.estimated_size_bytes !== undefined
      ? Math.max(0, Math.round(Number(req.body.estimated_size_bytes) || 0))
      : nextQuality !== existing.download_quality
      ? 0
      : Number(existing.estimated_size_bytes || 0);
  const nextAutoUpload =
    req.body?.auto_upload === undefined
      ? existing.auto_upload === null
        ? null
        : existing.auto_upload
        ? 1
        : 0
      : req.body.auto_upload === null
      ? null
      : req.body.auto_upload
      ? 1
      : 0;
  const nextAutoDelete =
    req.body?.auto_delete === undefined
      ? existing.auto_delete === null
        ? null
        : existing.auto_delete
        ? 1
        : 0
      : req.body.auto_delete === null
      ? null
      : req.body.auto_delete
      ? 1
      : 0;

  db.prepare(
    `UPDATE videos
     SET youtube_title = ?, youtube_description = ?, youtube_tags_json = ?, youtube_privacy = ?, download_quality = ?, estimated_size_bytes = ?, auto_upload = ?, auto_delete = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    nextTitle,
    nextDesc,
    JSON.stringify(nextTags),
    nextPrivacy,
    nextQuality,
    nextEstimatedSize,
    nextAutoUpload,
    nextAutoDelete,
    new Date().toISOString(),
    id
  );

  res.json(getVideoById(id));
});

apiRouter.post('/videos/:id/advance', async (req, res) => {
  const id = Number(req.params.id);
  const video = getVideoById(id);
  if (!video) {
    res.status(404).json({ error: 'Видео не найдено.' });
    return;
  }

  const nowStr = new Date().toISOString();

  if (video.status === 'discovered') {
    try {
      const updated = await startDownloadWithChecks(id);
      res.status(202).json(updated);
      return;
    } catch (err) {
      if (err instanceof InsufficientDiskError) {
        res.status(507).json({
          code: 'INSUFFICIENT_DISK_SPACE',
          error: err.message,
          free_bytes: err.freeBytes,
          required_bytes: err.requiredBytes,
          recommended_min_bytes: err.recommendedMinBytes,
          video_id: err.videoId,
          video_title: err.videoTitle,
          quality: err.quality,
        });
        return;
      }
      if (err instanceof SequentialQueueBusyError) {
        res.status(409).json({ error: err.message });
        return;
      }
      res.status(400).json({ error: err instanceof Error ? err.message : 'Не удалось запустить скачивание.' });
      return;
    }
  }

  if (video.status === 'downloading') {
    res.status(202).json(video);
    return;
  }

  if (video.status === 'downloaded' || video.status === 'ai_processing') {
    db.prepare(`UPDATE videos SET status = 'ready_to_upload', updated_at = ? WHERE id = ?`).run(nowStr, id);
    addLog('info', 'worker-ai', `Видео ${video.twitch_video_id} переведено в статус «Готово к загрузке».`);
    res.json(getVideoById(id));
    return;
  }

  if (video.status === 'ready_to_upload') {
    const uploadResult = await triggerYouTubeUpload(id, { isAuto: false });
    if (uploadResult.quotaPaused) {
      res.status(429).json({ error: uploadResult.error });
      return;
    }
    if (!uploadResult.started) {
      res.status(400).json({ error: uploadResult.error || 'Не удалось запустить загрузку на YouTube.' });
      return;
    }
    res.status(202).json(getVideoById(id));
    return;
  }

  res.json(getVideoById(id));
});

apiRouter.post('/videos/:id/cancel-download', (req, res) => {
  const id = Number(req.params.id);
  const video = getVideoById(id);
  if (!video) {
    res.status(404).json({ error: 'Видео не найдено.' });
    return;
  }
  const updated = stopDownloadJob(id);
  res.json(updated);
});

apiRouter.post('/videos/:id/retry', async (req, res) => {
  const id = Number(req.params.id);
  const video = getVideoById(id);
  if (!video) {
    res.status(404).json({ error: 'Видео не найдено.' });
    return;
  }

  if (video.local_file_status === 'present') {
    await deleteLocalVideoFile(id);
  }

  db.prepare('DELETE FROM download_archive WHERE twitch_video_id = ?').run(video.twitch_video_id);
  try {
    const archivePath = resolveSafeStoragePath(STORAGE_DIR, 'download-archive.txt');
    if (fs.existsSync(archivePath)) {
      const numericId = video.twitch_video_id.replace(/^v/, '');
      const lines = fs
        .readFileSync(archivePath, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim() && !line.includes(numericId));
      fs.writeFileSync(archivePath, lines.join('\n') + (lines.length ? '\n' : ''));
    }
  } catch {
    // Ignore archive rewrite errors
  }

  db.prepare(
    `UPDATE videos
     SET status = 'discovered', local_path = NULL, storage_driver = 'local', file_size_bytes = 0, video_resolution = NULL,
         local_file_status = 'none', downloaded_at = NULL, retention_expires_at = NULL,
         youtube_video_id = NULL, error_message = NULL, updated_at = ?
     WHERE id = ?`
  ).run(new Date().toISOString(), id);

  addLog('info', 'videos', `Задача ${video.twitch_video_id} сброшена для повторного скачивания и загрузки.`);
  res.json(getVideoById(id));
});

apiRouter.delete('/videos/:id/local-file', async (req, res) => {
  const id = Number(req.params.id);
  const video = getVideoById(id);
  if (!video) {
    res.status(404).json({ error: 'Видео не найдено.' });
    return;
  }
  if (video.local_file_status !== 'present') {
    res.status(400).json({ error: 'Файл уже удалён или ещё не скачан.' });
    return;
  }
  try {
    const updated = await deleteLocalVideoFile(id);
    res.json(updated);
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : 'Ошибка удаления файла.' });
  }
});

apiRouter.delete('/videos/:id', async (req, res) => {
  const id = Number(req.params.id);
  const video = getVideoById(id);
  if (!video) {
    res.status(404).json({ error: 'Видео не найдено.' });
    return;
  }
  if (video.status === 'downloading') {
    stopDownloadJob(id);
  }
  if (video.local_file_status === 'present') {
    try {
      await deleteLocalVideoFile(id);
    } catch {
      // Ignore storage error when deleting queue item
    }
  }
  cleanupPartialVideoFiles(video.twitch_video_id);

  if (!video.youtube_video_id) {
    db.prepare('DELETE FROM download_archive WHERE twitch_video_id = ?').run(video.twitch_video_id);
    try {
      const archivePath = resolveSafeStoragePath(STORAGE_DIR, 'download-archive.txt');
      if (fs.existsSync(archivePath)) {
        const numericId = video.twitch_video_id.replace(/^v/, '');
        const lines = fs
          .readFileSync(archivePath, 'utf8')
          .split(/\r?\n/)
          .filter((line) => line.trim() && !line.includes(numericId));
        fs.writeFileSync(archivePath, lines.join('\n') + (lines.length ? '\n' : ''));
      }
    } catch {
      // Ignore archive rewrite errors
    }
  }

  db.prepare('DELETE FROM videos WHERE id = ?').run(id);
  addLog('info', 'videos', `Видео ${video.twitch_video_id} удалено из очереди.`);
  res.json({ deleted: true, id });
});

apiRouter.post('/videos/:id/ai-analyze', async (req, res) => {
  const id = Number(req.params.id);
  const video = getVideoById(id);
  if (!video) {
    res.status(404).json({ error: 'Видео не найдено.' });
    return;
  }

  const settings = getSettings();
  const channel = video.channel_id ? getChannelById(video.channel_id) : null;
  const aiAllowed =
    channel?.ai_clipping_enabled !== null && channel?.ai_clipping_enabled !== undefined
      ? channel.ai_clipping_enabled
      : settings.ai_clipping_enabled;

  if (!aiAllowed) {
    res.status(400).json({ error: 'AI-модуль выключен в глобальных настройках или для данного канала.' });
    return;
  }

  try {
    const analysis = await generateVideoAiPackage(video);
    db.prepare(
      `UPDATE videos
       SET youtube_title = ?, youtube_description = ?, youtube_tags_json = ?, ai_clips_json = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      analysis.youtubeTitle,
      analysis.youtubeDescription,
      JSON.stringify(analysis.youtubeTags),
      JSON.stringify(analysis.clips),
      new Date().toISOString(),
      id
    );
    addLog('info', 'worker-ai', `Gemini AI сформировал метаданные и ${analysis.clips.length} хайлайтов для ${video.twitch_video_id}.`);
    res.json(getVideoById(id));
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Ошибка обращения к Gemini AI.';
    addLog('error', 'worker-ai', `Ошибка AI-анализа ${video.twitch_video_id}: ${message}`);
    res.status(502).json({ error: message });
  }
});

apiRouter.get('/uploads', (_req, res) => {
  res.json(listUploadJobs());
});

apiRouter.get('/youtube/oauth/status', (_req, res) => {
  res.json(getYouTubeOAuthPublicInfo());
});

apiRouter.get('/youtube/oauth/url', (req, res) => {
  try {
    const requestedRedirect = typeof req.query?.redirect_uri === 'string' ? req.query.redirect_uri : undefined;
    res.json(buildYouTubeOAuthUrl(requestedRedirect));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'OAuth не настроен.' });
  }
});

apiRouter.post('/youtube/oauth/disconnect', (_req, res) => {
  clearStoredYouTubeTokens();
  addLog('info', 'youtube-oauth', 'OAuth-токены YouTube отключены администратором.');
  res.json(getYouTubeOAuthPublicInfo());
});

apiRouter.get('/settings', (_req, res) => {
  const s3Creds = getS3CredentialsStatus();
  const ftpCreds = getFtpCredentialsStatus();
  res.json({
    ...getSettings(),
    s3_credentials_configured: s3Creds.configured,
    s3_access_key_masked: s3Creds.accessKeyMasked,
    ftp_credentials_configured: ftpCreds.configured,
    ftp_password_masked: ftpCreds.userMasked ? '****' : null,
  });
});

apiRouter.put('/settings', (req, res) => {
  try {
    const body = req.body || {};
    const allowedQualities: DownloadQuality[] = ['best', '1080p', '720p', '480p', '360p'];
    const nextBackend =
      body.storage_backend === 's3'
        ? 's3'
        : body.storage_backend === 'ftp'
        ? 'ftp'
        : body.storage_backend === 'local'
        ? 'local'
        : undefined;

    const validatedBucket =
      typeof body.s3_bucket === 'string' ? validateS3BucketName(body.s3_bucket) : undefined;
    const validatedEndpoint =
      typeof body.s3_endpoint === 'string' ? validateS3EndpointUrl(body.s3_endpoint) : undefined;
    const validatedRegion =
      typeof body.s3_region === 'string' ? validateS3Region(body.s3_region) : undefined;

    const validatedFtpPassword =
      typeof body.ftp_password === 'string' && body.ftp_password.trim() && body.ftp_password !== '****'
        ? body.ftp_password.trim()
        : undefined;

    const updated = updateSettings({
      ai_clipping_enabled: body.ai_clipping_enabled !== undefined ? Boolean(body.ai_clipping_enabled) : undefined,
      download_quality: allowedQualities.includes(body.download_quality) ? body.download_quality : undefined,
      poll_interval_default: body.poll_interval_default !== undefined ? Number(body.poll_interval_default) : undefined,
      max_uploads_per_day: body.max_uploads_per_day !== undefined ? Number(body.max_uploads_per_day) : undefined,
      youtube_default_privacy: ['unlisted', 'private', 'public'].includes(body.youtube_default_privacy)
        ? body.youtube_default_privacy
        : undefined,
      retention_days: body.retention_days !== undefined ? Number(body.retention_days) : undefined,
      storage_backend: nextBackend,
      s3_bucket: validatedBucket,
      s3_endpoint: validatedEndpoint,
      s3_region: validatedRegion,
      s3_force_path_style:
        body.s3_force_path_style !== undefined ? Boolean(body.s3_force_path_style) : undefined,
      ftp_host: typeof body.ftp_host === 'string' ? sanitizeString(body.ftp_host, 128) : undefined,
      ftp_port: body.ftp_port !== undefined ? Number(body.ftp_port) : undefined,
      ftp_user: typeof body.ftp_user === 'string' ? sanitizeString(body.ftp_user, 64) : undefined,
      ...(validatedFtpPassword ? { ftp_password: validatedFtpPassword } : {}),
      ftp_secure: body.ftp_secure !== undefined ? Boolean(body.ftp_secure) : undefined,
      ftp_remote_dir: typeof body.ftp_remote_dir === 'string' ? sanitizeString(body.ftp_remote_dir, 200) : undefined,
      ftp_direct_stream:
        body.ftp_direct_stream !== undefined ? Boolean(body.ftp_direct_stream) : undefined,
      auto_upload_enabled:
        body.auto_upload_enabled !== undefined ? Boolean(body.auto_upload_enabled) : undefined,
      auto_delete_after_upload:
        body.auto_delete_after_upload !== undefined ? Boolean(body.auto_delete_after_upload) : undefined,
      youtube_channel_name:
        typeof body.youtube_channel_name === 'string' ? sanitizeString(body.youtube_channel_name, 128) : undefined,
      youtube_oauth_connected: body.youtube_oauth_connected !== undefined ? Boolean(body.youtube_oauth_connected) : undefined,
      youtube_daily_quota_limit:
        body.youtube_daily_quota_limit !== undefined ? Number(body.youtube_daily_quota_limit) : undefined,
      split_long_videos_enabled:
        body.split_long_videos_enabled !== undefined ? Boolean(body.split_long_videos_enabled) : undefined,
    });
    const s3Creds = getS3CredentialsStatus();
    const ftpCreds = getFtpCredentialsStatus();
    addLog(
      'info',
      'settings',
      `Настройки системы обновлены (хранилище: ${updated.storage_backend}, качество: ${updated.download_quality}, авто-YouTube: ${updated.auto_upload_enabled ? 'вкл' : 'выкл'}, разделение >12ч: ${updated.split_long_videos_enabled ? 'вкл' : 'выкл'}, авто-удаление: ${updated.auto_delete_after_upload ? 'вкл' : 'выкл'}, AI: ${updated.ai_clipping_enabled ? 'вкл' : 'выкл'}, TTL: ${updated.retention_days} дн.).`
    );
    res.json({
      ...updated,
      s3_credentials_configured: s3Creds.configured,
      s3_access_key_masked: s3Creds.accessKeyMasked,
      ftp_credentials_configured: ftpCreds.configured,
      ftp_password_masked: ftpCreds.userMasked ? '****' : null,
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Некорректные настройки хранилища.' });
  }
});

apiRouter.post('/system/s3-test', async (req, res) => {
  try {
    const current = getSettings();
    const body = req.body || {};
    const result = await testS3Connection({
      bucket: typeof body.s3_bucket === 'string' && body.s3_bucket.trim() ? body.s3_bucket : current.s3_bucket,
      endpoint: typeof body.s3_endpoint === 'string' && body.s3_endpoint.trim() ? body.s3_endpoint : current.s3_endpoint,
      region: typeof body.s3_region === 'string' && body.s3_region.trim() ? body.s3_region : current.s3_region,
      forcePathStyle:
        body.s3_force_path_style !== undefined ? Boolean(body.s3_force_path_style) : current.s3_force_path_style,
    });
    addLog('info', 'settings', result.message);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Ошибка проверки S3.' });
  }
});

apiRouter.post('/system/ftp-test', async (req, res) => {
  try {
    const current = getSettings();
    const body = req.body || {};
    const result = await testFtpConnection({
      host: typeof body.ftp_host === 'string' && body.ftp_host.trim() ? body.ftp_host : current.ftp_host,
      port: body.ftp_port !== undefined ? Number(body.ftp_port) : current.ftp_port,
      user: typeof body.ftp_user === 'string' && body.ftp_user.trim() ? body.ftp_user : current.ftp_user,
      password: typeof body.ftp_password === 'string' && body.ftp_password.trim() && body.ftp_password !== '****' ? body.ftp_password : current.ftp_password,
      secure: body.ftp_secure !== undefined ? Boolean(body.ftp_secure) : current.ftp_secure,
      remote_dir: typeof body.ftp_remote_dir === 'string' && body.ftp_remote_dir.trim() ? body.ftp_remote_dir : current.ftp_remote_dir,
    });
    addLog('info', 'settings', result.message);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Ошибка проверки FTP.' });
  }
});

apiRouter.post('/maintenance/cleanup-expired', async (_req, res) => {
  const result = await runRetentionCleanup();
  res.json(result);
});

apiRouter.post('/maintenance/clear-temporary', async (_req, res) => {
  const result = await clearTemporaryTables();
  res.json(result);
});

apiRouter.get('/docker-bundle/files', (_req, res) => {
  res.json(buildDockerBundleFiles());
});

apiRouter.get('/docker-bundle/download', async (_req, res) => {
  try {
    const buffer = await createDockerBundleZip();
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="twitch-youtube-docker-bundle.zip"');
    res.send(buffer);
  } catch {
    res.status(500).json({ error: 'Не удалось сформировать ZIP-архив.' });
  }
});

// Mount API on both /api and /twitch/api for reverse-proxy /twitch/ compatibility
app.use('/api', apiRouter);
app.use('/twitch/api', apiRouter);

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'custom',
    });

    const serveDevHtml = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
      try {
        const templatePath = path.resolve(process.cwd(), 'index.html');
        let template = fs.readFileSync(templatePath, 'utf-8');
        const targetUrl = req.originalUrl === '/' || req.originalUrl === '/twitch' ? '/twitch/' : req.originalUrl;
        template = await vite.transformIndexHtml(targetUrl, template);
        res.status(200).set({ 'Content-Type': 'text/html' }).end(template);
      } catch (e) {
        vite.ssrFixStacktrace(e as Error);
        next(e);
      }
    };

    app.get(['/', '/twitch'], serveDevHtml);
    app.use(vite.middlewares);

    app.use(async (req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api') || req.path.startsWith('/twitch/api')) {
        next();
        return;
      }
      await serveDevHtml(req, res, next);
    });
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use('/twitch', express.static(distDir, { index: false }));
    app.use(express.static(distDir, { index: false }));

    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api') || req.path.startsWith('/twitch/api')) {
        next();
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const PORT = 3000;
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Twitch -> YouTube Admin Server running on http://0.0.0.0:${PORT}/twitch/`);
  });
}

startServer();
