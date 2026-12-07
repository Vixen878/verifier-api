import crypto from 'crypto';

/**
 * Constant-time secret comparison. Both sides are hashed first so
 * timingSafeEqual always sees equal-length buffers. Non-string input never matches.
 */
export function safeEqual(supplied: unknown, expected: string): boolean {
  if (typeof supplied !== 'string') return false;
  return crypto.timingSafeEqual(
    crypto.createHash('sha256').update(supplied).digest(),
    crypto.createHash('sha256').update(expected).digest(),
  );
}
