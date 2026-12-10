import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough, Transform } from 'node:stream';
import { promisify } from 'node:util';
import { addLog, db, getSettings, getVideoById, STORAGE_DIR } from './db.ts';
import { uploadFileToS3 } from './s3.ts';
import {
  acquireFtpTransferSlot,
  deleteFtpObject,
  headFtpObject,
  isTransientFtpError,
  uploadFileToFtp,
  uploadStreamToFtp,
} from './ftp.ts';
import { resolveSafeStoragePath, sanitizeString, validateTwitchUrl } from './security.ts';
import type {
  DiskSpaceInfo,
  DownloadQuality,
  Video,
  VideoEstimateOption,
  VideoEstimateResponse,
} from '../src/types.ts';

const execFileAsync = promisify(execFile);

export interface MediaCapabilities {
  ytDlpInstalled: boolean;
  ytDlpCommand: string | null;
  ffmpegInstalled: boolean;
}

export interface LocalMediaProbeResult {
  isPlayable: boolean;
  resolution: string | null;
  fps: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  bitrateKbps: number | null;
  durationSeconds: number | null;
  summaryLabel: string | null;
}

export function buildYtDlpFormatSelector(quality: DownloadQuality): string {
  switch (quality) {
    case '1080p':
      return 'bv*[height<=1080]+ba/b[height<=1080]/best[height<=1080]/bv*+ba/b';
    case '720p':
      return 'bv*[height<=720]+ba/b[height<=720]/best[height<=720]/bv*+ba/b';
    case '480p':
      return 'bv*[height<=480]+ba/b[height<=480]/best[height<=480]/bv*+ba/b';
    case '360p':
      return 'bv*[height<=360]+ba/b[height<=360]/best[height<=360]/bv*+ba/b';
    case 'best':
    default:
      return 'bv*+ba/b';
  }
}

let cachedYtDlp: { bin: string; baseArgs: string[] } | null | undefined;

export async function resolveYtDlp(): Promise<{ bin: string; baseArgs: string[] } | null> {
  if (cachedYtDlp !== undefined) return cachedYtDlp;

  try {
    await execFileAsync('yt-dlp', ['--version'], { timeout: 4000 });
    cachedYtDlp = { bin: 'yt-dlp', baseArgs: [] };
    return cachedYtDlp;
  } catch {
    // Try python3 -m yt_dlp
  }

  try {
    await execFileAsync('python3', ['-m', 'yt_dlp', '--version'], { timeout: 4000 });
    cachedYtDlp = { bin: 'python3', baseArgs: ['-m', 'yt_dlp'] };
    return cachedYtDlp;
  } catch {
    cachedYtDlp = null;
    return null;
  }
}

export async function getMediaCapabilities(): Promise<MediaCapabilities> {
  cachedYtDlp = undefined; // re-check cleanly
  const ytdlp = await resolveYtDlp();
  let ffmpegInstalled = false;
  try {
    await execFileAsync('ffmpeg', ['-version'], { timeout: 4000 });
    ffmpegInstalled = true;
  } catch {
    ffmpegInstalled = false;
  }

  return {
    ytDlpInstalled: Boolean(ytdlp),
    ytDlpCommand: ytdlp ? [ytdlp.bin, ...ytdlp.baseArgs].join(' ') : null,
    ffmpegInstalled,
  };
}

function parseFrameRate(raw?: string): number | null {
  if (!raw || !raw.includes('/')) {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
  }
  const [numStr, denStr] = raw.split('/');
  const num = Number(numStr);
  const den = Number(denStr);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return null;
  const val = num / den;
  return val > 0 ? Math.round(val) : null;
}

export async function probeLocalMediaFile(fullPath: string): Promise<LocalMediaProbeResult> {
  if (!fs.existsSync(fullPath)) {
    return {
      isPlayable: false,
      resolution: null,
      fps: null,
      videoCodec: null,
      audioCodec: null,
      bitrateKbps: null,
      durationSeconds: null,
      summaryLabel: null,
    };
  }

  const stat = fs.statSync(fullPath);
  if (stat.size < 1024) {
    return {
      isPlayable: false,
      resolution: null,
      fps: null,
      videoCodec: null,
      audioCodec: null,
      bitrateKbps: null,
      durationSeconds: null,
      summaryLabel: null,
    };
  }

  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', fullPath],
      { timeout: 8000 }
    );
    const parsed = JSON.parse(stdout || '{}') as {
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
        avg_frame_rate?: string;
        r_frame_rate?: string;
      }>;
      format?: {
        duration?: string;
        bit_rate?: string;
      };
    };

    const videoStream = parsed.streams?.find((s) => s.codec_type === 'video');
    const audioStream = parsed.streams?.find((s) => s.codec_type === 'audio');
    const width = videoStream?.width ? Number(videoStream.width) : 0;
    const height = videoStream?.height ? Number(videoStream.height) : 0;
    const resolution = width > 0 && height > 0 ? `${width}×${height}` : null;
    const fps = parseFrameRate(videoStream?.avg_frame_rate || videoStream?.r_frame_rate);
    const bitrateKbps = parsed.format?.bit_rate ? Math.round(Number(parsed.format.bit_rate) / 1000) : null;
    const durationSeconds = parsed.format?.duration ? Math.round(Number(parsed.format.duration)) : null;

    const summaryParts = [
      resolution,
      fps ? `${fps} fps` : null,
      videoStream?.codec_name ? videoStream.codec_name.toUpperCase() : null,
    ].filter(Boolean);

    return {
      isPlayable: Boolean(videoStream),
      resolution,
      fps,
      videoCodec: videoStream?.codec_name || null,
      audioCodec: audioStream?.codec_name || null,
      bitrateKbps,
      durationSeconds,
      summaryLabel: summaryParts.length > 0 ? summaryParts.join(' · ') : null,
    };
  } catch {
    // ffprobe unavailable or non-media binary; check MP4 ftyp header fallback
    try {
      const fd = fs.openSync(fullPath, 'r');
      const header = Buffer.alloc(16);
      fs.readSync(fd, header, 0, 16, 0);
      fs.closeSync(fd);
      const looksLikeMp4 = header.includes(Buffer.from('ftyp')) || header.slice(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
      return {
        isPlayable: looksLikeMp4,
        resolution: null,
        fps: null,
        videoCodec: null,
        audioCodec: null,
        bitrateKbps: null,
        durationSeconds: null,
        summaryLabel: null,
      };
    } catch {
      return {
        isPlayable: false,
        resolution: null,
        fps: null,
        videoCodec: null,
        audioCodec: null,
        bitrateKbps: null,
        durationSeconds: null,
        summaryLabel: null,
      };
    }
  }
}

export function getDiskSpaceInfo(): DiskSpaceInfo {
  let freeBytes = 0;
  let totalBytes = 0;
  try {
    const stats = fs.statfsSync(STORAGE_DIR);
    const bsize = Number(stats.bsize || 4096);
    freeBytes = Number(stats.bavail ?? stats.bfree ?? 0) * bsize;
    totalBytes = Number(stats.blocks ?? 0) * bsize;
  } catch {
    freeBytes = 0;
    totalBytes = 0;
  }

  let storageUsedBytes = 0;
  try {
    for (const file of fs.readdirSync(STORAGE_DIR)) {
      try {
        const st = fs.statSync(path.join(STORAGE_DIR, file));
        if (st.isFile()) storageUsedBytes += st.size;
      } catch {
        // ignore unreadable entries
      }
    }
  } catch {
    storageUsedBytes = 0;
  }

  return {
    free_bytes: freeBytes,
    total_bytes: totalBytes,
    storage_used_bytes: storageUsedBytes,
  };
}

interface YtDlpFormatEntry {
  format_id?: string;
  height?: number;
  width?: number;
  fps?: number;
  tbr?: number;
  vbr?: number;
  abr?: number;
  filesize?: number;
  filesize_approx?: number;
  vcodec?: string;
  acodec?: string;
}

const QUALITY_META: Array<{
  quality: DownloadQuality;
  label: string;
  maxHeight: number;
  fallbackKbps: number;
}> = [
  { quality: 'best', label: 'Максимальное (Source)', maxHeight: 9999, fallbackKbps: 6500 },
  { quality: '1080p', label: 'До 1080p (Full HD)', maxHeight: 1080, fallbackKbps: 5500 },
  { quality: '720p', label: 'До 720p (HD)', maxHeight: 720, fallbackKbps: 3000 },
  { quality: '480p', label: 'До 480p (SD)', maxHeight: 480, fallbackKbps: 1400 },
  { quality: '360p', label: 'До 360p', maxHeight: 360, fallbackKbps: 800 },
];

export async function estimateTwitchVideoSizes(sourceUrl: string): Promise<VideoEstimateResponse> {
  const parsedUrl = validateTwitchUrl(sourceUrl);
  if (parsedUrl.kind === 'channel' || !parsedUrl.twitchVideoId) {
    throw new Error('Укажите прямую ссылку на VOD или клип Twitch (например, https://www.twitch.tv/videos/2322554810).');
  }

  const disk = getDiskSpaceInfo();
  const ytdlp = await resolveYtDlp();
  const safetyReserveBytes = 256 * 1024 * 1024; // 256 MB safety buffer

  let title: string | null = null;
  let durationSeconds: number | null = null;
  let formats: YtDlpFormatEntry[] = [];
  let warning: string | null = null;

  if (ytdlp) {
    try {
      const { stdout } = await execFileAsync(
        ytdlp.bin,
        [...ytdlp.baseArgs, '--dump-single-json', '--no-playlist', parsedUrl.normalizedUrl],
        { timeout: 25000 }
      );
      const info = JSON.parse(stdout || '{}') as {
        title?: string;
        duration?: number;
        formats?: YtDlpFormatEntry[];
      };
      title = info.title ? sanitizeString(info.title, 200) : null;
      durationSeconds = info.duration ? Math.max(0, Math.round(Number(info.duration))) : null;
      formats = Array.isArray(info.formats) ? info.formats : [];
    } catch (err) {
      warning =
        err instanceof Error
          ? `Не удалось получить форматы с Twitch через yt-dlp: ${err.message.slice(0, 180)}`
          : 'Не удалось получить метаданные видео с Twitch.';
    }
  } else {
    warning =
      'На этом сервере не установлен yt-dlp — расчёт точных форматов с Twitch недоступен, показан объём свободного места на диске.';
  }

  // Pick best audio-only bitrate if Twitch separates audio
  const audioOnlyFormats = formats.filter((f) => f.vcodec === 'none' && f.acodec && f.acodec !== 'none');
  const bestAudioKbps = audioOnlyFormats.reduce((max, f) => Math.max(max, Number(f.abr || f.tbr || 0)), 0);

  const estimates: VideoEstimateOption[] = QUALITY_META.map((tier) => {
    const eligibleVideoFormats = formats.filter((f) => {
      const h = Number(f.height || 0);
      const hasVideo = f.vcodec !== 'none' && h > 0;
      return hasVideo && h <= tier.maxHeight;
    });

    eligibleVideoFormats.sort((a, b) => {
      const hDiff = Number(b.height || 0) - Number(a.height || 0);
      if (hDiff !== 0) return hDiff;
      const fpsDiff = Number(b.fps || 0) - Number(a.fps || 0);
      if (fpsDiff !== 0) return fpsDiff;
      return Number(b.tbr || b.vbr || 0) - Number(a.tbr || a.vbr || 0);
    });

    const picked = eligibleVideoFormats[0];
    let estimatedBytes: number | null = null;
    let isExact = false;
    let resolutionLabel: string | null = null;

    if (picked) {
      const h = Number(picked.height || 0);
      const fps = picked.fps ? Math.round(Number(picked.fps)) : null;
      resolutionLabel = h > 0 ? `${h}p${fps && fps >= 45 ? fps : ''}` : null;

      const directSize = Number(picked.filesize || picked.filesize_approx || 0);
      if (directSize > 0) {
        estimatedBytes = Math.round(directSize);
        isExact = true;
      } else {
        const pickedTbr = Number(picked.tbr || 0) || Number(picked.vbr || 0) + (picked.acodec === 'none' ? bestAudioKbps : Number(picked.abr || 0));
        const effectiveKbps = pickedTbr > 0 ? pickedTbr : tier.fallbackKbps;
        if (durationSeconds && durationSeconds > 0) {
          estimatedBytes = Math.round(((effectiveKbps * 1000) / 8) * durationSeconds);
          isExact = pickedTbr > 0;
        }
      }
    } else if (durationSeconds && durationSeconds > 0) {
      estimatedBytes = Math.round(((tier.fallbackKbps * 1000) / 8) * durationSeconds);
      resolutionLabel = tier.quality === 'best' ? 'Source' : tier.quality;
    }

    const fitsOnDisk =
      estimatedBytes !== null && disk.free_bytes > 0
        ? estimatedBytes <= Math.max(0, disk.free_bytes - safetyReserveBytes)
        : null;

    return {
      quality: tier.quality,
      label: tier.label,
      resolution_label: resolutionLabel,
      estimated_bytes: estimatedBytes,
      fits_on_disk: fitsOnDisk,
      is_exact: isExact,
    };
  });

  return {
    normalized_url: parsedUrl.normalizedUrl,
    twitch_video_id: parsedUrl.twitchVideoId,
    title,
    duration_seconds: durationSeconds,
    yt_dlp_available: Boolean(ytdlp),
    disk,
    estimates,
    warning,
  };
}

export async function probeTwitchVideoMetadata(sourceUrl: string): Promise<{
  title?: string;
  durationSeconds?: number;
} | null> {
  validateTwitchUrl(sourceUrl);
  const ytdlp = await resolveYtDlp();
  if (!ytdlp) return null;

  try {
    const { stdout } = await execFileAsync(
      ytdlp.bin,
      [...ytdlp.baseArgs, '--dump-single-json', '--no-playlist', sourceUrl],
      { timeout: 20000 }
    );
    const parsed = JSON.parse(stdout || '{}') as { title?: string; duration?: number };
    return {
      title: parsed.title ? sanitizeString(parsed.title, 200) : undefined,
      durationSeconds: parsed.duration ? Math.max(0, Math.round(Number(parsed.duration))) : undefined,
    };
  } catch {
    return null;
  }
}

interface ActiveDownloadEntry {
  child?: ChildProcess;
  cancelled: boolean;
  onCancel?: () => void;
}

const activeDownloadProcesses = new Map<number, ActiveDownloadEntry>();

export function cleanupPartialVideoFiles(twitchVideoId: string): void {
  try {
    for (const fileName of fs.readdirSync(STORAGE_DIR)) {
      if (fileName.startsWith(`${twitchVideoId}.`)) {
        try {
          fs.unlinkSync(resolveSafeStoragePath(STORAGE_DIR, fileName));
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
}

export function stopDownloadJob(videoId: number): Video | null {
  const existing = getVideoById(videoId);
  if (!existing) return null;

  const active = activeDownloadProcesses.get(videoId);
  if (active) {
    active.cancelled = true;
    try {
      active.onCancel?.();
    } catch {
      // ignore cancel hook errors
    }
    if (active.child) {
      const child = active.child;
      try {
        child.kill('SIGTERM');
        setTimeout(() => {
          if (child.exitCode === null && !child.killed) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
        }, 1500);
      } catch {
        // ignore kill error
      }
    }
  }

  cleanupPartialVideoFiles(existing.twitch_video_id);
  const settings = getSettings();
  if (settings.storage_backend === 'ftp' && settings.ftp_host && settings.ftp_user) {
    void deleteFtpObject(
      {
        host: settings.ftp_host,
        port: settings.ftp_port,
        user: settings.ftp_user,
        password: settings.ftp_password,
        secure: settings.ftp_secure,
        remote_dir: settings.ftp_remote_dir,
      },
      `${existing.twitch_video_id}.mp4`
    ).catch(() => {});
  }

  db.prepare(
    `UPDATE videos
     SET status = 'discovered', local_path = NULL, storage_driver = 'local', file_size_bytes = 0, video_resolution = NULL,
         local_file_status = 'none', downloaded_at = NULL, retention_expires_at = NULL,
         error_message = NULL, updated_at = ?
     WHERE id = ?`
  ).run(new Date().toISOString(), videoId);

  addLog('warning', 'worker-download', `Скачивание ${existing.twitch_video_id} остановлено администратором.`);
  return getVideoById(videoId);
}

export async function checkDiskSpaceForVideo(
  video: Video,
  options?: { ignoreDirectFtp?: boolean }
): Promise<{
  ok: boolean;
  freeBytes: number;
  requiredBytes: number;
  recommendedMinBytes: number;
  quality: DownloadQuality;
}> {
  const settings = getSettings();
  const quality: DownloadQuality = video.download_quality || settings.download_quality || 'best';
  const disk = getDiskSpaceInfo();
  const safetyReserveBytes = 256 * 1024 * 1024; // 256 MB buffer
  const minFloorBytes = 512 * 1024 * 1024; // 512 MB minimum when size unknown

  const directFtpMode =
    !options?.ignoreDirectFtp && settings.storage_backend === 'ftp' && settings.ftp_direct_stream;
  if (directFtpMode && (!settings.ftp_host.trim() || !settings.ftp_user.trim())) {
    throw new Error('Укажите FTP Host и FTP Username в настройках перед прямым скачиванием на FTP.');
  }

  let requiredBytes = Number(video.estimated_size_bytes || 0);
  if (requiredBytes <= 0 && video.duration_seconds > 0) {
    const tier = QUALITY_META.find((t) => t.quality === quality) || QUALITY_META[0];
    requiredBytes = Math.round(((tier.fallbackKbps * 1000) / 8) * video.duration_seconds);
  }

  if (requiredBytes <= 0) {
    try {
      const est = await estimateTwitchVideoSizes(video.source_url);
      const matched = est.estimates.find((e) => e.quality === quality);
      if (matched?.estimated_bytes && matched.estimated_bytes > 0) {
        requiredBytes = matched.estimated_bytes;
        db.prepare(
          'UPDATE videos SET estimated_size_bytes = ?, duration_seconds = COALESCE(NULLIF(duration_seconds, 0), ?) WHERE id = ?'
        ).run(requiredBytes, est.duration_seconds || 0, video.id);
      }
    } catch {
      // Proceed with minimum floor check if Twitch metadata probe fails
    }
  }

  if (directFtpMode) {
    return {
      ok: true,
      freeBytes: disk.free_bytes,
      requiredBytes,
      recommendedMinBytes: 0,
      quality,
    };
  }

  const recommendedMinBytes = requiredBytes > 0 ? requiredBytes + safetyReserveBytes : minFloorBytes;
  const diskKnown = disk.total_bytes > 0 || disk.free_bytes > 0;
  const ok = !diskKnown || disk.free_bytes >= recommendedMinBytes;

  return {
    ok,
    freeBytes: disk.free_bytes,
    requiredBytes,
    recommendedMinBytes,
    quality,
  };
}

function isSafeHttpStreamUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function formatFfmpegHeaders(headers?: Record<string, string>): string | null {
  if (!headers || typeof headers !== 'object') return null;
  const lines: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    const cleanKey = String(k).replace(/[\r\n:]/g, '').trim();
    const cleanVal = String(v).replace(/[\r\n]/g, '').trim();
    if (cleanKey && cleanVal) {
      lines.push(`${cleanKey}: ${cleanVal}`);
    }
  }
  return lines.length > 0 ? `${lines.join('\r\n')}\r\n` : null;
}

interface ResolvedYtDlpStream {
  urls: string[];
  headers: Record<string, string> | undefined;
  summaryLabel: string | null;
  durationSeconds: number | null;
  hasNonAacAudio: boolean;
}

async function resolveYtDlpStreamInfo(
  ytdlp: { bin: string; baseArgs: string[] },
  sourceUrl: string,
  formatSelector: string
): Promise<ResolvedYtDlpStream> {
  const { stdout } = await execFileAsync(
    ytdlp.bin,
    [...ytdlp.baseArgs, '-f', formatSelector, '--no-playlist', '-j', sourceUrl],
    { timeout: 30000 }
  );

  const info = JSON.parse(stdout || '{}') as {
    url?: string;
    http_headers?: Record<string, string>;
    width?: number;
    height?: number;
    fps?: number;
    vcodec?: string;
    acodec?: string;
    duration?: number;
    requested_formats?: Array<{
      url?: string;
      http_headers?: Record<string, string>;
      width?: number;
      height?: number;
      fps?: number;
      vcodec?: string;
      acodec?: string;
    }>;
  };

  const reqFormats = Array.isArray(info.requested_formats) ? info.requested_formats : [];
  const candidateUrls =
    reqFormats.length > 0
      ? reqFormats.map((f) => f.url).filter((u): u is string => Boolean(u))
      : info.url
      ? [info.url]
      : [];

  const urls = candidateUrls.filter(isSafeHttpStreamUrl);
  if (urls.length === 0) {
    throw new Error('yt-dlp не вернул прямую URL-ссылку на видеопоток Twitch для прямой передачи на FTP.');
  }

  const videoFmt = reqFormats.find((f) => f.vcodec && f.vcodec !== 'none') || info;
  const audioFmt = reqFormats.find((f) => f.acodec && f.acodec !== 'none') || info;
  const width = Number(videoFmt.width || info.width || 0);
  const height = Number(videoFmt.height || info.height || 0);
  const fps = videoFmt.fps ? Math.round(Number(videoFmt.fps)) : info.fps ? Math.round(Number(info.fps)) : null;
  const vcodec = videoFmt.vcodec && videoFmt.vcodec !== 'none' ? videoFmt.vcodec : null;
  const acodec = String(audioFmt.acodec || info.acodec || '').toLowerCase();
  const hasNonAacAudio = Boolean(acodec && acodec !== 'none' && !acodec.includes('aac') && !acodec.includes('mp4a'));

  const summaryParts = [
    width > 0 && height > 0 ? `${width}×${height}` : height > 0 ? `${height}p` : null,
    fps ? `${fps} fps` : null,
    vcodec ? vcodec.split('.')[0].toUpperCase() : null,
  ].filter(Boolean);

  return {
    urls: urls.slice(0, 2),
    headers: reqFormats[0]?.http_headers || info.http_headers,
    summaryLabel: summaryParts.length > 0 ? summaryParts.join(' · ') : null,
    durationSeconds: info.duration ? Math.max(0, Math.round(Number(info.duration))) : null,
    hasNonAacAudio,
  };
}

function isHlsInitFragmentError(stderrText: string): boolean {
  return /Initialization fragment found after media fragments|hlsnative|unable to download/i.test(stderrText);
}

async function runYtDlpProcess(
  bin: string,
  args: string[],
  videoId: number
): Promise<{ exitCode: number; stdoutTail: string; stderrTail: string; cancelled: boolean }> {
  const child = spawn(bin, args, { shell: false });
  const entry: ActiveDownloadEntry = { child, cancelled: false };
  activeDownloadProcesses.set(videoId, entry);

  let stdoutTail = '';
  let stderrTail = '';

  child.stdout.on('data', (chunk: Buffer) => {
    stdoutTail = (stdoutTail + chunk.toString('utf8')).slice(-4000);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000);
  });

  try {
    const exitCode: number = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve(code ?? 1));
    });
    return { exitCode, stdoutTail, stderrTail, cancelled: entry.cancelled };
  } finally {
    activeDownloadProcesses.delete(videoId);
  }
}

export function startRealDownloadJob(
  video: Video,
  aiEnabled: boolean,
  onReadyToUpload?: (videoId: number) => void
): void {
  const settings = getSettings();
  const quality = video.download_quality || settings.download_quality || 'best';
  const formatSelector = buildYtDlpFormatSelector(quality);
  const nowStr = new Date().toISOString();
  const requestedDirectFtp = settings.storage_backend === 'ftp' && settings.ftp_direct_stream;

  db.prepare(`UPDATE videos SET status = 'downloading', error_message = NULL, updated_at = ? WHERE id = ?`).run(
    nowStr,
    video.id
  );
  addLog(
    'info',
    'worker-download',
    requestedDirectFtp
      ? `Запущено скачивание ${video.twitch_video_id} на FTP (качество: ${quality})...`
      : `Запущено скачивание ${video.twitch_video_id} через yt-dlp (качество: ${quality})...`
  );

  void (async () => {
    const ytdlp = await resolveYtDlp();
    if (!ytdlp) {
      const msg =
        'Бинарник yt-dlp не найден на сервере. Установите yt-dlp и ffmpeg (например: pip install yt-dlp && apt install ffmpeg) или используйте Docker-воркер worker-download.';
      db.prepare(`UPDATE videos SET status = 'error', error_message = ?, updated_at = ? WHERE id = ?`).run(
        msg,
        new Date().toISOString(),
        video.id
      );
      addLog('error', 'worker-download', `${video.twitch_video_id}: ${msg}`);
      return;
    }

    let directFtpMode = requestedDirectFtp;
    if (directFtpMode) {
      const caps = await getMediaCapabilities();
      if (!caps.ffmpegInstalled) {
        addLog(
          'warning',
          'worker-download',
          'ffmpeg не найден в системе для прямого потокового сжатия — автоматически используется буферный режим FTP (скачивание на диск с последующей выгрузкой на FTP и очисткой).'
        );
        directFtpMode = false;
      } else if (settings.split_long_videos_enabled && video.duration_seconds > 43200) {
        const diskCheck = await checkDiskSpaceForVideo(video, { ignoreDirectFtp: true }).catch(() => null);
        if (diskCheck?.ok) {
          addLog(
            'info',
            'worker-download',
            `Ролик ${video.twitch_video_id} длится более 12 ч. и включено авторазделение — используется скачивание через диск с разделением на 2 части и выгрузкой на FTP.`
          );
          directFtpMode = false;
        } else {
          addLog(
            'warning',
            'worker-download',
            `Ролик ${video.twitch_video_id} длится более 12 ч., но на диске недостаточно места для буфера и разделения — выполняется прямое скачивание на FTP без обрезки.`
          );
        }
      }
    }

    if (directFtpMode) {
      const ftpCfg = {
        host: settings.ftp_host,
        port: settings.ftp_port,
        user: settings.ftp_user,
        password: settings.ftp_password,
        secure: settings.ftp_secure,
        remote_dir: settings.ftp_remote_dir,
      };
      const remoteFileName = `${video.twitch_video_id}.mp4`;

      for (let directAttempt = 1; directAttempt <= 2; directAttempt += 1) {
        let wakeCancelWait: (() => void) | null = null;
        const ftpClientRef: { current: { close: () => void } | null } = { current: null };
        let streamBridge: PassThrough | null = null;
        const downloadEntry: ActiveDownloadEntry = {
          cancelled: false,
          onCancel: () => {
            wakeCancelWait?.();
            streamBridge?.destroy(new Error('Cancelled by administrator'));
            try {
              ftpClientRef.current?.close();
            } catch {
              // ignore
            }
          },
        };
        activeDownloadProcesses.set(video.id, downloadEntry);

        let releaseFtpSlot: (() => void) | null = null;
        try {
          releaseFtpSlot = await acquireFtpTransferSlot({
            isCancelled: () => downloadEntry.cancelled,
            onRegisterCancel: (wakeUp) => {
              wakeCancelWait = wakeUp;
            },
          });

          if (downloadEntry.cancelled) {
            activeDownloadProcesses.delete(video.id);
            return;
          }

          validateTwitchUrl(video.source_url);
          const streamInfo = await resolveYtDlpStreamInfo(ytdlp, video.source_url, formatSelector);

          const latestDirectSettings = getSettings();
          if (
            latestDirectSettings.split_long_videos_enabled &&
            streamInfo.durationSeconds &&
            streamInfo.durationSeconds > 43200
          ) {
            const diskCheck = await checkDiskSpaceForVideo(
              { ...video, duration_seconds: streamInfo.durationSeconds },
              { ignoreDirectFtp: true }
            ).catch(() => null);
            if (diskCheck?.ok) {
              addLog(
                'info',
                'worker-download',
                `Ролик ${video.twitch_video_id} длится ${Math.round(streamInfo.durationSeconds / 3600)} ч. (> 12 ч) — переключаюсь на скачивание через диск для разделения на 2 части и выгрузки на FTP.`
              );
              activeDownloadProcesses.delete(video.id);
              releaseFtpSlot();
              releaseFtpSlot = null;
              directFtpMode = false;
              break;
            }
          }

          const formattedHeaders = formatFfmpegHeaders(streamInfo.headers);
          const ffmpegArgs: string[] = ['-hide_banner', '-loglevel', 'error'];

          for (const streamUrl of streamInfo.urls) {
            if (formattedHeaders) {
              ffmpegArgs.push('-headers', formattedHeaders);
            }
            ffmpegArgs.push('-i', streamUrl);
          }

          if (streamInfo.urls.length >= 2) {
            ffmpegArgs.push('-map', '0:v:0', '-map', '1:a:0?');
          }
          ffmpegArgs.push('-c', 'copy');
          if (!streamInfo.hasNonAacAudio) {
            ffmpegArgs.push('-bsf:a', 'aac_adtstoasc');
          }
          ffmpegArgs.push('-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1');

          const child = spawn('ffmpeg', ffmpegArgs, {
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          downloadEntry.child = child;

          streamBridge = new PassThrough({ highWaterMark: 4 * 1024 * 1024 });
          let transferredBytes = 0;
          let stderrTail = '';

          const byteCounter = new Transform({
            transform(chunk, _encoding, callback) {
              transferredBytes += chunk.length;
              callback(null, chunk);
            },
          });

          child.stderr.on('data', (chunk: Buffer) => {
            stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000);
          });
          child.stdout.pipe(byteCounter).pipe(streamBridge);

          const ffmpegExitPromise = new Promise<number>((resolve, reject) => {
            child.on('error', (err) => {
              streamBridge?.destroy(err);
              reject(err);
            });
            child.on('close', (code) => {
              resolve(code ?? 1);
            });
          });

          // Wait until ffmpeg emits its first video bytes (or exits) before opening the FTP data socket
          await new Promise<void>((resolve) => {
            if (!streamBridge || streamBridge.readableLength > 0 || child.exitCode !== null) {
              resolve();
              return;
            }
            let settled = false;
            const finishWait = () => {
              if (settled) return;
              settled = true;
              streamBridge?.off('readable', finishWait);
              child.off('close', finishWait);
              child.off('error', finishWait);
              resolve();
            };
            streamBridge.on('readable', finishWait);
            child.on('close', finishWait);
            child.on('error', finishWait);
          });

          if (downloadEntry.cancelled) {
            activeDownloadProcesses.delete(video.id);
            return;
          }

          if (transferredBytes === 0 && child.exitCode !== null) {
            const exitCode = await ffmpegExitPromise;
            activeDownloadProcesses.delete(video.id);
            const errText = (stderrTail.trim() || `ffmpeg завершился с кодом ${exitCode} без видеоданных`).slice(-600);
            throw new Error(errText);
          }

          const ftpUploadPromise = uploadStreamToFtp(ftpCfg, streamBridge, remoteFileName, {
            slotAlreadyAcquired: true,
            onClientReady: (client) => {
              ftpClientRef.current = client;
            },
          }).catch((ftpErr) => {
            // Abort ffmpeg immediately if FTP connection drops
            if (!downloadEntry.cancelled && child.exitCode === null && !child.killed) {
              try {
                child.kill('SIGTERM');
              } catch {
                // ignore
              }
            }
            throw ftpErr;
          });

          const [ffmpegExitCode, ftpUploadResult] = await Promise.all([ffmpegExitPromise, ftpUploadPromise]);
          activeDownloadProcesses.delete(video.id);

          if (downloadEntry.cancelled) {
            await deleteFtpObject(ftpCfg, remoteFileName);
            return;
          }

          if (ffmpegExitCode !== 0) {
            await deleteFtpObject(ftpCfg, remoteFileName);
            const errText = (stderrTail.trim() || `ffmpeg завершился с кодом ${ffmpegExitCode}`).slice(-600);
            throw new Error(errText);
          }

          let finalSize = ftpUploadResult.sizeBytes ?? transferredBytes;
          if (!ftpUploadResult.sizeBytes) {
            const head = await headFtpObject(ftpCfg, remoteFileName);
            if (head.exists && head.sizeBytes > 0) {
              finalSize = head.sizeBytes;
            }
          }

          if (finalSize < 1024) {
            await deleteFtpObject(ftpCfg, remoteFileName);
            throw new Error(`Поток на FTP завершился с некорректным размером (${finalSize} Б).`);
          }

          const latestSettings = getSettings();
          const finishedAt = new Date();
          const expiresAt = new Date(finishedAt.getTime() + latestSettings.retention_days * 86_400_000).toISOString();
          const nextStatus = aiEnabled ? 'downloaded' : 'ready_to_upload';
          const nextDuration = video.duration_seconds > 0 ? video.duration_seconds : streamInfo.durationSeconds || 0;

          db.prepare(
            `UPDATE videos
             SET status = ?, local_path = ?, storage_driver = 'ftp', file_size_bytes = ?, video_resolution = ?, duration_seconds = ?,
                 local_file_status = 'present', downloaded_at = ?, retention_expires_at = ?,
                 error_message = NULL, updated_at = ?
             WHERE id = ?`
          ).run(
            nextStatus,
            remoteFileName,
            finalSize,
            streamInfo.summaryLabel,
            nextDuration,
            finishedAt.toISOString(),
            expiresAt,
            finishedAt.toISOString(),
            video.id
          );

          db.prepare(
            'INSERT OR IGNORE INTO download_archive (twitch_video_id, source_url, recorded_at) VALUES (?, ?, ?)'
          ).run(video.twitch_video_id, video.source_url, finishedAt.toISOString());

          addLog(
            'info',
            'worker-download',
            `Файл ${remoteFileName} скачан напрямую на FTP (${latestSettings.ftp_host}) без использования диска VPS (${(finalSize / (1024 * 1024)).toFixed(1)} МБ${streamInfo.summaryLabel ? `, ${streamInfo.summaryLabel}` : ''}).`
          );

          if (nextStatus === 'ready_to_upload' && onReadyToUpload) {
            onReadyToUpload(video.id);
          }
          return;
        } catch (err) {
          activeDownloadProcesses.delete(video.id);
          streamBridge?.destroy();
          try {
            ftpClientRef.current?.close();
          } catch {
            // ignore
          }
          releaseFtpSlot?.();
          releaseFtpSlot = null;

          await deleteFtpObject(ftpCfg, remoteFileName).catch(() => {});

          if (downloadEntry.cancelled) {
            return;
          }

          const msg = err instanceof Error ? err.message : 'Сбой потокового скачивания на FTP.';
          if (isTransientFtpError(err)) {
            const diskCheck = await checkDiskSpaceForVideo(video, { ignoreDirectFtp: true }).catch(() => null);
            if (diskCheck?.ok) {
              addLog(
                'warning',
                'worker-download',
                `Прямой FTP-поток для ${video.twitch_video_id} прервался (${msg}). Автоматическое переключение на буферный режим через диск с докачкой на FTP.`
              );
              directFtpMode = false;
              break;
            }
            if (directAttempt < 2) {
              addLog(
                'warning',
                'worker-download',
                `Прямой FTP-поток для ${video.twitch_video_id} прервался (${msg}). Повторная попытка #${directAttempt + 1}...`
              );
              await new Promise((r) => setTimeout(r, 4_000));
              continue;
            }
          }

          db.prepare(`UPDATE videos SET status = 'error', error_message = ?, updated_at = ? WHERE id = ?`).run(
            msg.slice(-600),
            new Date().toISOString(),
            video.id
          );
          addLog('error', 'worker-download', `Ошибка прямого FTP-скачивания ${video.twitch_video_id}: ${msg}`);
          return;
        } finally {
          releaseFtpSlot?.();
        }
      }
    }

    // Standard / buffered disk download via yt-dlp (+ automatic --downloader ffmpeg fallback for Twitch HLS init-fragment errors)
    try {
      validateTwitchUrl(video.source_url);
      const archivePath = resolveSafeStoragePath(STORAGE_DIR, 'download-archive.txt');
      const outputTemplate = path.join(STORAGE_DIR, `${video.twitch_video_id}.%(ext)s`);

      const baseArgs = [
        ...ytdlp.baseArgs,
        '--no-playlist',
        '--newline',
        '--force-overwrites',
        '--merge-output-format',
        'mp4',
        '-f',
        formatSelector,
        '--download-archive',
        archivePath,
        '--print',
        'after_move:filepath',
        '-o',
        outputTemplate,
      ];

      let runResult = await runYtDlpProcess(ytdlp.bin, [...baseArgs, video.source_url], video.id);

      if (runResult.cancelled) {
        cleanupPartialVideoFiles(video.twitch_video_id);
        return;
      }

      if (runResult.exitCode !== 0 && isHlsInitFragmentError(runResult.stderrTail)) {
        cleanupPartialVideoFiles(video.twitch_video_id);
        addLog(
          'warning',
          'worker-download',
          `${video.twitch_video_id}: обнаружена ошибка HLS (Initialization fragment found after media fragments), автоматический повтор через --downloader ffmpeg...`
        );
        runResult = await runYtDlpProcess(
          ytdlp.bin,
          [...baseArgs, '--downloader', 'ffmpeg', video.source_url],
          video.id
        );
        if (runResult.cancelled) {
          cleanupPartialVideoFiles(video.twitch_video_id);
          return;
        }
      }

      if (runResult.exitCode !== 0) {
        const errText = (runResult.stderrTail.trim() || `yt-dlp завершился с кодом ${runResult.exitCode}`).slice(-600);
        db.prepare(`UPDATE videos SET status = 'error', error_message = ?, updated_at = ? WHERE id = ?`).run(
          errText,
          new Date().toISOString(),
          video.id
        );
        addLog('error', 'worker-download', `Ошибка скачивания ${video.twitch_video_id}: ${errText}`);
        return;
      }

      // Resolve actual downloaded file path inside STORAGE_DIR
      const lines = runResult.stdoutTail
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const candidateFromStdout = lines[lines.length - 1];
      const defaultMp4 = resolveSafeStoragePath(STORAGE_DIR, `${video.twitch_video_id}.mp4`);

      let finalFullPath = defaultMp4;
      if (candidateFromStdout) {
        try {
          const checked = resolveSafeStoragePath(STORAGE_DIR, candidateFromStdout);
          if (fs.existsSync(checked)) finalFullPath = checked;
        } catch {
          // fallback to defaultMp4 check
        }
      }

      if (!fs.existsSync(finalFullPath)) {
        const matched = fs
          .readdirSync(STORAGE_DIR)
          .find((f) => f.startsWith(`${video.twitch_video_id}.`) && !f.endsWith('.part'));
        if (matched) {
          finalFullPath = resolveSafeStoragePath(STORAGE_DIR, matched);
        }
      }

      if (!fs.existsSync(finalFullPath)) {
        const msg =
          'yt-dlp завершился без создания файла (возможно, запись уже в download-archive.txt). Нажмите «Сбросить и скачать заново».';
        db.prepare(`UPDATE videos SET status = 'error', error_message = ?, updated_at = ? WHERE id = ?`).run(
          msg,
          new Date().toISOString(),
          video.id
        );
        addLog('error', 'worker-download', `${video.twitch_video_id}: ${msg}`);
        return;
      }

      const stat = fs.statSync(finalFullPath);
      const probe = await probeLocalMediaFile(finalFullPath);
      const relativeName = path.basename(finalFullPath);
      const latestSettings = getSettings();
      const finishedAt = new Date();
      const expiresAt = new Date(finishedAt.getTime() + latestSettings.retention_days * 86_400_000).toISOString();
      const nextStatus = aiEnabled ? 'downloaded' : 'ready_to_upload';
      const nextDuration = video.duration_seconds > 0 ? video.duration_seconds : probe.durationSeconds || 0;

      if (latestSettings.split_long_videos_enabled && nextDuration > 43200) {
        addLog(
          'info',
          'worker-download',
          `Ролик ${video.twitch_video_id} длится ${Math.round(nextDuration / 3600)} ч. (> 12 ч) — выполняется разделение на 2 части (10ч + остаток)...`
        );
        const p1Name = `${video.twitch_video_id}_p1.mp4`;
        const p2Name = `${video.twitch_video_id}_p2.mp4`;
        const p1FullPath = resolveSafeStoragePath(STORAGE_DIR, p1Name);
        const p2FullPath = resolveSafeStoragePath(STORAGE_DIR, p2Name);

        try {
          await execFileAsync(
            'ffmpeg',
            ['-y', '-ss', '00:00:00', '-t', '36000', '-i', finalFullPath, '-c', 'copy', '-avoid_negative_ts', 'make_zero', p1FullPath],
            { timeout: 3_600_000 }
          );

          await execFileAsync(
            'ffmpeg',
            ['-y', '-ss', '36000', '-i', finalFullPath, '-c', 'copy', '-avoid_negative_ts', 'make_zero', p2FullPath],
            { timeout: 3_600_000 }
          );

          const statP1 = fs.statSync(p1FullPath);
          const statP2 = fs.statSync(p2FullPath);
          const probeP1 = await probeLocalMediaFile(p1FullPath);
          const probeP2 = await probeLocalMediaFile(p2FullPath);

          const baseTitle = video.title.replace(/\s*\(Часть\s*1\/2\)$/i, '').trim();
          const titleP1 = `${baseTitle} (Часть 1/2)`;
          const titleP2 = `${baseTitle} (Часть 2/2)`;
          const baseYtTitle = (video.youtube_title || baseTitle).replace(/\s*\(Часть\s*1\/2\)$/i, '').trim();
          const ytTitleP1 = `${baseYtTitle.slice(0, 88)} (Часть 1/2)`;
          const ytTitleP2 = `${baseYtTitle.slice(0, 88)} (Часть 2/2)`;
          const durP1 = probeP1.durationSeconds && probeP1.durationSeconds > 0 ? probeP1.durationSeconds : 36000;
          const durP2 =
            probeP2.durationSeconds && probeP2.durationSeconds > 0
              ? probeP2.durationSeconds
              : Math.max(0, nextDuration - 36000);

          let storedPathP1 = p1Name;
          let storedPathP2 = p2Name;
          let storageDriver: 'local' | 's3' | 'ftp' = 'local';

          if (latestSettings.storage_backend === 's3') {
            storedPathP1 = `videos/${p1Name}`;
            storedPathP2 = `videos/${p2Name}`;
            storageDriver = 's3';
            await uploadFileToS3(
              {
                bucket: latestSettings.s3_bucket,
                endpoint: latestSettings.s3_endpoint,
                region: latestSettings.s3_region,
                forcePathStyle: latestSettings.s3_force_path_style,
              },
              p1FullPath,
              storedPathP1,
              'video/mp4'
            );
            await uploadFileToS3(
              {
                bucket: latestSettings.s3_bucket,
                endpoint: latestSettings.s3_endpoint,
                region: latestSettings.s3_region,
                forcePathStyle: latestSettings.s3_force_path_style,
              },
              p2FullPath,
              storedPathP2,
              'video/mp4'
            );
            try {
              fs.unlinkSync(p1FullPath);
              fs.unlinkSync(p2FullPath);
            } catch {
              // ignore
            }
          } else if (latestSettings.storage_backend === 'ftp') {
            storageDriver = 'ftp';
            const ftpCfg = {
              host: latestSettings.ftp_host,
              port: latestSettings.ftp_port,
              user: latestSettings.ftp_user,
              password: latestSettings.ftp_password,
              secure: latestSettings.ftp_secure,
              remote_dir: latestSettings.ftp_remote_dir,
            };
            await uploadFileToFtp(ftpCfg, p1FullPath, p1Name, {
              onRetry: (attempt, uploadedBytes, errorMessage) => {
                addLog(
                  'warning',
                  'worker-download',
                  `${p1Name}: сбой FTP-выгрузки (${errorMessage}) после ${(uploadedBytes / (1024 * 1024)).toFixed(1)} МБ — автодокачка #${attempt}...`
                );
              },
            });
            await uploadFileToFtp(ftpCfg, p2FullPath, p2Name, {
              onRetry: (attempt, uploadedBytes, errorMessage) => {
                addLog(
                  'warning',
                  'worker-download',
                  `${p2Name}: сбой FTP-выгрузки (${errorMessage}) после ${(uploadedBytes / (1024 * 1024)).toFixed(1)} МБ — автодокачка #${attempt}...`
                );
              },
            });
            try {
              fs.unlinkSync(p1FullPath);
              fs.unlinkSync(p2FullPath);
            } catch {
              // ignore
            }
          }

          try {
            fs.unlinkSync(finalFullPath);
          } catch {
            // ignore
          }

          db.prepare(
            `UPDATE videos
             SET status = ?, title = ?, youtube_title = ?, local_path = ?, storage_driver = ?, file_size_bytes = ?, video_resolution = ?, duration_seconds = ?,
                 local_file_status = 'present', downloaded_at = ?, retention_expires_at = ?,
                 error_message = NULL, updated_at = ?
             WHERE id = ?`
          ).run(
            nextStatus,
            titleP1,
            ytTitleP1,
            storedPathP1,
            storageDriver,
            statP1.size,
            probeP1.summaryLabel || probe.summaryLabel,
            durP1,
            finishedAt.toISOString(),
            expiresAt,
            finishedAt.toISOString(),
            video.id
          );

          const p2TwitchId = `${video.twitch_video_id}_p2`;
          db.prepare(
            `INSERT INTO videos (channel_id, source_url, twitch_video_id, title, duration_seconds, estimated_size_bytes, status, download_quality, auto_upload, auto_delete, youtube_privacy, youtube_title, youtube_description, youtube_tags_json, local_path, storage_driver, file_size_bytes, video_resolution, local_file_status, downloaded_at, retention_expires_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'present', ?, ?, ?, ?)
             ON CONFLICT(twitch_video_id) DO UPDATE SET
               title = excluded.title,
               duration_seconds = excluded.duration_seconds,
               estimated_size_bytes = excluded.estimated_size_bytes,
               status = excluded.status,
               download_quality = excluded.download_quality,
               auto_upload = excluded.auto_upload,
               auto_delete = excluded.auto_delete,
               youtube_privacy = excluded.youtube_privacy,
               youtube_title = excluded.youtube_title,
               youtube_description = excluded.youtube_description,
               youtube_tags_json = excluded.youtube_tags_json,
               local_path = excluded.local_path,
               storage_driver = excluded.storage_driver,
               file_size_bytes = excluded.file_size_bytes,
               video_resolution = excluded.video_resolution,
               local_file_status = 'present',
               downloaded_at = excluded.downloaded_at,
               retention_expires_at = excluded.retention_expires_at,
               youtube_video_id = NULL,
               error_message = NULL,
               updated_at = excluded.updated_at`
          ).run(
            (video.channel_id ?? null) as any,
            video.source_url,
            p2TwitchId,
            titleP2,
            durP2,
            statP2.size,
            nextStatus,
            video.download_quality,
            (video.auto_upload ?? null) as any,
            (video.auto_delete ?? null) as any,
            video.youtube_privacy,
            ytTitleP2,
            video.youtube_description || null,
            JSON.stringify(video.youtube_tags || []),
            storedPathP2,
            storageDriver,
            statP2.size,
            probeP2.summaryLabel || probe.summaryLabel,
            finishedAt.toISOString(),
            expiresAt,
            finishedAt.toISOString(),
            finishedAt.toISOString()
          );

          const p2Row = db
            .prepare('SELECT id FROM videos WHERE twitch_video_id = ?')
            .get(p2TwitchId) as { id: number } | undefined;

          db.prepare('INSERT OR IGNORE INTO download_archive (twitch_video_id, source_url, recorded_at) VALUES (?, ?, ?)').run(
            video.twitch_video_id,
            video.source_url,
            finishedAt.toISOString()
          );

          addLog(
            'info',
            'worker-download',
            `Ролик ${video.twitch_video_id} успешно разделен и сохранен на ${storageDriver} (Часть 1: ${(statP1.size / (1024 * 1024)).toFixed(1)} МБ, Часть 2: ${(statP2.size / (1024 * 1024)).toFixed(1)} МБ).`
          );

          if (nextStatus === 'ready_to_upload' && onReadyToUpload) {
            onReadyToUpload(video.id);
            if (p2Row?.id) {
              onReadyToUpload(p2Row.id);
            }
          }
          return;
        } catch (splitErr) {
          try {
            if (fs.existsSync(p1FullPath)) fs.unlinkSync(p1FullPath);
          } catch {
            // ignore
          }
          try {
            if (fs.existsSync(p2FullPath)) fs.unlinkSync(p2FullPath);
          } catch {
            // ignore
          }
          const splitMsg = splitErr instanceof Error ? splitErr.message : 'unknown';
          addLog('error', 'worker-download', `Ошибка разделения ролика ${video.twitch_video_id}: ${splitMsg}`);
          if (!fs.existsSync(finalFullPath)) {
            db.prepare(`UPDATE videos SET status = 'error', error_message = ?, updated_at = ? WHERE id = ?`).run(
              `Ошибка разделения ролика: ${splitMsg}`.slice(-600),
              new Date().toISOString(),
              video.id
            );
            return;
          }
        }
      }

      let storedPath = relativeName;
      let storageDriver: 'local' | 's3' | 'ftp' = 'local';

      if (latestSettings.storage_backend === 's3') {
        const s3Key = `videos/${relativeName}`;
        addLog(
          'info',
          'worker-download',
          `Перенос ${relativeName} (${(stat.size / (1024 * 1024)).toFixed(1)} МБ) в S3-бакет ${latestSettings.s3_bucket || '(не указан)'}...`
        );
        try {
          await uploadFileToS3(
            {
              bucket: latestSettings.s3_bucket,
              endpoint: latestSettings.s3_endpoint,
              region: latestSettings.s3_region,
              forcePathStyle: latestSettings.s3_force_path_style,
            },
            finalFullPath,
            s3Key,
            'video/mp4'
          );
          try {
            fs.unlinkSync(finalFullPath);
          } catch {
            // ignore unlink error
          }
          storedPath = s3Key;
          storageDriver = 's3';
        } catch (s3Err) {
          const s3Msg = s3Err instanceof Error ? s3Err.message : 'Ошибка выгрузки в S3.';
          db.prepare(
            `UPDATE videos
             SET status = 'error', local_path = ?, storage_driver = 'local', file_size_bytes = ?, video_resolution = ?, duration_seconds = ?,
                 local_file_status = 'present', downloaded_at = ?, retention_expires_at = ?,
                 error_message = ?, updated_at = ?
             WHERE id = ?`
          ).run(
            relativeName,
            stat.size,
            probe.summaryLabel,
            nextDuration,
            finishedAt.toISOString(),
            expiresAt,
            `Скачано локально, но не удалось загрузить в S3: ${s3Msg}`,
            finishedAt.toISOString(),
            video.id
          );
          addLog('error', 'worker-download', `${video.twitch_video_id}: ошибка S3 — ${s3Msg}`);
          return;
        }
      } else if (latestSettings.storage_backend === 'ftp') {
        const ftpRemoteName = relativeName;
        addLog(
          'info',
          'worker-download',
          `Перенос ${relativeName} (${(stat.size / (1024 * 1024)).toFixed(1)} МБ) на FTP сервер ${latestSettings.ftp_host || '(не указан)'}...`
        );
        try {
          await uploadFileToFtp(
            {
              host: latestSettings.ftp_host,
              port: latestSettings.ftp_port,
              user: latestSettings.ftp_user,
              password: latestSettings.ftp_password,
              secure: latestSettings.ftp_secure,
              remote_dir: latestSettings.ftp_remote_dir,
            },
            finalFullPath,
            ftpRemoteName,
            {
              onRetry: (attempt, uploadedBytes, errorMessage) => {
                addLog(
                  'warning',
                  'worker-download',
                  `${video.twitch_video_id}: сбой FTP-выгрузки (${errorMessage}) после ${(uploadedBytes / (1024 * 1024)).toFixed(1)} МБ — автодокачка #${attempt}...`
                );
              },
            }
          );
          try {
            fs.unlinkSync(finalFullPath);
          } catch {
            // ignore unlink error
          }
          storedPath = ftpRemoteName;
          storageDriver = 'ftp';
        } catch (ftpErr) {
          const ftpMsg = ftpErr instanceof Error ? ftpErr.message : 'Ошибка выгрузки на FTP.';
          db.prepare(
            `UPDATE videos
             SET status = 'error', local_path = ?, storage_driver = 'local', file_size_bytes = ?, video_resolution = ?, duration_seconds = ?,
                 local_file_status = 'present', downloaded_at = ?, retention_expires_at = ?,
                 error_message = ?, updated_at = ?
             WHERE id = ?`
          ).run(
            relativeName,
            stat.size,
            probe.summaryLabel,
            nextDuration,
            finishedAt.toISOString(),
            expiresAt,
            `Скачано локально, но не удалось загрузить на FTP: ${ftpMsg}`,
            finishedAt.toISOString(),
            video.id
          );
          addLog('error', 'worker-download', `${video.twitch_video_id}: ошибка FTP — ${ftpMsg}`);
          return;
        }
      }

      db.prepare(
        `UPDATE videos
         SET status = ?, local_path = ?, storage_driver = ?, file_size_bytes = ?, video_resolution = ?, duration_seconds = ?,
             local_file_status = 'present', downloaded_at = ?, retention_expires_at = ?,
             error_message = NULL, updated_at = ?
         WHERE id = ?`
      ).run(
        nextStatus,
        storedPath,
        storageDriver,
        stat.size,
        probe.summaryLabel,
        nextDuration,
        finishedAt.toISOString(),
        expiresAt,
        finishedAt.toISOString(),
        video.id
      );

      db.prepare(
        'INSERT OR IGNORE INTO download_archive (twitch_video_id, source_url, recorded_at) VALUES (?, ?, ?)'
      ).run(video.twitch_video_id, video.source_url, finishedAt.toISOString());

      addLog(
        'info',
        'worker-download',
        `Файл ${relativeName} успешно ${
          storageDriver === 's3'
            ? `загружен в S3 (${latestSettings.s3_bucket})`
            : storageDriver === 'ftp'
            ? `загружен на FTP (${latestSettings.ftp_host})`
            : 'скачан на диск'
        } (${(stat.size / (1024 * 1024)).toFixed(1)} МБ${probe.summaryLabel ? `, ${probe.summaryLabel}` : ''}).`
      );

      if (nextStatus === 'ready_to_upload' && onReadyToUpload) {
        onReadyToUpload(video.id);
      }
    } catch (err) {
      activeDownloadProcesses.delete(video.id);
      cleanupPartialVideoFiles(video.twitch_video_id);
      const msg = err instanceof Error ? err.message : 'Сбой процесса yt-dlp.';
      db.prepare(`UPDATE videos SET status = 'error', error_message = ?, updated_at = ? WHERE id = ?`).run(
        msg,
        new Date().toISOString(),
        video.id
      );
      addLog('error', 'worker-download', `Ошибка скачивания ${video.twitch_video_id}: ${msg}`);
    }
  })();
}
