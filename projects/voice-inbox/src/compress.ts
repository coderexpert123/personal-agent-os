/**
 * Response compression (2026-12-27): gzip for JSON API bodies, HTML, and
 * static text assets when the request accepts it. One small module so
 * server.ts and its tests share the same Accept-Encoding parser and static
 * cache.
 */
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

/** Bodies smaller than this stay uncompressed. */
export const GZIP_MIN_BYTES = 1024;

/**
 * True when the request's Accept-Encoding header permits gzip. A missing or
 * blank header, or identity-only, is false; an explicit gzip q=0 is refused
 * even when `*` is present.
 */
export function acceptsGzip(acceptEncoding: string | string[] | undefined): boolean {
  if (acceptEncoding === undefined) return false;
  const raw = Array.isArray(acceptEncoding) ? acceptEncoding.join(',') : acceptEncoding;
  let gzipQ: number | null = null;
  let wildcardQ: number | null = null;
  for (const part of raw.split(',')) {
    const tokens = part.split(';');
    const coding = tokens[0].trim().toLowerCase();
    if (coding === '') continue;
    let q = 1;
    for (const param of tokens.slice(1)) {
      const match = /^\s*q\s*=\s*(.*?)\s*$/i.exec(param);
      if (match) {
        const parsed = Number(match[1]);
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (coding === 'gzip' || coding === 'x-gzip') {
      gzipQ = gzipQ === null ? q : Math.max(gzipQ, q);
    } else if (coding === '*') {
      wildcardQ = wildcardQ === null ? q : Math.max(wildcardQ, q);
    }
  }
  if (gzipQ !== null) return gzipQ > 0;
  if (wildcardQ !== null) return wildcardQ > 0;
  return false;
}

/** gzip UTF-8 text. */
export function gzipText(text: string): Buffer {
  return gzipSync(Buffer.from(text, 'utf8'));
}

/** Gzipped static file bytes, cached in memory keyed by path + mtime + size. */
const staticGzipCache = new Map<string, Buffer>();

export function gzipStaticFile(path: string, mtimeMs: number, size: number): Buffer {
  const key = `${path}\u0000${mtimeMs}\u0000${size}`;
  const cached = staticGzipCache.get(key);
  if (cached !== undefined) return cached;
  const compressed = gzipSync(readFileSync(path));
  staticGzipCache.set(key, compressed);
  return compressed;
}
