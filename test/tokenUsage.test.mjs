import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripAnsi } from '../scripts/lib/ansi.mjs';
import {
  attachTokenUsage,
  collectTokenUsage,
  formatUsageTokens,
  inferBrainDirFromTranscript,
  parseTranscriptBuckets,
  renderTokenUsageSegment,
  resolveBrainDirs,
} from '../scripts/lib/tokenUsage.mjs';

function withTempRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-usage-'));
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function writeTranscript(brainDir, convId, lines, mtimeMs) {
  const logDir = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const filePath = path.join(logDir, 'transcript.jsonl');
  const content = lines
    .map((line) => (typeof line === 'string' ? line : JSON.stringify(line)))
    .join('\n');
  fs.writeFileSync(filePath, content ? `${content}\n` : '', 'utf8');
  if (typeof mtimeMs === 'number') {
    const t = new Date(mtimeMs);
    fs.utimesSync(filePath, t, t);
  }
  return filePath;
}

test('formatUsageTokens formats integer, k, M, and B boundaries cleanly', () => {
  assert.equal(formatUsageTokens(0), '0');
  assert.equal(formatUsageTokens(-50), '0');
  assert.equal(formatUsageTokens(NaN), '0');
  assert.equal(formatUsageTokens(850), '850');
  assert.equal(formatUsageTokens(1000), '1k');
  assert.equal(formatUsageTokens(12400), '12k');
  assert.equal(formatUsageTokens(999600), '1M');
  assert.equal(formatUsageTokens(8277811), '8.3M');
  assert.equal(formatUsageTokens(106566221), '107M');
  assert.equal(formatUsageTokens(999600000), '1B');
  assert.equal(formatUsageTokens(1400000000), '1.4B');
  assert.equal(formatUsageTokens(1442531556), '1.44B');
  assert.equal(formatUsageTokens(2000000000), '2B');
});

test('resolveBrainDirs merges CLI + Desktop dirs by default and honors AGY_HUD_BRAIN_DIR override', () => {
  withTempRoot((root) => {
    const cliBrain = path.join(root, '.gemini', 'antigravity-cli', 'brain');
    const desktopBrain = path.join(root, '.gemini', 'antigravity', 'brain');
    const customBrainA = path.join(root, 'custom-a', 'brain');
    const customBrainB = path.join(root, 'custom-b', 'brain');
    fs.mkdirSync(cliBrain, { recursive: true });
    fs.mkdirSync(desktopBrain, { recursive: true });
    fs.mkdirSync(customBrainA, { recursive: true });
    fs.mkdirSync(customBrainB, { recursive: true });

    const tpInCli = path.join(cliBrain, 'c1', '.system_generated', 'logs', 'transcript.jsonl');
    const tpInExtra = path.join(customBrainA, 'c2', '.system_generated', 'logs', 'transcript.jsonl');

    const defaultDirs = resolveBrainDirs(
      { transcript_path: tpInCli },
      { env: {}, homedir: root }
    );
    assert.deepEqual(defaultDirs, [
      fs.realpathSync(cliBrain),
      fs.realpathSync(desktopBrain),
    ]);

    const withExtraInferred = resolveBrainDirs(
      { transcript_path: tpInExtra },
      { env: {}, homedir: root }
    );
    assert.deepEqual(withExtraInferred, [
      fs.realpathSync(customBrainA),
      fs.realpathSync(cliBrain),
      fs.realpathSync(desktopBrain),
    ]);

    assert.equal(inferBrainDirFromTranscript('/tmp/other/file.jsonl'), null);

    const overridden = resolveBrainDirs(
      { transcript_path: tpInCli },
      {
        env: {
          AGY_HUD_BRAIN_DIR: `${customBrainA}${path.delimiter} ${customBrainB} ${path.delimiter}${customBrainA}`,
        },
        homedir: root,
      }
    );
    assert.deepEqual(overridden, [
      fs.realpathSync(customBrainA),
      fs.realpathSync(customBrainB),
    ]);
  });
});

test('collectTokenUsage parses PLANNER_RESPONSE/CHECKPOINT, ignores tool output text, and enforces 8h/7d windows', () => {
  withTempRoot((root) => {
    const cliBrain = path.join(root, '.gemini', 'antigravity-cli', 'brain');
    const desktopBrain = path.join(root, '.gemini', 'antigravity', 'brain');
    const cachePath = path.join(root, 'cache', 'usage.json');
    const nowMs = Date.parse('2026-12-11T12:00:00Z');

    const isoOffset = (msAgo) => new Date(nowMs - msAgo).toISOString();
    const min = 60 * 1000;
    const hour = 3600 * 1000;
    const day = 86400 * 1000;

    // CLI conversation with valid steps, tool output decoy, malformed JSON, and out-of-window step
    writeTranscript(
      cliBrain,
      'cli-conv-1',
      [
        {
          type: 'PLANNER_RESPONSE',
          created_at: isoOffset(7 * hour + 59 * min), // Inside 8h and 7d
          input_tokens: 1000,
          cache_read_tokens: 4000,
          output_tokens: 500,
        },
        {
          type: 'CHECKPOINT',
          created_at: isoOffset(2 * hour), // Inside 8h and 7d
          input_tokens: 200,
          cache_read_tokens: 800,
          output_tokens: 100,
        },
        {
          type: 'GENERIC',
          created_at: isoOffset(1 * hour),
          // Decoy string inside tool output must NOT be counted
          content: '{"input_tokens": 999999, "output_tokens": 999999}',
        },
        '{corrupted-json-line',
        {
          type: 'PLANNER_RESPONSE',
          // Missing created_at must be ignored
          input_tokens: 5000,
          output_tokens: 5000,
        },
        {
          type: 'PLANNER_RESPONSE',
          created_at: isoOffset(8 * hour + 2 * min), // Outside 8h, inside 7d
          input_tokens: 3000,
          cache_read_tokens: 7000,
          output_tokens: 1000,
        },
        {
          type: 'PLANNER_RESPONSE',
          created_at: isoOffset(7 * day + 2 * min), // Outside 7d
          input_tokens: 90000,
          cache_read_tokens: 90000,
          output_tokens: 90000,
        },
      ],
      nowMs
    );

    // Desktop/IDE conversation merged automatically without double-counting
    writeTranscript(
      desktopBrain,
      'ide-conv-1',
      [
        {
          type: 'PLANNER_RESPONSE',
          created_at: isoOffset(30 * min), // Inside 8h and 7d
          input_tokens: 500,
          cache_read_tokens: 1500,
          output_tokens: 250,
        },
        {
          type: 'PLANNER_RESPONSE',
          created_at: isoOffset(3 * day), // Outside 8h, inside 7d
          input_tokens: 2000,
          cache_read_tokens: 5000,
          output_tokens: 500,
        },
      ],
      nowMs
    );

    const allResult = collectTokenUsage(
      {},
      { nowMs, homedir: root, cachePath, env: {}, scanTtlSec: 0 }
    );
    assert.equal(allResult.mode, 'all');
    // 8h all: (1000+4000+500) + (200+800+100) + (500+1500+250) = 5500 + 1100 + 2250 = 8850
    assert.equal(allResult.window_8h.total, 8850);
    // 7d all: 8850 + (3000+7000+1000) + (2000+5000+500) = 8850 + 11000 + 7500 = 27350
    assert.equal(allResult.window_7d.total, 27350);

    const uncachedResult = collectTokenUsage(
      {},
      { nowMs, homedir: root, cachePath, env: {}, mode: 'uncached', scanTtlSec: 0 }
    );
    assert.equal(uncachedResult.mode, 'uncached');
    // 8h uncached: (1000+500) + (200+100) + (500+250) = 2550
    assert.equal(uncachedResult.window_8h.total, 2550);
    // 7d uncached: 2550 + (3000+1000) + (2000+500) = 9050
    assert.equal(uncachedResult.window_7d.total, 9050);

    // Direct parseTranscriptBuckets skips buckets older than minMinuteEpoch
    const tp = path.join(cliBrain, 'cli-conv-1', '.system_generated', 'logs', 'transcript.jsonl');
    const cutoffMin = Math.floor((nowMs - 7 * day) / min);
    const buckets = parseTranscriptBuckets(tp, cutoffMin);
    assert.equal(buckets.length, 3);
  });
});

test('collectTokenUsage caches scans within TTL while keeping active transcript_path real-time', () => {
  withTempRoot((root) => {
    const brainDir = path.join(root, '.gemini', 'antigravity-cli', 'brain');
    const cachePath = path.join(root, 'cache', 'usage.json');
    const t0 = Date.parse('2026-12-11T12:00:00Z');

    const activeTp = writeTranscript(
      brainDir,
      'active-conv',
      [
        {
          type: 'PLANNER_RESPONSE',
          created_at: new Date(t0 - 60_000).toISOString(),
          input_tokens: 1000,
          cache_read_tokens: 0,
          output_tokens: 200,
        },
      ],
      t0
    );

    const first = collectTokenUsage(
      { transcript_path: activeTp },
      { nowMs: t0, homedir: root, cachePath, env: {}, scanTtlSec: 60 }
    );
    assert.equal(first.window_8h.total, 1200);
    assert.ok(fs.existsSync(cachePath));

    // Within TTL (t0 + 2s):
    // 1) Another conversation appears -> NOT scanned yet while inside TTL
    const otherTp = writeTranscript(
      brainDir,
      'other-conv',
      [
        {
          type: 'PLANNER_RESPONSE',
          created_at: new Date(t0).toISOString(),
          input_tokens: 5000,
          cache_read_tokens: 0,
          output_tokens: 0,
        },
      ],
      t0 + 2000
    );
    // 2) Active transcript grows -> MUST be picked up immediately
    writeTranscript(
      brainDir,
      'active-conv',
      [
        {
          type: 'PLANNER_RESPONSE',
          created_at: new Date(t0 - 60_000).toISOString(),
          input_tokens: 1000,
          cache_read_tokens: 0,
          output_tokens: 200,
        },
        {
          type: 'PLANNER_RESPONSE',
          created_at: new Date(t0 + 1000).toISOString(),
          input_tokens: 800,
          cache_read_tokens: 0,
          output_tokens: 200,
        },
      ],
      t0 + 2000
    );

    const second = collectTokenUsage(
      { transcript_path: activeTp },
      { nowMs: t0 + 2000, homedir: root, cachePath, env: {}, scanTtlSec: 60 }
    );
    assert.equal(second.window_8h.total, 2200);

    // After TTL expires (t0 + 61s): other-conv IS discovered
    const third = collectTokenUsage(
      { transcript_path: activeTp },
      { nowMs: t0 + 61_000, homedir: root, cachePath, env: {}, scanTtlSec: 60 }
    );
    assert.equal(third.window_8h.total, 7200);

    // Deleting other-conv and re-scanning after TTL prunes deleted file cleanly
    fs.rmSync(path.dirname(path.dirname(path.dirname(otherTp))), {
      recursive: true,
      force: true,
    });
    const fourth = collectTokenUsage(
      { transcript_path: activeTp },
      { nowMs: t0 + 122_000, homedir: root, cachePath, env: {}, scanTtlSec: 60 }
    );
    assert.equal(fourth.window_8h.total, 2200);
  });
});

test('collectTokenUsage and attachTokenUsage fail open on corrupted/unwritable cache and missing dirs', () => {
  withTempRoot((root) => {
    const emptyHome = path.join(root, 'no-such-home');
    const cachePath = path.join(root, 'corrupt.json');
    fs.writeFileSync(cachePath, '{not-valid-json', 'utf8');

    // Missing brain dirs -> returns null without throwing
    assert.equal(
      collectTokenUsage({}, { homedir: emptyHome, cachePath, env: {} }),
      null
    );

    const brainDir = path.join(root, '.gemini', 'antigravity-cli', 'brain');
    writeTranscript(
      brainDir,
      'c1',
      [
        {
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-11T11:50:00Z',
          input_tokens: 3000,
          cache_read_tokens: 1000,
          output_tokens: 500,
        },
      ],
      Date.parse('2026-12-11T12:00:00Z')
    );

    // Corrupted cache recovers cleanly
    const recovered = collectTokenUsage(
      {},
      {
        nowMs: Date.parse('2026-12-11T12:00:00Z'),
        homedir: root,
        cachePath,
        env: {},
      }
    );
    assert.equal(recovered.window_8h.total, 4500);

    // Unwritable cache path (pointing to a file as parent dir) still returns totals
    const blockingFile = path.join(root, 'not-a-dir');
    fs.writeFileSync(blockingFile, 'x', 'utf8');
    const unwritable = collectTokenUsage(
      {},
      {
        nowMs: Date.parse('2026-12-11T12:00:00Z'),
        homedir: root,
        cachePath: path.join(blockingFile, 'usage.json'),
        env: {},
      }
    );
    assert.equal(unwritable.window_8h.total, 4500);

    // attachTokenUsage respects AGY_HUD_SHOW_USAGE=0 and preserves existing token_usage
    const disabled = attachTokenUsage(
      { model: 'Gemini' },
      { env: { AGY_HUD_SHOW_USAGE: '0' }, homedir: root, cachePath }
    );
    assert.equal(disabled.token_usage, undefined);

    const preset = { token_usage: { window_8h: { total: 10 }, window_7d: { total: 20 } } };
    assert.equal(attachTokenUsage(preset, { homedir: root, cachePath }), preset);
  });
});

test('renderTokenUsageSegment renders styled, compact, and NO_COLOR output without backgrounds', () => {
  assert.equal(renderTokenUsageSegment({}), null);

  const payload = {
    token_usage: {
      window_8h: { total: 106_566_221 },
      window_7d: { total: 1_442_531_556 },
    },
  };

  const styled = renderTokenUsageSegment(payload);
  assert.equal(stripAnsi(styled), 'Σ 8h 107M · 7d 1.44B');
  assert.ok(styled.includes('\x1b[38;2;'));
  assert.ok(!styled.includes('\x1b[48;'), 'usage segment must not set background color');

  const compact = renderTokenUsageSegment(payload, { compact: true, noColor: true });
  assert.equal(compact, 'Σ 8h 107M/7d 1.44B');
});
