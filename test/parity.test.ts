import { spawn } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classify } from '../packages/cli/src/classify.js';
import type { Matrix, PluginRunResult, RuleMessage } from '../packages/cli/src/matrix.js';
import {
  applySilentDrift,
  describeSilentDrift,
  detectSilentDrift,
  diffMessageLists,
  SILENT_DRIFT,
} from '../packages/cli/src/parity.js';
import { buildReport, renderReport, verdictFor } from '../packages/cli/src/report.js';
import { validateMatrix } from '../packages/runner/src/emit.js';
import { ESLINT_9, probeFixturePlugin, REPO_ROOT, SANDBOX } from './probe-sandbox.js';

const V = { v9: '9.39.5', v10: '10.10.0' };
const CASES = ['parity-silent-v9', 'parity-silent-v10', 'parity-cli'];
const CLI = join(REPO_ROOT, 'packages', 'cli', 'dist', 'index.js');

function msg(overrides: Partial<RuleMessage> = {}): RuleMessage {
  return {
    file: 'src/index.js',
    line: 1,
    column: 1,
    severity: 2,
    message: 'problem found',
    ...overrides,
  };
}

function runCliProcess(args: string[], cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, args, { cwd, shell: false, env: { ...process.env, NO_COLOR: '1' } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
  });
}

beforeAll(async () => {
  await mkdir(SANDBOX, { recursive: true });
});

afterAll(async () => {
  for (const dir of CASES) {
    await rm(join(SANDBOX, dir), { recursive: true, force: true });
  }
});

describe('differential rule-output parity oracle', () => {
  it('returns null when ESLint 9 and ESLint 10 rule outputs match exactly', () => {
    const outputs = {
      'rule-a': { count: 1, digest: 'hash-a', messages: [msg()] },
    };
    const onNine: PluginRunResult = { status: 'clean', crashingRules: [], totalRules: 2, ruleOutputs: outputs };
    const onTen: PluginRunResult = { status: 'clean', crashingRules: [], totalRules: 2, ruleOutputs: outputs };
    expect(detectSilentDrift(onNine, onTen, { baselineVersion: V.v9, targetVersion: V.v10 })).toBeNull();
  });

  it('flags SILENT_DRIFT when a rule stops reporting without throwing', () => {
    const dropped = msg({ file: 'src/App.jsx', line: 4, message: 'jsx component audited' });
    const onNine: PluginRunResult = {
      status: 'clean',
      crashingRules: [],
      totalRules: 1,
      ruleOutputs: { 'require-jsx-check': { count: 1, digest: 'hash-9', messages: [dropped] } },
    };
    const onTen: PluginRunResult = { status: 'clean', crashingRules: [], totalRules: 1, ruleOutputs: {} };

    const updated = applySilentDrift(onNine, onTen, { baselineVersion: V.v9, targetVersion: V.v10 });
    expect(updated.status).toBe('silent-drift');
    expect(updated.silentDrift?.code).toBe(SILENT_DRIFT);
    expect(updated.silentDrift?.driftedRules).toHaveLength(1);
    expect(updated.silentDrift?.driftedRules[0]).toMatchObject({
      rule: 'require-jsx-check',
      baselineCount: 1,
      targetCount: 0,
      missing: [dropped],
      unexpected: [],
    });
    expect(describeSilentDrift(updated.silentDrift!)).toContain('SILENT_DRIFT on 10.10.0');
  });

  it('preserves duplicate counts in multiset message diffing', () => {
    const a = msg({ line: 2, message: 'dup' });
    const diff = diffMessageLists([a, a], [a]);
    expect(diff.missing).toEqual([a]);
    expect(diff.unexpected).toEqual([]);
  });

  it('excludes crashing and config-invalid rules so only silent divergences are flagged', () => {
    const onNine: PluginRunResult = {
      status: 'clean',
      crashingRules: [],
      totalRules: 2,
      ruleOutputs: {
        'loud-crash': { count: 1, digest: 'h1', messages: [msg()] },
        'stable-rule': { count: 1, digest: 'h2', messages: [msg()] },
      },
    };
    const onTen: PluginRunResult = {
      status: 'rule-crash',
      crashingRules: [{ rule: 'loud-crash', message: 'boom' }],
      totalRules: 2,
      ruleOutputs: {
        'stable-rule': { count: 1, digest: 'h2', messages: [msg()] },
      },
    };
    expect(detectSilentDrift(onNine, onTen, { baselineVersion: V.v9, targetVersion: V.v10 })).toBeNull();
  });

  it('catches digest divergence even when message counts match', () => {
    const m9 = msg({ message: 'old wording' });
    const m10 = msg({ message: 'new wording' });
    const onNine: PluginRunResult = {
      status: 'clean',
      crashingRules: [],
      totalRules: 1,
      ruleOutputs: { r: { count: 1, digest: 'digest-9', messages: [m9] } },
    };
    const onTen: PluginRunResult = {
      status: 'clean',
      crashingRules: [],
      totalRules: 1,
      ruleOutputs: { r: { count: 1, digest: 'digest-10', messages: [m10] } },
    };
    const drift = detectSilentDrift(onNine, onTen, { baselineVersion: V.v9, targetVersion: V.v10 });
    expect(drift?.code).toBe(SILENT_DRIFT);
    expect(drift?.driftedRules[0]!.missing).toEqual([m9]);
    expect(drift?.driftedRules[0]!.unexpected).toEqual([m10]);
  });

  it('detects SILENT_DRIFT end-to-end against real ESLint 9 and ESLint 10 and blocks --ci', { timeout: 60_000 }, async () => {
    const v9Probe = await probeFixturePlugin('parity-silent-v9', 'silent-drift-plugin.mjs', 'drift', {
      eslintDir: ESLINT_9,
      recordRuleOutputs: true,
    });
    const v10Probe = await probeFixturePlugin('parity-silent-v10', 'silent-drift-plugin.mjs', 'drift', {
      recordRuleOutputs: true,
    });

    const onNine = classify(v9Probe.probe, v9Probe.stderr);
    const onTenRaw = classify(v10Probe.probe, v10Probe.stderr);
    // Neither version threw, so without the parity oracle ESLint 10 looks superficially clean.
    expect(onNine.status).toBe('clean');
    expect(onTenRaw.status).toBe('clean');
    expect(onNine.ruleOutputs!['require-jsx-check']!.count).toBeGreaterThan(0);
    expect(onTenRaw.ruleOutputs!['require-jsx-check']).toBeUndefined();

    const onTen = applySilentDrift(onNine, onTenRaw, { baselineVersion: V.v9, targetVersion: V.v10 });
    expect(onTen.status).toBe('silent-drift');
    expect(onTen.silentDrift?.code).toBe(SILENT_DRIFT);

    const matrix: Matrix = {
      schemaVersion: 1,
      generatedAt: '2026-12-20T00:00:00.000Z',
      eslintVersions: V,
      plugins: [
        {
          name: 'eslint-plugin-fixture-silent-drift',
          version: '1.0.0',
          declaredPeerRange: '^9 || ^10',
          weeklyDownloads: 1,
          results: { [V.v9]: onNine, [V.v10]: onTen },
        },
      ],
    };
    expect(validateMatrix(matrix)).toEqual([]);
    expect(verdictFor(matrix.plugins[0]!, V).verdict).toBe('silent-drift');

    const report = buildReport(matrix, {
      plugins: ['eslint-plugin-fixture-silent-drift'],
      unknown: [],
      projectDir: '.',
      configPath: 'eslint.config.js',
    });
    expect(report.silentDrift).toHaveLength(1);
    expect(report.clean).toHaveLength(0);
    const human = renderReport(report, { color: false });
    expect(human).toContain('SILENT_DRIFT (1)');
    expect(human).toContain('require-jsx-check');
    expect(human).not.toContain('\u2014');

    const dir = join(SANDBOX, 'parity-cli');
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const matrixPath = join(dir, 'matrix.json');
    await writeFile(matrixPath, JSON.stringify(matrix));

    const jsonRun = await runCliProcess(
      [CLI, 'check', dir, '--plugins', 'eslint-plugin-fixture-silent-drift', '--matrix', matrixPath, '--json', '--no-cache'],
      dir
    );
    expect(jsonRun.code).toBe(0);
    const parsed = JSON.parse(jsonRun.stdout) as { ready: boolean; counts: Record<string, number> };
    expect(parsed.ready).toBe(false);
    expect(parsed.counts.silentDrift).toBe(1);

    const ciRun = await runCliProcess(
      [CLI, 'check', dir, '--plugins', 'eslint-plugin-fixture-silent-drift', '--matrix', matrixPath, '--ci', '--no-cache'],
      dir
    );
    expect(ciRun.code).toBe(1);
  });
});
