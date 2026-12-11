import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fgRgb, style } from './ansi.mjs';

export const WINDOW_8H_MS = 8 * 60 * 60 * 1000;
export const WINDOW_7D_MS = 7 * 24 * 60 * 60 * 1000;
export const MINUTE_MS = 60 * 1000;
export const MTIME_GRACE_MS = 5 * 60 * 1000;
export const DEFAULT_SCAN_TTL_MS = 5 * 1000;

const TOKEN_FIELD_MARKERS = [
  '"input_tokens"',
  '"output_tokens"',
  '"cache_read_tokens"',
  '"cache_creation_tokens"',
  '"cache_write_tokens"',
];

function nonNegFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function canonicalPath(targetPath) {
  const resolved = path.resolve(String(targetPath));
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isInsideDir(filePath, dirPath) {
  const prefix = dirPath.endsWith(path.sep) ? dirPath : `${dirPath}${path.sep}`;
  return filePath.startsWith(prefix);
}

/**
 * Default path for the incremental token usage cache file.
 */
export function defaultUsageCachePath() {
  return path.join(os.tmpdir(), 'agy-hud-token-usage.json');
}

/**
 * Normalize usage counting mode ('all' includes cache reads; 'uncached' excludes them).
 */
export function parseUsageMode(rawMode) {
  const text = String(rawMode ?? '').trim().toLowerCase();
  if (text === 'uncached' || text === 'no-cache' || text === 'nocache') {
    return 'uncached';
  }
  return 'all';
}

/**
 * Parse scan throttle TTL (in seconds) into milliseconds.
 */
export function parseScanTtlMs(rawSec, fallback = DEFAULT_SCAN_TTL_MS) {
  if (rawSec === undefined || rawSec === null || rawSec === '') {
    return fallback;
  }
  const n = Number(rawSec);
  if (!Number.isFinite(n) || n < 0) {
    return fallback;
  }
  return Math.floor(n * 1000);
}

/**
 * Infer the parent `brain` directory from a session transcript path when applicable.
 */
export function inferBrainDirFromTranscript(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) {
    return null;
  }
  const resolved = path.resolve(transcriptPath.trim(), '../../../..');
  return path.basename(resolved) === 'brain' ? resolved : null;
}

/**
 * Resolve deduplicated canonical brain directories to aggregate transcripts from.
 */
export function resolveBrainDirs(
  payload,
  { env = process.env, homedir = os.homedir(), brainDirs } = {}
) {
  let candidates = [];

  if (Array.isArray(brainDirs)) {
    candidates = brainDirs
      .filter((dir) => typeof dir === 'string' && dir.trim())
      .map((dir) => dir.trim());
  } else if (typeof env?.AGY_HUD_BRAIN_DIR === 'string' && env.AGY_HUD_BRAIN_DIR.trim()) {
    candidates = env.AGY_HUD_BRAIN_DIR.split(path.delimiter)
      .map((dir) => dir.trim())
      .filter(Boolean);
  } else {
    candidates = [
      inferBrainDirFromTranscript(payload?.transcript_path),
      path.join(homedir, '.gemini', 'antigravity-cli', 'brain'),
      path.join(homedir, '.gemini', 'antigravity', 'brain'),
    ].filter(Boolean);
  }

  const seen = new Set();
  const resolvedDirs = [];
  for (const dir of candidates) {
    const canon = canonicalPath(dir);
    if (!seen.has(canon)) {
      seen.add(canon);
      resolvedDirs.push(canon);
    }
  }
  return resolvedDirs;
}

function lineMayContainTokens(line) {
  if (!line || !line.includes('_tokens"')) {
    return false;
  }
  return TOKEN_FIELD_MARKERS.some((marker) => line.includes(marker));
}

/**
 * Parse a transcript.jsonl file into sorted 1-minute token buckets:
 * [minuteEpoch, inputPlusCacheWrite, cacheRead, output].
 */
export function parseTranscriptBuckets(filePath, minMinuteEpoch) {
  const text = fs.readFileSync(filePath, 'utf8');
  const byMinute = new Map();

  for (const line of text.split('\n')) {
    if (!lineMayContainTokens(line)) {
      continue;
    }

    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      continue;
    }

    const rawInp = nonNegFinite(obj.input_tokens);
    const rawCacheCreate = nonNegFinite(obj.cache_creation_tokens);
    const rawCacheWrite = nonNegFinite(obj.cache_write_tokens);
    const rawCacheRead = nonNegFinite(obj.cache_read_tokens);
    const rawOut = nonNegFinite(obj.output_tokens);

    if (
      rawInp === null &&
      rawCacheCreate === null &&
      rawCacheWrite === null &&
      rawCacheRead === null &&
      rawOut === null
    ) {
      continue;
    }

    const tsMs =
      typeof obj.created_at === 'string' && obj.created_at
        ? Date.parse(obj.created_at)
        : NaN;
    if (!Number.isFinite(tsMs)) {
      continue;
    }

    const minuteEpoch = Math.floor(tsMs / MINUTE_MS);
    if (minMinuteEpoch !== undefined && minuteEpoch < minMinuteEpoch) {
      continue;
    }

    const inp = (rawInp ?? 0) + (rawCacheCreate ?? 0) + (rawCacheWrite ?? 0);
    const cacheRead = rawCacheRead ?? 0;
    const out = rawOut ?? 0;

    let bucket = byMinute.get(minuteEpoch);
    if (!bucket) {
      bucket = [minuteEpoch, 0, 0, 0];
      byMinute.set(minuteEpoch, bucket);
    }
    bucket[1] += inp;
    bucket[2] += cacheRead;
    bucket[3] += out;
  }

  return Array.from(byMinute.values()).sort((a, b) => a[0] - b[0]);
}

function emptyUsageCache() {
  return { version: 1, scans: {}, files: {} };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readUsageCache(cachePath) {
  try {
    if (!fs.existsSync(cachePath)) {
      return emptyUsageCache();
    }
    const raw = fs.readFileSync(cachePath, 'utf8');
    if (!raw.trim()) {
      return emptyUsageCache();
    }
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return emptyUsageCache();
    }
    return {
      version: 1,
      scans: isPlainObject(parsed.scans) ? { ...parsed.scans } : {},
      files: isPlainObject(parsed.files) ? { ...parsed.files } : {},
    };
  } catch {
    return emptyUsageCache();
  }
}

function writeUsageCacheAtomic(cachePath, data) {
  const dir = path.dirname(cachePath);
  const rand = Math.random().toString(36).slice(2, 8);
  const tmpPath = path.join(
    dir,
    `.${path.basename(cachePath)}.${process.pid}.${rand}.tmp`
  );
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(data), {
      encoding: 'utf8',
      mode: 0o600,
    });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // Ignore chmod errors on filesystems without POSIX permissions
      }
    }
    fs.renameSync(tmpPath, cachePath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Fail open silently
    }
  }
}

function refreshTranscriptFile(filePath, cache, minMtimeMs, pruneBucketMin) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch {
    return { exists: false, dirty: false };
  }
  if (!st.isFile() || st.mtimeMs < minMtimeMs) {
    return { exists: false, dirty: false };
  }

  const cached = cache.files[filePath];
  if (
    cached &&
    typeof cached.mtimeMs === 'number' &&
    typeof cached.size === 'number' &&
    Array.isArray(cached.buckets) &&
    cached.mtimeMs === st.mtimeMs &&
    cached.size === st.size
  ) {
    return { exists: true, dirty: false };
  }

  try {
    const buckets = parseTranscriptBuckets(filePath, pruneBucketMin);
    cache.files[filePath] = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      buckets,
    };
    return { exists: true, dirty: true };
  } catch {
    return { exists: false, dirty: false };
  }
}

function pruneUsageCache(cache, nowMs, minMtimeMs, pruneBucketMin) {
  let dirty = false;

  for (const [scanDir, scanTs] of Object.entries(cache.scans)) {
    if (
      typeof scanTs !== 'number' ||
      !Number.isFinite(scanTs) ||
      scanTs < nowMs - WINDOW_7D_MS ||
      scanTs > nowMs + MTIME_GRACE_MS
    ) {
      delete cache.scans[scanDir];
      dirty = true;
    }
  }

  for (const [fileKey, fileEntry] of Object.entries(cache.files)) {
    if (
      !isPlainObject(fileEntry) ||
      typeof fileEntry.mtimeMs !== 'number' ||
      !Number.isFinite(fileEntry.mtimeMs) ||
      fileEntry.mtimeMs < minMtimeMs ||
      !Array.isArray(fileEntry.buckets)
    ) {
      delete cache.files[fileKey];
      dirty = true;
      continue;
    }

    const kept = fileEntry.buckets.filter(
      (b) =>
        Array.isArray(b) &&
        b.length >= 4 &&
        typeof b[0] === 'number' &&
        Number.isFinite(b[0]) &&
        b[0] >= pruneBucketMin
    );
    if (kept.length !== fileEntry.buckets.length) {
      fileEntry.buckets = kept;
      dirty = true;
    }
  }

  return dirty;
}

/**
 * Aggregate 8-hour and 7-day rolling token usage across local Antigravity transcripts.
 * Fail-open: returns null if no transcript directory or active transcript is readable.
 */
export function collectTokenUsage(payload, options = {}) {
  const env = options.env ?? process.env;
  const nowMs = options.nowMs ?? Date.now();
  const homedir = options.homedir ?? os.homedir();
  const cachePath =
    options.cachePath ?? (env?.AGY_HUD_USAGE_CACHE_PATH || defaultUsageCachePath());
  const mode = parseUsageMode(options.mode ?? env?.AGY_HUD_USAGE_MODE);
  const scanTtlMs = parseScanTtlMs(
    options.scanTtlSec ?? env?.AGY_HUD_USAGE_SCAN_TTL,
    DEFAULT_SCAN_TTL_MS
  );

  const minMtimeMs = nowMs - WINDOW_7D_MS - MTIME_GRACE_MS;
  const cutoff7dMin = Math.floor((nowMs - WINDOW_7D_MS) / MINUTE_MS);
  const cutoff8hMin = Math.floor((nowMs - WINDOW_8H_MS) / MINUTE_MS);
  const maxAllowedMin = Math.floor((nowMs + MINUTE_MS) / MINUTE_MS);
  const pruneBucketMin = cutoff7dMin - 1;

  const dirs = resolveBrainDirs(payload, {
    env,
    homedir,
    brainDirs: options.brainDirs,
  });
  const hasExplicitDirs =
    Array.isArray(options.brainDirs) ||
    Boolean(typeof env?.AGY_HUD_BRAIN_DIR === 'string' && env.AGY_HUD_BRAIN_DIR.trim());

  const cache = readUsageCache(cachePath);
  const readableDirs = [];
  let dirty = false;

  for (const dir of dirs) {
    const lastScan = cache.scans[dir];
    const withinTtl =
      scanTtlMs > 0 &&
      typeof lastScan === 'number' &&
      Number.isFinite(lastScan) &&
      nowMs >= lastScan &&
      nowMs - lastScan < scanTtlMs;

    if (withinTtl) {
      try {
        fs.accessSync(dir, fs.constants.R_OK);
        readableDirs.push(dir);
        continue;
      } catch {
        continue;
      }
    }

    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }

    readableDirs.push(dir);
    cache.scans[dir] = nowMs;
    dirty = true;

    const seenFiles = new Set();
    for (const entryName of entries) {
      const tp = path.join(dir, entryName, '.system_generated', 'logs', 'transcript.jsonl');
      const res = refreshTranscriptFile(tp, cache, minMtimeMs, pruneBucketMin);
      if (res.exists) {
        seenFiles.add(tp);
      }
      if (res.dirty) {
        dirty = true;
      }
    }

    for (const cachedKey of Object.keys(cache.files)) {
      if (isInsideDir(cachedKey, dir) && !seenFiles.has(cachedKey)) {
        delete cache.files[cachedKey];
        dirty = true;
      }
    }
  }

  let activePath = null;
  if (typeof payload?.transcript_path === 'string' && payload.transcript_path.trim()) {
    const candidate = canonicalPath(payload.transcript_path.trim());
    const insideReadable = readableDirs.some((dir) => isInsideDir(candidate, dir));
    if (insideReadable || (!hasExplicitDirs && readableDirs.length === 0)) {
      const res = refreshTranscriptFile(candidate, cache, minMtimeMs, pruneBucketMin);
      if (res.exists) {
        activePath = candidate;
      }
      if (res.dirty) {
        dirty = true;
      }
    }
  }

  if (readableDirs.length === 0 && !activePath) {
    return null;
  }

  if (pruneUsageCache(cache, nowMs, minMtimeMs, pruneBucketMin)) {
    dirty = true;
  }

  if (dirty) {
    writeUsageCacheAtomic(cachePath, cache);
  }

  const w8h = { input: 0, cache_read: 0, output: 0 };
  const w7d = { input: 0, cache_read: 0, output: 0 };

  for (const [fileKey, fileEntry] of Object.entries(cache.files)) {
    const included =
      readableDirs.some((dir) => isInsideDir(fileKey, dir)) ||
      (activePath !== null && fileKey === activePath);
    if (!included || !Array.isArray(fileEntry?.buckets)) {
      continue;
    }

    for (const bucket of fileEntry.buckets) {
      if (!Array.isArray(bucket) || bucket.length < 4) {
        continue;
      }
      const [minEpoch, inp, cacheRead, out] = bucket;
      if (minEpoch > maxAllowedMin || minEpoch < cutoff7dMin) {
        continue;
      }
      w7d.input += inp || 0;
      w7d.cache_read += cacheRead || 0;
      w7d.output += out || 0;

      if (minEpoch >= cutoff8hMin) {
        w8h.input += inp || 0;
        w8h.cache_read += cacheRead || 0;
        w8h.output += out || 0;
      }
    }
  }

  const calcTotal = (w) =>
    mode === 'uncached' ? w.input + w.output : w.input + w.cache_read + w.output;

  return {
    mode,
    window_8h: {
      total: calcTotal(w8h),
      ...w8h,
    },
    window_7d: {
      total: calcTotal(w7d),
      ...w7d,
    },
  };
}

/**
 * Attach aggregated 8h/7d token usage to payload.token_usage when enabled.
 */
export function attachTokenUsage(payload, options = {}) {
  const env = options.env ?? process.env;
  const enabled =
    options.enabled !== undefined
      ? Boolean(options.enabled)
      : env?.AGY_HUD_SHOW_USAGE !== '0';

  if (
    !enabled ||
    !payload ||
    typeof payload !== 'object' ||
    Array.isArray(payload)
  ) {
    return payload;
  }

  if (payload.token_usage && typeof payload.token_usage === 'object') {
    return payload;
  }

  try {
    const tokenUsage = collectTokenUsage(payload, options);
    if (!tokenUsage) {
      return payload;
    }
    return {
      ...payload,
      token_usage: tokenUsage,
    };
  } catch {
    return payload;
  }
}

/**
 * Format large rolling token counts into compact integer/k/M/B units.
 */
export function formatUsageTokens(tokens) {
  const n =
    typeof tokens === 'number' && Number.isFinite(tokens)
      ? Math.max(0, Math.round(tokens))
      : 0;

  if (n >= 999_500_000) {
    return `${(n / 1_000_000_000)
      .toFixed(2)
      .replace(/\.00$/, '')
      .replace(/(\.\d)0$/, '$1')}B`;
  }
  if (n >= 99_950_000) {
    return `${Math.round(n / 1_000_000)}M`;
  }
  if (n >= 999_500) {
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (n >= 1_000) {
    return `${Math.round(n / 1_000)}k`;
  }
  return `${n}`;
}

/**
 * Extract 8h and 7d total token counts from payload.token_usage.
 */
export function parseTokenUsage(payload) {
  const raw = payload?.token_usage;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const tokens8h = nonNegFinite(raw.window_8h?.total ?? raw.tokens_8h);
  const tokens7d = nonNegFinite(raw.window_7d?.total ?? raw.tokens_7d);

  if (tokens8h === null && tokens7d === null) {
    return null;
  }

  return {
    tokens8h: tokens8h ?? 0,
    tokens7d: tokens7d ?? 0,
  };
}

/**
 * Render the rolling 8h / 7d token usage segment without background ANSI codes.
 */
export function renderTokenUsageSegment(
  payload,
  { noColor = false, compact = false } = {}
) {
  const parsed = parseTokenUsage(payload);
  if (!parsed) {
    return null;
  }

  const icon = style('Σ', fgRgb(115, 218, 202), noColor);
  const label8 = style('8h', fgRgb(137, 148, 179), noColor);
  const val8 = style(formatUsageTokens(parsed.tokens8h), fgRgb(220, 227, 245), noColor);
  const label7 = style('7d', fgRgb(137, 148, 179), noColor);
  const val7 = style(formatUsageTokens(parsed.tokens7d), fgRgb(220, 227, 245), noColor);
  const sep = style(compact ? '/' : ' · ', fgRgb(65, 72, 104), noColor);

  return `${icon} ${label8} ${val8}${sep}${label7} ${val7}`;
}
