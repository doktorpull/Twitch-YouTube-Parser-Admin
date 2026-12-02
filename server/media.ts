import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { addLog, db, getSettings, STORAGE_DIR } from './db.ts';
import { resolveSafeStoragePath, sanitizeString, validateTwitchUrl } from './security.ts';
import type { DownloadQuality, Video } from '../src/types.ts';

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

export function startRealDownloadJob(video: Video, aiEnabled: boolean): void {
  const settings = getSettings();
  const quality = settings.download_quality || 'best';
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

      db.prepare(
        `UPDATE videos
         SET status = ?, local_path = ?, file_size_bytes = ?, video_resolution = ?, duration_seconds = ?,
             local_file_status = 'present', downloaded_at = ?, retention_expires_at = ?,
             error_message = NULL, updated_at = ?
         WHERE id = ?`
      ).run(
        nextStatus,
        relativeName,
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
        `Файл ${relativeName} успешно скачан (${(stat.size / (1024 * 1024)).toFixed(1)} МБ${probe.summaryLabel ? `, ${probe.summaryLabel}` : ''}).`
      );
    } catch (err) {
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
