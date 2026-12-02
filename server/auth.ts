import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import { db } from './db.ts';
import type { AuthStatus } from '../src/types.ts';

const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

interface ResolvedServerCredentials {
  source: 'server_file' | 'server_env' | 'preview_setup' | 'unconfigured';
  username?: string;
  plainPassword?: string;
  passwordHash?: string;
  salt?: string;
}

function hashPasswordScrypt(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function readPrivateCredentialsFile(): { username: string; password?: string; passwordHash?: string; salt?: string } | null {
  const configuredPath = process.env.ADMIN_CREDENTIALS_FILE?.trim();
  const candidatePaths = configuredPath
    ? [path.resolve(configuredPath)]
    : [
        path.resolve(process.cwd(), '.server-secrets', 'admin.json'),
        path.resolve(process.cwd(), '.server-secrets', 'admin.env'),
      ];

  for (const filePath of candidatePaths) {
    // Never read credentials from public/ or dist/ webroots
    const publicDir = path.resolve(process.cwd(), 'public') + path.sep;
    const distDir = path.resolve(process.cwd(), 'dist') + path.sep;
    if (filePath.startsWith(publicDir) || filePath.startsWith(distDir)) {
      continue;
    }

    if (!fs.existsSync(filePath)) continue;

    try {
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      if (!raw) continue;

      if (filePath.endsWith('.json')) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const username = typeof parsed.username === 'string' ? parsed.username.trim() : '';
        const password = typeof parsed.password === 'string' ? parsed.password : undefined;
        const passwordHash = typeof parsed.password_hash === 'string' ? parsed.password_hash : undefined;
        const salt = typeof parsed.salt === 'string' ? parsed.salt : undefined;
        if (username && (password || (passwordHash && salt))) {
          return { username, password, passwordHash, salt };
        }
      } else {
        const map = new Map<string, string>();
        for (const line of raw.split(/\r?\n/)) {
          const clean = line.trim();
          if (!clean || clean.startsWith('#')) continue;
          const idx = clean.indexOf('=');
          if (idx === -1) continue;
          const k = clean.slice(0, idx).trim();
          const v = clean.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
          map.set(k, v);
        }
        const username = map.get('ADMIN_USERNAME') || '';
        const password = map.get('ADMIN_PASSWORD');
        const passwordHash = map.get('ADMIN_PASSWORD_HASH');
        const salt = map.get('ADMIN_PASSWORD_SALT');
        if (username && (password || (passwordHash && salt))) {
          return { username, password, passwordHash, salt };
        }
      }
    } catch {
      // Ignore unreadable credentials file
    }
  }

  return null;
}

export function resolveServerCredentials(): ResolvedServerCredentials {
  // 1. Private server credentials file outside public webroot takes top priority
  const fileCreds = readPrivateCredentialsFile();
  if (fileCreds) {
    return {
      source: 'server_file',
      username: fileCreds.username,
      plainPassword: fileCreds.password,
      passwordHash: fileCreds.passwordHash,
      salt: fileCreds.salt,
    };
  }

  // 2. Server environment variables (Docker Compose .env / Cloud Run / AI Studio Secrets)
  const envPass = process.env.ADMIN_PASSWORD?.trim();
  const envHash = process.env.ADMIN_PASSWORD_HASH?.trim();
  const envSalt = process.env.ADMIN_PASSWORD_SALT?.trim();
  const envUser = process.env.ADMIN_USERNAME?.trim() || 'admin';
  if (envPass || (envHash && envSalt)) {
    return {
      source: 'server_env',
      username: envUser,
      plainPassword: envPass,
      passwordHash: envHash,
      salt: envSalt,
    };
  }

  // 3. Preview fallback (claimed via one-time inline setup form in SQLite)
  const row = db.prepare('SELECT username, password_hash, salt FROM admin_credentials WHERE id = 1').get() as
    | { username: string; password_hash: string; salt: string }
    | undefined;
  if (row) {
    return {
      source: 'preview_setup',
      username: row.username,
      passwordHash: row.password_hash,
      salt: row.salt,
    };
  }

  return { source: 'unconfigured' };
}

export function verifyCredentials(username: string, password: string): boolean {
  const creds = resolveServerCredentials();
  if (creds.source === 'unconfigured' || !creds.username) return false;
  if (!constantTimeEquals(username.trim(), creds.username)) return false;

  if (creds.passwordHash && creds.salt) {
    const candidateHash = hashPasswordScrypt(password, creds.salt);
    return constantTimeEquals(candidateHash, creds.passwordHash);
  }
  if (creds.plainPassword) {
    return constantTimeEquals(password, creds.plainPassword);
  }
  return false;
}

export function claimFirstRunAdmin(username: string, password: string): void {
  const creds = resolveServerCredentials();
  if (creds.source !== 'unconfigured') {
    throw new Error('Учётные данные администратора уже настроены на сервере.');
  }
  const cleanUser = username.trim();
  if (!/^[a-zA-Z0-9_.-]{3,40}$/.test(cleanUser)) {
    throw new Error('Логин должен содержать 3–40 латинских символов или цифр.');
  }
  if (password.length < 8) {
    throw new Error('Пароль должен содержать минимум 8 символов.');
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPasswordScrypt(password, salt);
  db.prepare(
    'INSERT INTO admin_credentials (id, username, password_hash, salt, updated_at) VALUES (1, ?, ?, ?, ?)'
  ).run(cleanUser, hash, salt, new Date().toISOString());
}

export function signSessionToken(username: string): string {
  const payload = Buffer.from(
    JSON.stringify({
      u: username,
      exp: Date.now() + TOKEN_TTL_MS,
    })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySessionToken(token: string): { username: string } | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  if (!constantTimeEquals(sig, expectedSig)) return null;

  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { u?: string; exp?: number };
    if (!decoded.u || !decoded.exp || decoded.exp < Date.now()) return null;
    return { username: decoded.u };
  } catch {
    return null;
  }
}

export function getAuthStatus(req: Request): AuthStatus {
  const creds = resolveServerCredentials();
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const session = token ? verifySessionToken(token) : null;

  return {
    configured: creds.source !== 'unconfigured',
    authenticated: Boolean(session),
    username: session?.username || null,
    source: creds.source,
  };
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const status = getAuthStatus(req);
  if (!status.authenticated) {
    res.status(401).json({ error: 'Требуется авторизация администратора.' });
    return;
  }
  next();
}

export function signVideoStreamToken(videoId: number, username: string): string {
  const payload = Buffer.from(
    JSON.stringify({
      vid: videoId,
      u: username,
      exp: Date.now() + 30 * 60 * 1000,
    })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(`stream:${payload}`).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyVideoStreamToken(token: string, expectedVideoId: number): boolean {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(`stream:${payload}`).digest('base64url');
  if (!constantTimeEquals(sig, expectedSig)) return false;

  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      vid?: number;
      exp?: number;
    };
    return decoded.vid === expectedVideoId && typeof decoded.exp === 'number' && decoded.exp >= Date.now();
  } catch {
    return false;
  }
}
