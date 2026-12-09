export const DEFAULTS = {
  negativeTtlMinMs: 500,
  negativeTtlMaxMs: 5000,
  refreshRatio: 0.7,
  upstreamTimeoutMs: 10,
  upstreamRetryCount: 1,
  upstreamBaseLatencyMs: 12,
  maxCnameHops: 8,
  maxInflightPerKey: 1,
};

export function clampNegativeTtl(ttlMs, options = {}) {
  const min = options.negativeTtlMinMs ?? DEFAULTS.negativeTtlMinMs;
  const max = options.negativeTtlMaxMs ?? DEFAULTS.negativeTtlMaxMs;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    return min;
  }
  return Math.min(max, Math.max(min, ttlMs));
}
