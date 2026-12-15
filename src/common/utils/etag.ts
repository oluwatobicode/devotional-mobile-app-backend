import { createHash } from 'node:crypto';

/** If-None-Match uses weak comparison: `W/"x"` matches `"x"`; `*` matches anything. */
export function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const strip = (tag: string) => tag.trim().replace(/^W\//, '');
  return header
    .split(',')
    .some((tag) => tag.trim() === '*' || strip(tag) === strip(etag));
}

/** A strong ETag for a JSON body: any change in what is sent changes it. */
export function contentEtag(body: unknown): string {
  const hash = createHash('sha256').update(JSON.stringify(body));
  return `"${hash.digest('base64url').slice(0, 27)}"`;
}
