import { createHmac, randomUUID } from 'node:crypto';

export function uid(): string {
  return randomUUID();
}

export function shortId(len = 6): string {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function fromB64url(input: string): Buffer {
  const pad = input.length % 4 === 0 ? '' : '='.repeat(4 - (input.length % 4));
  return Buffer.from(input.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

export interface TokenPayload {
  sub: string;
  exp: number;
  iat: number;
}

/** HS256 JWT（零依赖，够用；生产可换 jose/RS256） */
export function signToken(userId: string, secret: string, ttlMs: number, now: number): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ sub: userId, iat: Math.floor(now / 1000), exp: Math.floor((now + ttlMs) / 1000) }));
  const sig = b64url(createHmac('sha256', secret).update(`${header}.${payload}`).digest());
  return `${header}.${payload}.${sig}`;
}

export function verifyToken(token: string, secret: string, now: number): TokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  const expected = b64url(createHmac('sha256', secret).update(`${header}.${payload}`).digest());
  if (expected !== sig) return null;
  try {
    const data = JSON.parse(fromB64url(payload).toString('utf8')) as TokenPayload;
    if (typeof data.sub !== 'string') return null;
    if (typeof data.exp !== 'number' || data.exp * 1000 <= now) return null;
    return data;
  } catch {
    return null;
  }
}
