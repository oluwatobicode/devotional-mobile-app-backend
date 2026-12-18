import { z } from 'zod';

// postgres text and jsonb can't hold U+0000, so requests refuse it (400)

export const NUL_MESSAGE = 'Text can’t contain a NUL character (\\u0000).';

export function hasNul(value: string): boolean {
  return value.includes('\u0000');
}

// z.string() that refuses NUL; chain .trim() / .min() / .max() as usual
export function safeString() {
  return z.string().refine((s) => !hasNul(s), NUL_MESSAGE);
}

// true when any string (or key) in a parsed request holds a NUL; iterative, bounded
export function containsNul(value: unknown, maxNodes = 200_000): boolean {
  const stack: unknown[] = [value];
  let seen = 0;
  while (stack.length) {
    const v = stack.pop();
    if (++seen > maxNodes) return false;
    if (typeof v === 'string') {
      if (hasNul(v)) return true;
    } else if (Array.isArray(v)) {
      for (const item of v) stack.push(item);
    } else if (v && typeof v === 'object') {
      for (const [k, item] of Object.entries(v)) {
        if (hasNul(k)) return true;
        stack.push(item);
      }
    }
  }
  return false;
}
