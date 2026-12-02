import path from 'node:path';

const ALLOWED_TWITCH_HOSTS = new Set([
  'twitch.tv',
  'www.twitch.tv',
  'm.twitch.tv',
  'clips.twitch.tv',
]);

export interface ParsedTwitchUrl {
  normalizedUrl: string;
  kind: 'channel' | 'video' | 'clip';
  channelSlug?: string;
  twitchVideoId?: string;
}

export function validateTwitchUrl(rawUrl: string): ParsedTwitchUrl {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 512) {
    throw new Error('Введите корректный URL Twitch длиной до 512 символов.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Некорректный формат URL. Пример: https://www.twitch.tv/channel_name');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Разрешены только протоколы http и https.');
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_TWITCH_HOSTS.has(host)) {
    throw new Error('Разрешены только домены twitch.tv и clips.twitch.tv.');
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length === 0) {
    throw new Error('Укажите путь к каналу или видео Twitch.');
  }

  // clips.twitch.tv/<ClipSlug>
  if (host === 'clips.twitch.tv') {
    const clipSlug = segments[0];
    if (!/^[a-zA-Z0-9_-]{3,120}$/.test(clipSlug)) {
      throw new Error('Некорректный идентификатор клипа Twitch.');
    }
    return {
      normalizedUrl: `https://clips.twitch.tv/${clipSlug}`,
      kind: 'clip',
      twitchVideoId: `clip_${clipSlug}`,
    };
  }

  // twitch.tv/videos/<NumericId>
  if (segments[0] === 'videos' && segments[1]) {
    const videoId = segments[1];
    if (!/^\d{4,20}$/.test(videoId)) {
      throw new Error('Некорректный идентификатор VOD Twitch.');
    }
    return {
      normalizedUrl: `https://www.twitch.tv/videos/${videoId}`,
      kind: 'video',
      twitchVideoId: `v${videoId}`,
    };
  }

  // twitch.tv/<channel>/clip/<ClipSlug>
  if (segments.length >= 3 && segments[1] === 'clip') {
    const channelSlug = segments[0].toLowerCase();
    const clipSlug = segments[2];
    if (!/^[a-zA-Z0-9_]{2,40}$/.test(channelSlug) || !/^[a-zA-Z0-9_-]{3,120}$/.test(clipSlug)) {
      throw new Error('Некорректная ссылка на клип канала Twitch.');
    }
    return {
      normalizedUrl: `https://www.twitch.tv/${channelSlug}/clip/${clipSlug}`,
      kind: 'clip',
      channelSlug,
      twitchVideoId: `clip_${clipSlug}`,
    };
  }

  // twitch.tv/<channel>(/videos)?
  const channelSlug = segments[0].toLowerCase();
  if (!/^[a-zA-Z0-9_]{2,40}$/.test(channelSlug)) {
    throw new Error('Некорректное имя канала Twitch.');
  }
  const reserved = new Set(['directory', 'downloads', 'jobs', 'p', 'settings', 'subscriptions', 'turbo']);
  if (reserved.has(channelSlug)) {
    throw new Error('Укажите ссылку на конкретный канал или видео Twitch.');
  }

  return {
    normalizedUrl: `https://www.twitch.tv/${channelSlug}`,
    kind: 'channel',
    channelSlug,
  };
}

export function resolveSafeStoragePath(baseDir: string, relativeOrFilePath: string): string {
  const normalizedBase = path.resolve(baseDir);
  const candidate = path.isAbsolute(relativeOrFilePath)
    ? path.resolve(relativeOrFilePath)
    : path.resolve(normalizedBase, relativeOrFilePath);

  if (candidate !== normalizedBase && !candidate.startsWith(normalizedBase + path.sep)) {
    throw new Error('Недопустимый путь к файлу вне директории хранилища.');
  }
  return candidate;
}

export function sanitizeString(value: unknown, maxLength = 255): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLength);
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '::' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  // IPv6 private/link-local blocks (fc00::/7, fe80::/10)
  if (host.includes(':')) {
    const first = host.split(':')[0];
    if (first.startsWith('fc') || first.startsWith('fd') || first.startsWith('fe8') || first.startsWith('fe9') || first.startsWith('fea') || first.startsWith('feb')) {
      return true;
    }
    return false;
  }

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4Match) return false;
  const [, aStr, bStr] = ipv4Match;
  const a = Number(aStr);
  const b = Number(bStr);

  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 cloud metadata / link-local
  if (a === 0) return true; // 0.0.0.0/8
  return false;
}

export function validateS3EndpointUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (trimmed.length > 256) {
    throw new Error('S3 Endpoint URL не должен превышать 256 символов.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Некорректный формат S3 Endpoint URL (пример: https://storage.yandexcloud.net).');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('S3 Endpoint URL должен использовать протокол https:// (или http://).');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Не передавайте логин/пароль внутри S3 Endpoint URL.');
  }

  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error('Указанный S3 Endpoint хост заблокирован политикой безопасности (локальные и metadata-адреса запрещены).');
  }

  return `${parsed.protocol}//${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`.replace(/\/+$/, '');
}

export function validateS3BucketName(rawBucket: string): string {
  const trimmed = rawBucket.trim();
  if (!trimmed) return '';
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(trimmed) || trimmed.includes('..')) {
    throw new Error('Некорректное имя S3 Bucket (допустимы строчные латинские буквы, цифры, дефис и точка, 3–63 символа).');
  }
  return trimmed;
}

export function validateS3Region(rawRegion: string): string {
  const trimmed = rawRegion.trim();
  if (!trimmed) return 'ru-central1';
  if (!/^[a-z0-9-]{2,40}$/.test(trimmed)) {
    throw new Error('Некорректный S3 Region (например: ru-central1, ru-1, us-east-1, auto).');
  }
  return trimmed;
}

