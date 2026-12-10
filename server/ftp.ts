import fs from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { Client } from 'basic-ftp';
import { getSettings } from './db.ts';

export interface FtpConfigInput {
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  secure?: boolean;
  remote_dir?: string;
}

export interface FtpCredentialsStatus {
  configured: boolean;
  userMasked: string | null;
  envHost: string;
  envPort: number;
  envUser: string;
  envSecure: boolean;
  envRemoteDir: string;
}

function getEnvPassword(): string {
  return (process.env.FTP_PASSWORD || '').trim();
}

function normalizeRemoteDir(rawDir: string): string {
  const trimmed = rawDir.trim().replace(/\\/g, '/');
  if (!trimmed) return '/twitch_videos';
  if (trimmed.split('/').some((seg) => seg === '..')) {
    throw new Error('Недопустимая удалённая FTP-директория (обнаружен выход за пределы каталога).');
  }
  const withLeadingSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const normalized = path.posix.normalize(withLeadingSlash);
  return normalized || '/';
}

function sanitizeRemoteFileName(remoteFileName: string): string {
  const base = path.posix.basename(String(remoteFileName || '').replace(/\\/g, '/').trim());
  if (!base || base === '.' || base === '..') {
    throw new Error('Недопустимое имя файла на FTP-сервере.');
  }
  return base;
}

export function getFtpCredentialsStatus(): FtpCredentialsStatus {
  const user = (process.env.FTP_USER || '').trim();
  const host = (process.env.FTP_HOST || '').trim();
  const configured = Boolean(host && user);
  const userMasked = user ? `${user.slice(0, 2)}***` : null;

  return {
    configured,
    userMasked,
    envHost: host,
    envPort: Math.max(1, Math.min(65535, Number(process.env.FTP_PORT || 21) || 21)),
    envUser: user,
    envSecure: process.env.FTP_SECURE === 'true',
    envRemoteDir: (process.env.FTP_REMOTE_DIR || '/twitch_videos').trim() || '/twitch_videos',
  };
}

export function resolveEffectiveFtpConfig(cfg?: FtpConfigInput): {
  host: string;
  port: number;
  user: string;
  password: string;
  secure: boolean;
  remoteDir: string;
} {
  const env = getFtpCredentialsStatus();
  const settings = getSettings();
  const host = (cfg?.host ?? settings.ftp_host ?? env.envHost).trim();
  const port = Math.max(1, Math.min(65535, Number(cfg?.port ?? settings.ftp_port ?? env.envPort) || 21));
  const user = (cfg?.user ?? settings.ftp_user ?? env.envUser).trim();
  const password = (cfg?.password ?? settings.ftp_password ?? getEnvPassword()).trim();
  const secure = cfg?.secure !== undefined ? Boolean(cfg.secure) : settings.ftp_secure ?? env.envSecure;
  const remoteDir = normalizeRemoteDir(cfg?.remote_dir ?? settings.ftp_remote_dir ?? env.envRemoteDir);

  return { host, port, user, password, secure, remoteDir };
}

export function isTransientFtpError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  return (
    msg.includes('timeout') ||
    msg.includes('econnreset') ||
    msg.includes('epipe') ||
    msg.includes('etimedout') ||
    msg.includes('ehostunreach') ||
    msg.includes('enetunreach') ||
    msg.includes('fin packet') ||
    msg.includes('closed connection unexpectedly') ||
    msg.includes('connection reset') ||
    msg.includes('socket closed due to transmission error') ||
    msg.includes('premature close') ||
    msg.includes('421') ||
    msg.includes('425') ||
    msg.includes('426')
  );
}

let ftpTransferActive = false;
const ftpTransferWaiters: Array<() => void> = [];

export async function acquireFtpTransferSlot(options?: {
  isCancelled?: () => boolean;
  onRegisterCancel?: (wakeUp: () => void) => void;
}): Promise<() => void> {
  while (ftpTransferActive) {
    if (options?.isCancelled?.()) {
      throw new Error('Cancelled by administrator');
    }
    await new Promise<void>((resolve) => {
      const wakeUp = () => {
        const idx = ftpTransferWaiters.indexOf(wakeUp);
        if (idx !== -1) ftpTransferWaiters.splice(idx, 1);
        resolve();
      };
      ftpTransferWaiters.push(wakeUp);
      options?.onRegisterCancel?.(wakeUp);
    });
  }

  if (options?.isCancelled?.()) {
    throw new Error('Cancelled by administrator');
  }

  ftpTransferActive = true;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    ftpTransferActive = false;
    const next = ftpTransferWaiters.shift();
    if (next) next();
  };
}

function attachDataSocketKeepAlive(client: Client): void {
  let lastSocket: unknown = null;
  client.trackProgress(() => {
    const ds = client.ftp.dataSocket;
    if (ds && ds !== lastSocket) {
      lastSocket = ds;
      try {
        ds.setKeepAlive?.(true, 15_000);
        ds.setNoDelay?.(true);
      } catch {
        // ignore socket option errors
      }
    }
  });
}

export async function createConnectedFtpClient(
  cfg?: FtpConfigInput,
  timeoutMs = 300_000
): Promise<{
  client: Client;
  remoteDir: string;
  effective: ReturnType<typeof resolveEffectiveFtpConfig>;
}> {
  const effective = resolveEffectiveFtpConfig(cfg);
  if (!effective.host) {
    throw new Error('Укажите FTP Host (адрес сервера) в настройках.');
  }
  if (!effective.user) {
    throw new Error('Укажите FTP Username (пользователя) в настройках.');
  }

  const client = new Client(timeoutMs);
  client.ftp.verbose = false;

  try {
    await client.access({
      host: effective.host,
      port: effective.port,
      user: effective.user,
      password: effective.password,
      secure: effective.secure,
    });
    try {
      client.ftp.socket?.setKeepAlive?.(true, 15_000);
      client.ftp.socket?.setNoDelay?.(true);
    } catch {
      // ignore socket option errors
    }
    await client.ensureDir(effective.remoteDir);
    await client.cd(effective.remoteDir);
    return { client, remoteDir: effective.remoteDir, effective };
  } catch (err) {
    client.close();
    const rawMsg = err instanceof Error ? err.message : 'unknown';
    const low = rawMsg.toLowerCase();
    let hint = '';
    if (low.includes('timeout')) {
      hint = ' Сервер не ответил вовремя — проверьте адрес, порт 21, файрвол VPS и попробуйте отключить FTPS (TLS).';
    } else if (
      effective.secure &&
      (low.includes('tls') || low.includes('ssl') || low.includes('cert') || low.includes('altname') || low.includes('self-signed'))
    ) {
      hint = ' Ошибка TLS/SSL сертификата FTPS — попробуйте снять галочку «Использовать FTP через TLS (FTPS)».';
    }
    throw new Error(`Не удалось подключиться к FTP ${effective.host}:${effective.port}: ${rawMsg}.${hint}`);
  }
}

export async function testFtpConnection(cfg?: FtpConfigInput): Promise<{
  ok: boolean;
  host: string;
  port: number;
  remoteDir: string;
  message: string;
}> {
  const { client, remoteDir, effective } = await createConnectedFtpClient(cfg, 12_000);
  try {
    try {
      const list = await client.list();
      return {
        ok: true,
        host: effective.host,
        port: effective.port,
        remoteDir,
        message: `FTP-подключение успешно установлено. Удаленная директория "${remoteDir}" доступна (файлов: ${list.length}).`,
      };
    } catch (listErr) {
      const raw = listErr instanceof Error ? listErr.message : 'unknown';
      throw new Error(
        `Авторизация и переход в "${remoteDir}" прошли успешно, но пассивный канал данных (PASV/LIST) не ответил: ${raw}. Попробуйте отключить «Использовать FTP через TLS (FTPS)» или разрешить исходящие пассивные порты на VPS.`
      );
    }
  } finally {
    client.close();
  }
}

export async function uploadFileToFtp(
  cfg: FtpConfigInput,
  localFilePath: string,
  remoteFileName: string,
  options?: {
    onRetry?: (attempt: number, uploadedBytes: number, errorMessage: string) => void;
  }
): Promise<void> {
  const safeName = sanitizeRemoteFileName(remoteFileName);
  const localSize = fs.statSync(localFilePath).size;
  const maxConsecutiveRetries = 5;
  const maxTotalRetries = 15;
  const releaseSlot = await acquireFtpTransferSlot();

  let consecutiveRetries = 0;
  let totalRetries = 0;
  let lastKnownRemoteSize = 0;
  let allowAppend = true;

  try {
    while (true) {
      const { client } = await createConnectedFtpClient(cfg, 300_000);
      attachDataSocketKeepAlive(client);
      try {
        let resumeOffset = 0;
        if (totalRetries > 0) {
          try {
            const remoteSize = await client.size(safeName);
            if (remoteSize === localSize) {
              return;
            }
            if (remoteSize > lastKnownRemoteSize) {
              lastKnownRemoteSize = remoteSize;
              consecutiveRetries = 0;
            }
            if (allowAppend && remoteSize > 0 && remoteSize < localSize) {
              resumeOffset = remoteSize;
            }
          } catch {
            resumeOffset = 0;
          }
        }

        if (resumeOffset > 0) {
          try {
            await client.appendFrom(localFilePath, safeName, { localStart: resumeOffset });
            return;
          } catch (appendErr) {
            if (!isTransientFtpError(appendErr)) {
              allowAppend = false;
              await client.uploadFrom(localFilePath, safeName);
              return;
            }
            throw appendErr;
          }
        } else {
          await client.uploadFrom(localFilePath, safeName);
          return;
        }
      } catch (err) {
        if (
          consecutiveRetries < maxConsecutiveRetries &&
          totalRetries < maxTotalRetries &&
          isTransientFtpError(err)
        ) {
          consecutiveRetries += 1;
          totalRetries += 1;
          const msg = err instanceof Error ? err.message : String(err);
          options?.onRetry?.(consecutiveRetries, lastKnownRemoteSize, msg);
          await new Promise((r) => setTimeout(r, Math.min(30_000, consecutiveRetries * 3_000)));
          continue;
        }
        throw err;
      } finally {
        client.trackProgress();
        client.close();
      }
    }
  } finally {
    releaseSlot();
  }
}

export async function uploadStreamToFtp(
  cfg: FtpConfigInput,
  sourceStream: Readable,
  remoteFileName: string,
  options?: {
    onClientReady?: (client: Client) => void;
    slotAlreadyAcquired?: boolean;
  }
): Promise<{ sizeBytes: number | null }> {
  const safeName = sanitizeRemoteFileName(remoteFileName);
  const releaseSlot = options?.slotAlreadyAcquired ? () => {} : await acquireFtpTransferSlot();
  try {
    const { client } = await createConnectedFtpClient(cfg, 300_000);
    attachDataSocketKeepAlive(client);
    options?.onClientReady?.(client);
    try {
      await client.uploadFrom(sourceStream, safeName);
      let sizeBytes: number | null = null;
      try {
        const sz = await client.size(safeName);
        if (Number.isFinite(sz) && sz >= 0) {
          sizeBytes = sz;
        }
      } catch {
        // Some FTP servers disallow SIZE immediately after STOR; fallback to byte counter
      }
      return { sizeBytes };
    } finally {
      client.trackProgress();
      client.close();
    }
  } finally {
    releaseSlot();
  }
}

export async function headFtpObject(
  cfg: FtpConfigInput,
  remoteFileName: string
): Promise<{ exists: boolean; sizeBytes: number }> {
  const safeName = sanitizeRemoteFileName(remoteFileName);
  const { client } = await createConnectedFtpClient(cfg);
  try {
    const size = await client.size(safeName);
    return { exists: size >= 0, sizeBytes: Math.max(0, size) };
  } catch {
    return { exists: false, sizeBytes: 0 };
  } finally {
    client.close();
  }
}

export async function deleteFtpObject(
  cfg: FtpConfigInput,
  remoteFileName: string
): Promise<void> {
  const safeName = sanitizeRemoteFileName(remoteFileName);
  const { client } = await createConnectedFtpClient(cfg);
  try {
    await client.remove(safeName);
  } catch {
    // ignore if already deleted
  } finally {
    client.close();
  }
}

export async function readFtpObjectRange(
  cfg: FtpConfigInput,
  remoteFileName: string,
  start: number,
  end: number
): Promise<Buffer> {
  const safeName = sanitizeRemoteFileName(remoteFileName);
  const targetBytes = Math.max(0, end - start + 1);
  if (targetBytes === 0) {
    return Buffer.alloc(0);
  }

  const { client } = await createConnectedFtpClient(cfg);
  const chunks: Buffer[] = [];
  let collected = 0;
  let settledEarly = false;

  return await new Promise<Buffer>((resolve, reject) => {
    const writable = new Writable({
      write(chunk, _encoding, callback) {
        if (settledEarly) {
          callback();
          return;
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = targetBytes - collected;
        if (remaining > 0) {
          const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
          chunks.push(slice);
          collected += slice.length;
        }
        callback();

        if (collected >= targetBytes && !settledEarly) {
          settledEarly = true;
          const result = Buffer.concat(chunks, Math.min(collected, targetBytes));
          client.close();
          resolve(result);
        }
      },
    });

    client
      .downloadTo(writable, safeName, start)
      .then(() => {
        client.close();
        if (!settledEarly) {
          settledEarly = true;
          resolve(Buffer.concat(chunks, Math.min(collected, targetBytes)));
        }
      })
      .catch((err) => {
        client.close();
        if (!settledEarly) {
          settledEarly = true;
          reject(err);
        }
      });
  });
}

export async function pipeFtpObjectToWritable(
  cfg: FtpConfigInput,
  remoteFileName: string,
  destination: Writable,
  start = 0,
  options?: { onClientReady?: (client: Client) => void }
): Promise<void> {
  const safeName = sanitizeRemoteFileName(remoteFileName);
  const { client } = await createConnectedFtpClient(cfg);
  options?.onClientReady?.(client);
  try {
    await client.downloadTo(destination, safeName, start);
  } finally {
    client.close();
  }
}

export async function streamFtpFileInChunks(
  cfg: FtpConfigInput,
  remoteFileName: string,
  chunkSize: number,
  onChunk: (chunk: Buffer, offset: number) => Promise<void>,
  options?: {
    maxConsecutiveRetries?: number;
    maxTotalRetries?: number;
    onRetry?: (attempt: number, offset: number, errorMessage: string) => void;
  }
): Promise<void> {
  const safeName = sanitizeRemoteFileName(remoteFileName);
  const maxConsecutiveRetries = options?.maxConsecutiveRetries ?? 5;
  const maxTotalRetries = options?.maxTotalRetries ?? 20;
  let offset = 0;
  let consecutiveRetries = 0;
  let totalRetries = 0;

  const releaseSlot = await acquireFtpTransferSlot();
  try {
    while (true) {
      const attemptStartOffset = offset;
      let pendingBuffers: Buffer[] = [];
      let pendingBytes = 0;
      let chunkCallbackError: unknown = null;

      const writable = new Writable({
        write(chunk, _encoding, callback) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (buf.length > 0) {
            pendingBuffers.push(buf);
            pendingBytes += buf.length;
          }

          if (pendingBytes < chunkSize) {
            callback();
            return;
          }

          void (async () => {
            try {
              while (pendingBytes >= chunkSize) {
                const combined = Buffer.concat(pendingBuffers, pendingBytes);
                const slice = combined.subarray(0, chunkSize);
                const rest = combined.subarray(chunkSize);
                pendingBuffers = rest.length > 0 ? [rest] : [];
                pendingBytes = rest.length;

                await onChunk(slice, offset);
                offset += slice.length;
              }
              callback();
            } catch (err) {
              chunkCallbackError = err;
              callback(err instanceof Error ? err : new Error(String(err)));
            }
          })();
        },
        final(callback) {
          if (pendingBytes <= 0) {
            callback();
            return;
          }
          void (async () => {
            try {
              const remainder = Buffer.concat(pendingBuffers, pendingBytes);
              pendingBuffers = [];
              pendingBytes = 0;
              await onChunk(remainder, offset);
              offset += remainder.length;
              callback();
            } catch (err) {
              chunkCallbackError = err;
              callback(err instanceof Error ? err : new Error(String(err)));
            }
          })();
        },
      });

      let client: Client | null = null;
      try {
        const connected = await createConnectedFtpClient(cfg, 300_000);
        client = connected.client;
        attachDataSocketKeepAlive(client);
        await client.downloadTo(writable, safeName, offset);
        return;
      } catch (err) {
        if (chunkCallbackError) {
          throw chunkCallbackError;
        }
        if (offset > attemptStartOffset) {
          consecutiveRetries = 0;
        }
        if (
          consecutiveRetries < maxConsecutiveRetries &&
          totalRetries < maxTotalRetries &&
          isTransientFtpError(err)
        ) {
          consecutiveRetries += 1;
          totalRetries += 1;
          const msg = err instanceof Error ? err.message : String(err);
          options?.onRetry?.(consecutiveRetries, offset, msg);
          await new Promise((r) => setTimeout(r, Math.min(30_000, consecutiveRetries * 3_000)));
          continue;
        }
        throw err;
      } finally {
        client?.trackProgress();
        client?.close();
      }
    }
  } finally {
    releaseSlot();
  }
}
