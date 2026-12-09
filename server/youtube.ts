import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { addLog, db, getSettings, updateSettings } from './db.ts';
import { headFtpObject, streamFtpFileInChunks } from './ftp.ts';
import { headS3Object, readS3ObjectRange } from './s3.ts';
import type { Video } from '../src/types.ts';

const OAUTH_STATE_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const TOKEN_ENCRYPTION_KEY = crypto
  .createHash('sha256')
  .update(process.env.TOKEN_ENCRYPTION_SECRET || process.env.SESSION_SECRET || 'twitch-youtube-local-key-v1')
  .digest();

const YOUTUBE_SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
].join(' ');

export interface YouTubeClientConfig {
  source: 'server_env' | 'server_file' | 'unconfigured';
  clientId?: string;
  clientSecret?: string;
  projectId?: string;
  redirectUris: string[];
}

interface StoredOAuthTokens {
  access_token: string;
  refresh_token?: string;
  expiry_date: number;
  channel_id?: string;
  channel_title?: string;
}

function readSecretJsonFile(): {
  clientId: string;
  clientSecret: string;
  projectId?: string;
  redirectUris: string[];
} | null {
  const configured = process.env.YOUTUBE_CREDENTIALS_FILE?.trim();
  const candidates = configured
    ? [path.resolve(configured)]
    : [path.resolve(process.cwd(), '.server-secrets', 'youtube_client_secret.json')];

  const publicDir = path.resolve(process.cwd(), 'public') + path.sep;
  const distDir = path.resolve(process.cwd(), 'dist') + path.sep;

  for (const filePath of candidates) {
    if (filePath.startsWith(publicDir) || filePath.startsWith(distDir)) continue;
    if (!fs.existsSync(filePath)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
        web?: {
          client_id?: string;
          client_secret?: string;
          project_id?: string;
          redirect_uris?: string[];
        };
        installed?: {
          client_id?: string;
          client_secret?: string;
          project_id?: string;
          redirect_uris?: string[];
        };
      };
      const block = raw.web || raw.installed;
      if (block?.client_id && block?.client_secret) {
        return {
          clientId: block.client_id.trim(),
          clientSecret: block.client_secret.trim(),
          projectId: block.project_id?.trim(),
          redirectUris: Array.isArray(block.redirect_uris) ? block.redirect_uris : [],
        };
      }
    } catch {
      // Ignore malformed file
    }
  }
  return null;
}

export function resolveYouTubeClientConfig(): YouTubeClientConfig {
  const envClientId = process.env.YOUTUBE_CLIENT_ID?.trim();
  const envClientSecret = process.env.YOUTUBE_CLIENT_SECRET?.trim();
  const envRedirect = process.env.YOUTUBE_REDIRECT_URI?.trim();

  if (envClientId && envClientSecret) {
    return {
      source: 'server_env',
      clientId: envClientId,
      clientSecret: envClientSecret,
      redirectUris: envRedirect ? [envRedirect] : [],
    };
  }

  const fileCfg = readSecretJsonFile();
  if (fileCfg) {
    return {
      source: 'server_file',
      clientId: fileCfg.clientId,
      clientSecret: fileCfg.clientSecret,
      projectId: fileCfg.projectId,
      redirectUris: envRedirect ? [envRedirect, ...fileCfg.redirectUris] : fileCfg.redirectUris,
    };
  }

  return { source: 'unconfigured', redirectUris: [] };
}

function encryptJson(obj: unknown): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', TOKEN_ENCRYPTION_KEY, iv);
  const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64'),
  });
}

function decryptJson<T>(raw: string): T | null {
  try {
    const parsed = JSON.parse(raw) as { iv: string; tag: string; data: string };
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      TOKEN_ENCRYPTION_KEY,
      Buffer.from(parsed.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(parsed.data, 'base64')),
      decipher.final(),
    ]);
    return JSON.parse(decrypted.toString('utf8')) as T;
  } catch {
    return null;
  }
}

export function getStoredYouTubeTokens(): StoredOAuthTokens | null {
  const row = db
    .prepare("SELECT value_json FROM settings WHERE key = 'youtube_oauth_tokens'")
    .get() as { value_json: string } | undefined;
  if (!row) return null;
  return decryptJson<StoredOAuthTokens>(row.value_json);
}

export function saveStoredYouTubeTokens(tokens: StoredOAuthTokens): void {
  const encrypted = encryptJson(tokens);
  const ts = new Date().toISOString();
  db.prepare(
    `INSERT INTO settings (key, value_json, updated_at)
     VALUES ('youtube_oauth_tokens', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  ).run(encrypted, ts);
}

export function clearStoredYouTubeTokens(): void {
  db.prepare("DELETE FROM settings WHERE key = 'youtube_oauth_tokens'").run();
  updateSettings({ youtube_oauth_connected: false });
}

export function getYouTubeOAuthPublicInfo() {
  const cfg = resolveYouTubeClientConfig();
  const tokens = getStoredYouTubeTokens();
  const settings = getSettings();

  const maskedId = cfg.clientId
    ? `${cfg.clientId.slice(0, 14)}...${cfg.clientId.slice(-26)}`
    : null;

  return {
    client_configured: cfg.source !== 'unconfigured',
    config_source: cfg.source,
    project_id: cfg.projectId || null,
    client_id_masked: maskedId,
    configured_redirect_uris: cfg.redirectUris,
    oauth_connected: Boolean(tokens?.access_token) || settings.youtube_oauth_connected,
    has_refresh_token: Boolean(tokens?.refresh_token),
    channel_id: tokens?.channel_id || null,
    channel_title: tokens?.channel_title || settings.youtube_channel_name,
    default_privacy: settings.youtube_default_privacy,
  };
}

function isAllowedRedirectUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.pathname !== '/twitch/api/youtube/oauth/callback' &&
      parsed.pathname !== '/api/youtube/oauth/callback'
    ) {
      return false;
    }
    if (host === 'igrovoikompas.ru' || host === 'www.igrovoikompas.ru') return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    if (host.endsWith('.run.app')) return parsed.protocol === 'https:';
    if (host === 'localhost' || host === '127.0.0.1') return true;
    return false;
  } catch {
    return false;
  }
}

export function buildYouTubeOAuthUrl(requestedRedirectUri?: string): { url: string; redirectUri: string } {
  const cfg = resolveYouTubeClientConfig();
  if (!cfg.clientId || !cfg.clientSecret) {
    throw new Error('OAuth-клиент YouTube не настроен на сервере (.server-secrets/youtube_client_secret.json или YOUTUBE_CLIENT_ID/SECRET).');
  }

  let redirectUri = cfg.redirectUris[0] || 'https://igrovoikompas.ru/twitch/api/youtube/oauth/callback';
  if (requestedRedirectUri && isAllowedRedirectUri(requestedRedirectUri)) {
    redirectUri = requestedRedirectUri;
  } else if (process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL') {
    const appBase = process.env.APP_URL.replace(/\/+$/, '');
    const candidate = `${appBase}/twitch/api/youtube/oauth/callback`;
    if (cfg.redirectUris.includes(candidate)) {
      redirectUri = candidate;
    }
  }

  const statePayload = Buffer.from(
    JSON.stringify({
      r: redirectUri,
      exp: Date.now() + 10 * 60 * 1000,
    })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', OAUTH_STATE_SECRET).update(statePayload).digest('base64url');
  const state = `${statePayload}.${sig}`;

  const params = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    scope: YOUTUBE_SCOPES,
    state,
  });

  return {
    url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
    redirectUri,
  };
}

export function verifyOAuthState(state: string): { redirectUri: string } {
  const parts = state.split('.');
  if (parts.length !== 2) {
    throw new Error('Некорректный параметр state OAuth.');
  }
  const [payload, sig] = parts;
  const expected = crypto.createHmac('sha256', OAUTH_STATE_SECRET).update(payload).digest('base64url');
  const bufA = Buffer.from(sig);
  const bufB = Buffer.from(expected);
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    throw new Error('Недействительная подпись state OAuth.');
  }

  const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
    r?: string;
    exp?: number;
  };
  if (!parsed.r || !parsed.exp || parsed.exp < Date.now() || !isAllowedRedirectUri(parsed.r)) {
    throw new Error('Срок действия OAuth state истёк.');
  }
  return { redirectUri: parsed.r };
}

export async function exchangeCodeForYouTubeTokens(code: string, redirectUri: string): Promise<{
  channelTitle: string;
  channelId: string;
}> {
  const cfg = resolveYouTubeClientConfig();
  if (!cfg.clientId || !cfg.clientSecret) {
    throw new Error('OAuth-клиент YouTube не настроен на сервере.');
  }

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });

  const tokenJson = (await tokenRes.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!tokenRes.ok || !tokenJson.access_token) {
    throw new Error(tokenJson.error_description || tokenJson.error || 'Не удалось обменять OAuth code на токен.');
  }

  // Fetch authenticated YouTube channel metadata
  let channelTitle = getSettings().youtube_channel_name;
  let channelId = 'UC_connected';
  try {
    const chRes = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });
    if (chRes.ok) {
      const chJson = (await chRes.json()) as {
        items?: Array<{ id?: string; snippet?: { title?: string } }>;
      };
      const first = chJson.items?.[0];
      if (first?.id) channelId = first.id;
      if (first?.snippet?.title) channelTitle = first.snippet.title;
    }
  } catch {
    // Keep default channel label if channels.list fails
  }

  const previous = getStoredYouTubeTokens();
  saveStoredYouTubeTokens({
    access_token: tokenJson.access_token,
    refresh_token: tokenJson.refresh_token || previous?.refresh_token,
    expiry_date: Date.now() + Number(tokenJson.expires_in || 3600) * 1000,
    channel_id: channelId,
    channel_title: channelTitle,
  });

  updateSettings({
    youtube_oauth_connected: true,
    youtube_channel_name: channelTitle,
  });

  addLog('info', 'youtube-oauth', `Подключён YouTube-канал "${channelTitle}" (${channelId}). Токены зашифрованы в БД.`);
  return { channelTitle, channelId };
}

async function getValidAccessToken(): Promise<string | null> {
  const tokens = getStoredYouTubeTokens();
  if (!tokens?.access_token) return null;

  if (tokens.expiry_date > Date.now() + 60_000) {
    return tokens.access_token;
  }

  if (!tokens.refresh_token) return null;
  const cfg = resolveYouTubeClientConfig();
  if (!cfg.clientId || !cfg.clientSecret) return null;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      refresh_token: tokens.refresh_token,
      grant_type: 'refresh_token',
    }),
  });

  if (!res.ok) return null;
  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) return null;

  saveStoredYouTubeTokens({
    ...tokens,
    access_token: data.access_token,
    expiry_date: Date.now() + Number(data.expires_in || 3600) * 1000,
  });
  return data.access_token;
}

export async function uploadVideoToYouTubeReal(
  video: Video,
  resolvedFilePath: string | null
): Promise<{ youtubeVideoId: string }> {
  const settings = getSettings();
  const isS3 = video.storage_driver === 's3';
  const isFtp = video.storage_driver === 'ftp';
  const s3Cfg = {
    bucket: settings.s3_bucket,
    endpoint: settings.s3_endpoint,
    region: settings.s3_region,
    forcePathStyle: settings.s3_force_path_style,
  };
  const ftpCfg = {
    host: settings.ftp_host,
    port: settings.ftp_port,
    user: settings.ftp_user,
    password: settings.ftp_password,
    secure: settings.ftp_secure,
    remote_dir: settings.ftp_remote_dir,
  };

  let totalSize = 0;
  if (isS3) {
    if (!video.local_path) {
      throw new Error('Ключ S3-объекта не указан. Скачайте видео заново.');
    }
    const head = await headS3Object(s3Cfg, video.local_path);
    if (!head.exists) {
      throw new Error('Видеофайл не найден в S3-бакете. Скачайте видео заново.');
    }
    totalSize = head.sizeBytes;
  } else if (isFtp) {
    if (!video.local_path) {
      throw new Error('Имя FTP-файла не указано. Скачайте видео заново.');
    }
    const head = await headFtpObject(ftpCfg, video.local_path);
    if (!head.exists) {
      throw new Error(`Видеофайл ${video.local_path} не найден на FTP-сервере ${settings.ftp_host}. Скачайте видео заново.`);
    }
    totalSize = head.sizeBytes;
  } else {
    if (!resolvedFilePath || !fs.existsSync(resolvedFilePath)) {
      throw new Error('Локальный видеофайл не найден на диске. Скачайте видео заново.');
    }
    totalSize = fs.statSync(resolvedFilePath).size;
  }

  if (totalSize < 1024) {
    throw new Error(
      `Видеофайл слишком мал (${totalSize} байт) и не является видеофайлом. Сбросьте статус и скачайте через yt-dlp заново.`
    );
  }

  const accessToken = await getValidAccessToken();
  if (!accessToken) {
    throw new Error(
      'YouTube OAuth 2.0 не подключён или токен истёк. Подключите канал во вкладке «Загрузки YouTube».'
    );
  }

  const metadata = {
    snippet: {
      title: (video.youtube_title || video.title).slice(0, 100),
      description: video.youtube_description || `Twitch source: ${video.source_url}`,
      tags: video.youtube_tags,
      categoryId: '20',
    },
    status: {
      privacyStatus: video.youtube_privacy || 'unlisted',
    },
  };

  const initRes = await fetch(
    'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(totalSize),
        'X-Upload-Content-Type': 'video/mp4',
      },
      body: JSON.stringify(metadata),
    }
  );

  if (!initRes.ok) {
    const errText = await initRes.text();
    throw new Error(`YouTube API (${initRes.status}): ${errText.slice(0, 240)}`);
  }

  const uploadUrl = initRes.headers.get('location');
  if (!uploadUrl) {
    throw new Error('YouTube API не вернул URL для resumable-загрузки.');
  }
  const targetUploadUrl: string = uploadUrl;

  // Stream upload in 8 MiB chunks (multiple of 256 KiB required by Google Resumable Upload API)
  const chunkSize = 8 * 1024 * 1024;

  async function uploadYouTubeChunkWithRetry(slice: Buffer, offset: number): Promise<string | null> {
    const bytesRead = slice.length;
    const end = offset + bytesRead - 1;
    const payload = new Uint8Array(slice);

    for (let attempt = 0; ; attempt += 1) {
      try {
        const putRes = await fetch(targetUploadUrl, {
          method: 'PUT',
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Length': String(bytesRead),
            'Content-Range': `bytes ${offset}-${end}/${totalSize}`,
          },
          body: payload,
          signal: AbortSignal.timeout(180_000),
        });

        if (putRes.status === 308) {
          return null;
        }

        if (putRes.status >= 500 && attempt < 3) {
          await new Promise((r) => setTimeout(r, (attempt + 1) * 3_000));
          continue;
        }

        if (!putRes.ok) {
          const errText = await putRes.text();
          throw new Error(`Ошибка передачи фрагмента на YouTube (${putRes.status}): ${errText.slice(0, 240)}`);
        }

        const uploaded = (await putRes.json()) as { id?: string };
        if (!uploaded.id) {
          throw new Error('YouTube API завершил загрузку, но не вернул ID видео.');
        }
        return uploaded.id;
      } catch (err) {
        const isAbortOrNet =
          err instanceof Error &&
          (err.name === 'TimeoutError' ||
            err.name === 'AbortError' ||
            err.message.toLowerCase().includes('fetch failed') ||
            err.message.toLowerCase().includes('econnreset') ||
            err.message.toLowerCase().includes('socket'));
        if (isAbortOrNet && attempt < 3) {
          await new Promise((r) => setTimeout(r, (attempt + 1) * 3_000));
          continue;
        }
        throw err;
      }
    }
  }

  if (isFtp && video.local_path) {
    let uploadedVideoId: string | null = null;
    await streamFtpFileInChunks(
      ftpCfg,
      video.local_path,
      chunkSize,
      async (slice, offset) => {
        const resultId = await uploadYouTubeChunkWithRetry(slice, offset);
        if (resultId) {
          uploadedVideoId = resultId;
        }
      },
      {
        onRetry: (attempt, offset, errorMessage) => {
          addLog(
            'warning',
            'worker-upload',
            `${video.twitch_video_id}: сбой FTP-потока (${errorMessage}) на смещении ${(offset / (1024 * 1024)).toFixed(1)} МБ — автоповтор #${attempt}...`
          );
        },
      }
    );

    if (uploadedVideoId) {
      return { youtubeVideoId: uploadedVideoId };
    }
    throw new Error('Не удалось завершить потоковую загрузку файла с FTP на YouTube.');
  }

  const fd = !isS3 && resolvedFilePath ? fs.openSync(resolvedFilePath, 'r') : null;
  try {
    let offset = 0;
    while (offset < totalSize) {
      const length = Math.min(chunkSize, totalSize - offset);
      let slice: Buffer;
      if (isS3 && video.local_path) {
        slice = await readS3ObjectRange(s3Cfg, video.local_path, offset, offset + length - 1);
      } else if (fd !== null) {
        const buffer = Buffer.allocUnsafe(length);
        const bytesRead = fs.readSync(fd, buffer, 0, length, offset);
        slice = bytesRead === length ? buffer : buffer.subarray(0, bytesRead);
      } else {
        throw new Error('Источник файла для загрузки недоступен.');
      }

      const resultId = await uploadYouTubeChunkWithRetry(slice, offset);
      if (resultId) {
        return { youtubeVideoId: resultId };
      }
      offset += slice.length;
    }
  } finally {
    if (fd !== null) {
      fs.closeSync(fd);
    }
  }

  throw new Error('Не удалось завершить загрузку файла на YouTube.');
}
