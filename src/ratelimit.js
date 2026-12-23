// Tiny fixed-window rate limiter, per IP, in-memory (resets on restart).

const buckets = new Map();

export function rateLimit(windowMs, max, name) {
  return (req, res, next) => {
    const window = Math.floor(Date.now() / windowMs);
    const key = name + ':' + (req.ip || 'unknown') + ':' + window;
    const n = (buckets.get(key) || 0) + 1;
    buckets.set(key, n);
    if (buckets.size > 5000) {
      for (const k of buckets.keys()) {
        if (!k.endsWith(':' + window)) buckets.delete(k);
      }
    }
    if (n > max) return res.status(429).json({ error: 'Too many requests - slow down.' });
    next();
  };
}
