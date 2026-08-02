/**
 * Simple in-memory rate limiter. For multi-instance production deployments,
 * swap this for a Redis-backed store (e.g., Upstash Redis).
 */

const DEFAULT_WINDOW_MS = 60_000;

const buckets = new Map();

/**
 * Clean up expired bucket entries periodically to avoid unbounded growth.
 */
setInterval(() => {
  const now = Date.now();
  for (const [key, record] of buckets.entries()) {
    if (now - record.start > record.windowMs * 2) {
      buckets.delete(key);
    }
  }
}, 60_000);

/**
 * Check whether a request is within the allowed rate limit.
 *
 * @param {Object} params
 * @param {string} params.key
 * @param {number} params.limit
 * @param {number} [params.windowMs]
 * @returns {{ allowed: boolean; remaining: number; resetAt: number }}
 */
function checkRateLimit({ key, limit, windowMs = DEFAULT_WINDOW_MS }) {
  // Can't identify the caller at all — allow rather than lock everyone out.
  if (key === null || key === undefined) {
    return { allowed: true, remaining: limit, resetAt: Date.now() + windowMs };
  }

  // Fail closed on misconfiguration instead of silently allowing traffic.
  if (
    !Number.isFinite(limit) ||
    limit <= 0 ||
    !Number.isFinite(windowMs) ||
    windowMs <= 0
  ) {
    // eslint-disable-next-line no-console
    console.warn(
      `[rateLimit] Misconfigured limit/windowMs for key "${key}" (limit=${limit}, windowMs=${windowMs}); denying request.`
    );
    return { allowed: false, remaining: 0, resetAt: Date.now() + windowMs };
  }

  const now = Date.now();
  const record = buckets.get(key);

  if (!record || now - record.start >= record.windowMs) {
    buckets.set(key, { count: 1, start: now, windowMs });
    return {
      allowed: true,
      remaining: Math.max(0, limit - 1),
      resetAt: now + windowMs,
    };
  }

  if (record.count >= limit) {
    return {
      allowed: false,
      remaining: 0,
      resetAt: record.start + record.windowMs,
    };
  }

  record.count += 1;
  return {
    allowed: true,
    remaining: Math.max(0, limit - record.count),
    resetAt: record.start + record.windowMs,
  };
}

/**
 * Build a rate-limit key from a NextApiRequest.
 * Prefers authenticated user id, falls back to IP + route.
 *
 * @param {import('next').NextApiRequest} req
 * @param {string} suffix
 * @param {string} [userId]
 * @returns {string}
 */
function getRateLimitKey(req, suffix, userId) {
  if (typeof userId === 'string' && userId.length > 0) {
    return `user:${userId}:${suffix}`;
  }

  // Only trust X-Forwarded-For when explicitly deployed behind a proxy;
  // otherwise it is trivially spoofable by clients.
  let ip;
  if (process.env.TRUST_PROXY === 'true') {
    const forwarded = req.headers['x-forwarded-for'];
    ip = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  }
  ip = ip || req.socket?.remoteAddress || 'unknown';

  return `ip:${ip}:${suffix}`;
}

module.exports = {
  checkRateLimit,
  getRateLimitKey,
  DEFAULT_WINDOW_MS,
};
