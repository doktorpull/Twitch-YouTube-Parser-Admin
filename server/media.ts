import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { addLog, db, getSettings, getVideoById, STORAGE_DIR } from './db.ts';
import { uploadFileToS3 } from './s3.ts';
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
  child: ChildProcess;
  cancelled: boolean;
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
      active.child.kill('SIGTERM');
      setTimeout(() => {
        if (active.child.exitCode === null && !active.child.killed) {
          try {
            active.child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, 1500);
    } catch {
      // ignore kill error
    }
  }

  cleanupPartialVideoFiles(existing.twitch_video_id);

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

export async function checkDiskSpaceForVideo(video: Video): Promise<{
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

export function startRealDownloadJob(
  video: Video,
  aiEnabled: boolean,
  onReadyToUpload?: (videoId: number) => void
): void {
  const settings = getSettings();
  const quality = video.download_quality || settings.download_quality || 'best';
  const formatSelector = buildYtDlpFormatSelector(quality);
  const nowStr = new Date().toISOString();

  db.prepare(`UPDATE videos SET status = 'downloading', error_message = NULL, updated_at = ? WHERE id = ?`).run(
    nowStr,
    video.id
  );
  addLog(
    'info',
    'worker-download',
    `Запущено скачивание ${video.twitch_video_id} через yt-dlp (качество: ${quality})...`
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

    let downloadEntry: ActiveDownloadEntry | null = null;
    try {
      validateTwitchUrl(video.source_url);
      const archivePath = resolveSafeStoragePath(STORAGE_DIR, 'download-archive.txt');
      const outputTemplate = path.join(STORAGE_DIR, `${video.twitch_video_id}.%(ext)s`);

      const args = [
        ...ytdlp.baseArgs,
        '--no-playlist',
        '--newline',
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
        video.source_url,
      ];

      const child = spawn(ytdlp.bin, args, { shell: false });
      downloadEntry = { child, cancelled: false };
      activeDownloadProcesses.set(video.id, downloadEntry);

      let stdoutTail = '';
      let stderrTail = '';

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutTail = (stdoutTail + chunk.toString('utf8')).slice(-4000);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000);
      });

      const exitCode: number = await new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) => resolve(code ?? 1));
      });

      activeDownloadProcesses.delete(video.id);

      if (downloadEntry.cancelled) {
        cleanupPartialVideoFiles(video.twitch_video_id);
        return;
      }

      if (exitCode !== 0) {
        const errText = (stderrTail.trim() || `yt-dlp завершился с кодом ${exitCode}`).slice(-600);
        db.prepare(`UPDATE videos SET status = 'error', error_message = ?, updated_at = ? WHERE id = ?`).run(
          errText,
          new Date().toISOString(),
          video.id
        );
        addLog('error', 'worker-download', `Ошибка скачивания ${video.twitch_video_id}: ${errText}`);
        return;
      }

      // Resolve actual downloaded file path inside STORAGE_DIR
      const lines = stdoutTail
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
      let storedPath = relativeName;
      let storageDriver: 'local' | 's3' = 'local';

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
        `Файл ${relativeName} успешно ${storageDriver === 's3' ? `загружен в S3 (${latestSettings.s3_bucket})` : 'скачан на диск'} (${(stat.size / (1024 * 1024)).toFixed(1)} МБ${probe.summaryLabel ? `, ${probe.summaryLabel}` : ''}).`
      );

      if (nextStatus === 'ready_to_upload' && onReadyToUpload) {
        onReadyToUpload(video.id);
      }
    } catch (err) {
      activeDownloadProcesses.delete(video.id);
      if (downloadEntry?.cancelled) {
        cleanupPartialVideoFiles(video.twitch_video_id);
        return;
      }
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
