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
