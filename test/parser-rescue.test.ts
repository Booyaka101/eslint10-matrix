import { spawnSync } from 'node:child_process';
import { cp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classify } from '../packages/cli/src/classify.js';
import type { Matrix, ParserScanResult, PluginRunResult } from '../packages/cli/src/matrix.js';
import { applySilentDrift, SILENT_DRIFT } from '../packages/cli/src/parity.js';
import { envKey } from '../packages/cli/src/probe-run.js';
import { buildReport, describeParserVerdict, parserVerdictFor, renderReport } from '../packages/cli/src/report.js';
import {
  buildParserShimCandidate,
  extractRemovedApiTargets,
  isAddGlobalsFailure,
  rescueEligibility,
  verifyRescueCandidate,
  type RescueCandidate,
} from '../packages/cli/src/rescue.js';
import { resolveConfig } from '../packages/cli/src/resolve-config.js';
import { importBinding, parserRescueSnippet } from '../packages/cli/src/snippet.js';
import { TESTED_ESLINT } from '../packages/cli/src/versions.js';
import { runCli, tempDir, writeFiles } from './fake-repo.js';
import { ESLINT_9, PARSERS, probeFixturePlugin, REPO_ROOT, SANDBOX } from './probe-sandbox.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const NEXT_FIXTURE = join(HERE, 'fixtures', 'next-app');
const ESLINT_10 = join(REPO_ROOT, 'node_modules', 'eslint');
const V = { v9: '9.39.5', v10: '10.10.0' };

const SANDBOX_CASES = [
  'parser-v9-9',
  'parser-v9-10',
  'parser-v9-wrapped',
  'parser-v9-badshim',
  'parser-frozen-9',
  'parser-frozen-10',
  'parser-frozen-wrapped',
  'parser-v10-9',
  'parser-v10-10',
  'parser-nosm-9',
  'parser-nosm-10',
  'parser-syntax-9',
  'parser-syntax-10',
  'parser-drift-9',
  'parser-drift-10',
];

async function versionOf(pkgDir: string): Promise<string> {
  return (JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8')) as { version: string }).version;
}

/** Pre-seeds an offline XDG cache with junctions to workspace eslint 9 and 10 so scan() runs offline. */
async function seedOfflineEslintCache(v9: string, v10: string): Promise<string> {
  const cacheHome = await tempDir('e10m-xdg-');
  const envsRoot = join(cacheHome, 'eslint10-matrix', 'envs');
  const v9Keys = [...new Set([v9, TESTED_ESLINT.v9])];
  const entries: Array<readonly [string, string]> = [
    ...v9Keys.map((ver) => [ver, ESLINT_9] as const),
    [v10, ESLINT_10] as const,
  ];
  for (const [ver, srcDir] of entries) {
    const envDir = join(envsRoot, envKey([`eslint@${ver}`]));
    await mkdir(join(envDir, 'node_modules'), { recursive: true });
    await writeFile(
      join(envDir, 'package.json'),
      JSON.stringify({ name: 'offline-probe-env', version: '0.0.0', private: true, type: 'module' })
    );
    await symlink(srcDir, join(envDir, 'node_modules', 'eslint'), 'junction');
    // Expose workspace espree & eslint-scope so fixture parsers resolve cleanly inside the cached env.
    for (const dep of ['espree', 'eslint-scope']) {
      await symlink(join(REPO_ROOT, 'node_modules', dep), join(envDir, 'node_modules', dep), 'junction');
    }
  }
  return cacheHome;
}

beforeAll(async () => {
  await mkdir(SANDBOX, { recursive: true });
});

afterAll(async () => {
  for (const dir of SANDBOX_CASES) {
    await rm(join(SANDBOX, dir), { recursive: true, force: true });
  }
});

describe('parser target resolution (resolveConfig)', () => {
  it('resolves direct custom parsers, shared-config parsers, and excludes espree', async () => {
    const dir = await realpath(await tempDir('e10m-parser-res-'));
    await writeFiles(dir, {
      'package.json': JSON.stringify({
        name: 'parser-res-app',
        private: true,
        type: 'module',
        devDependencies: {
          '@babel/eslint-parser': '7.27.0',
          'vue-eslint-parser': '9.4.3',
          espree: '10.0.0',
        },
      }),
      'node_modules/@babel/eslint-parser/package.json': JSON.stringify({
        name: '@babel/eslint-parser',
        version: '7.27.0',
        main: 'index.js',
      }),
      'node_modules/@babel/eslint-parser/index.js':
        "module.exports = { meta: { name: '@babel/eslint-parser' }, parseForESLint() { return { ast: {} }; } };\n",
      'node_modules/vue-eslint-parser/package.json': JSON.stringify({
        name: 'vue-eslint-parser',
        version: '9.4.3',
        main: 'index.js',
      }),
      'node_modules/vue-eslint-parser/index.js':
        'module.exports = { parseForESLint() { return { ast: {} }; } };\n',
      'node_modules/espree/package.json': JSON.stringify({
        name: 'espree',
        version: '10.0.0',
        main: 'index.js',
      }),
      'node_modules/espree/index.js':
        "module.exports = { meta: { name: 'espree' }, parse() { return {}; } };\n",
      'eslint.config.js': [
        "import babelParser from '@babel/eslint-parser';",
        "import vueParser from 'vue-eslint-parser';",
        "import espree from 'espree';",
        'export default [',
        "  { files: ['**/*.js'], languageOptions: { parser: babelParser } },",
        "  { files: ['**/*.jsx'], languageOptions: { parser: babelParser } },",
        "  { files: ['**/*.vue'], languageOptions: { parser: vueParser } },",
        "  { files: ['**/*.mjs'], languageOptions: { parser: espree } },",
        '];',
        '',
      ].join('\n'),
    });

    const resolved = await resolveConfig(dir);
    expect(resolved.parserTargets).toEqual([
      {
        name: '@babel/eslint-parser',
        specifier: '@babel/eslint-parser',
        files: ['**/*.js', '**/*.jsx'],
        resolveFromDir: dir,
      },
      {
        name: 'vue-eslint-parser',
        specifier: 'vue-eslint-parser',
        files: ['**/*.vue'],
        resolveFromDir: dir,
      },
    ]);
  });

  it('resolves bundled shared-config parsers like eslint-config-next/parser while preserving parsers[]', async () => {
    const resolved = await resolveConfig(NEXT_FIXTURE);
    expect(resolved.parsers).toEqual(['eslint-config-next/parser']);
    const nextParser = resolved.parserTargets.find((p) => p.name === 'eslint-config-next/parser');
    expect(nextParser).toBeDefined();
    expect(nextParser!.specifier).toBe('eslint-config-next/parser');
    expect(nextParser!.files).toEqual(['**/*.{js,jsx,mjs,ts,tsx,mts,cts}']);
    expect(nextParser!.via).toMatchObject({ config: 'eslint-config-next', configVersion: '16.3.6' });
  });

  it('strips non-serializable parserOptions (sub-parser objects, regexes, function array items) cleanly', async () => {
    const dir = await realpath(await tempDir('e10m-parser-opts-'));
    await writeFiles(dir, {
      'package.json': JSON.stringify({
        name: 'opts-app',
        private: true,
        type: 'module',
        devDependencies: { 'vue-eslint-parser': '9.4.3' },
      }),
      'node_modules/vue-eslint-parser/package.json': JSON.stringify({
        name: 'vue-eslint-parser',
        version: '9.4.3',
        main: 'index.js',
      }),
      'node_modules/vue-eslint-parser/index.js':
        "module.exports = { meta: { name: 'vue-eslint-parser' }, parseForESLint() { return { ast: {} }; } };\n",
      'eslint.config.js': [
        "import vueParser from 'vue-eslint-parser';",
        'const subParser = { meta: { name: "sub" }, parseForESLint() { return { ast: {} }; } };',
        'export default [{',
        "  files: ['**/*.vue'],",
        '  languageOptions: {',
        '    parser: vueParser,',
        '    parserOptions: {',
        '      requireConfigFile: false,',
        '      parser: { ts: subParser },',
        '      babelOptions: { plugins: ["ok", () => {}], ignore: [/foo/] },',
        '    },',
        '  },',
        '}];',
        '',
      ].join('\n'),
    });
    const resolved = await resolveConfig(dir);
    expect(resolved.parserTargets).toHaveLength(1);
    expect(resolved.parserTargets[0]!.parserOptions).toEqual({
      requireConfigFile: false,
      babelOptions: { plugins: ['ok'], ignore: [] },
    });
  });

  it('produces valid JS identifiers and syntax-valid shared-config in-place snippets', async () => {
    expect(importBinding('./v9-parser.mjs')).toBe('v9Parser');
    expect(importBinding('pkg/parser.js')).toBe('pkgParser');
    expect(importBinding('eslint-config-next/parser')).toBe('eslintConfigNextParser');

    const candidate = buildParserShimCandidate('eslint-config-next/parser', [
      { rule: 'addGlobals', api: 'scopeManager.addGlobals', method: 'addGlobals', scope: 'scopeManager' },
    ])!;
    const snippet = parserRescueSnippet(
      {
        name: 'eslint-config-next/parser',
        specifier: 'eslint-config-next/parser',
        files: ['**/*.{js,jsx,mjs,ts,tsx,mts,cts}'],
        via: { config: 'eslint-config-next' },
      },
      {
        kind: 'shim',
        filename: candidate.filename,
        content: candidate.content,
        apis: candidate.apis,
        targetFiles: [],
        verified: true,
        baselineEslintVersion: V.v9,
        parityChecked: true,
      }
    );
    expect(snippet).toContain('eslintConfigNext.map((block) =>');
    expect(snippet).toContain('wrapParserForESLint10(block.languageOptions.parser)');
    const dir = await tempDir('e10m-snip-check-');
    const file = join(dir, 'check.mjs');
    await writeFile(file, snippet, 'utf8');
    expect(spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' }).stderr).toBe('');
  });
});

describe('ScopeManager#addGlobals eligibility, shim synthesis, and edge cases', () => {
  it('narrows NOT_RESCUABLE so scopeManager.addGlobals failures are eligible while real parser load errors stay skipped', () => {
    expect(isAddGlobalsFailure('scopeManager.addGlobals is not a function')).toBe(true);
    expect(isAddGlobalsFailure('Parsing error: scopeManager.addGlobals is not a function')).toBe(true);
    expect(isAddGlobalsFailure('Parsing error: Unexpected token ;')).toBe(false);

    const onNine: PluginRunResult = { status: 'clean', crashingRules: [], totalRules: 1 };
    const addGlobalsCrash: PluginRunResult = {
      status: 'rule-crash',
      crashingRules: [{ rule: 'parser', message: 'Parsing error: scopeManager.addGlobals is not a function' }],
      totalRules: 1,
    };
    expect(rescueEligibility(onNine, addGlobalsCrash).kind).toBe('attempt');

    const loadFail: PluginRunResult = {
      status: 'load-fail',
      crashingRules: [],
      totalRules: 0,
      detail: 'Error while loading parser broken-parser',
    };
    expect(rescueEligibility(onNine, loadFail)).toEqual({ kind: 'skip', reason: 'parser failure' });
  });

  it('captures addGlobals call site, synthesizes wrapParserForESLint10, and verifies closed-loop parity vs ESLint 9', { timeout: 60_000 }, async () => {
    const fixtureDir = await tempDir('e10m-parser-files-');
    await writeFiles(fixtureDir, {
      'app.js': 'console.log(window.location, process.env.NODE_ENV, undeclaredAlpha);\n',
      'util.js': 'export function greet() { return console.info(missingBeta); }\n',
    });
    const files = ['app.js', 'util.js'];

    const v9 = await probeFixturePlugin('parser-v9-9', 'v9-scope-parser.mjs', 'parser', {
      mode: 'parser',
      eslintDir: ESLINT_9,
      cwd: fixtureDir,
      files,
      recordFiles: true,
      recordRuleOutputs: true,
    });
    const onNine = classify(v9.probe, v9.stderr);
    expect(onNine.status).toBe('clean');
    expect(onNine.ruleOutputs?.['no-undef']?.count).toBe(2);
    expect(onNine.ruleOutputs?.['no-undef']?.messages.map((m) => m.message)).toEqual([
      "'undeclaredAlpha' is not defined.",
      "'missingBeta' is not defined.",
    ]);
    expect(onNine.fileDigests?.['app.js']).toMatch(/^[a-f0-9]{64}$/);
    expect(onNine.fileDigests?.['util.js']).toMatch(/^[a-f0-9]{64}$/);

    const v10 = await probeFixturePlugin('parser-v9-10', 'v9-scope-parser.mjs', 'parser', {
      mode: 'parser',
      cwd: fixtureDir,
      files,
      recordFiles: true,
      recordRuleOutputs: true,
    });
    const onTen = classify(v10.probe, v10.stderr);
    expect(onTen.status).toBe('rule-crash');
    expect(onTen.crashingRules[0]!.message).toContain('scopeManager.addGlobals is not a function');
    expect(onTen.crashingRules[0]!.callSite?.removedApi).toBe('scopeManager.addGlobals');

    const targets = extractRemovedApiTargets(onTen.crashingRules);
    expect(targets.map((t) => t.method)).toEqual(['addGlobals']);

    const candidate = buildParserShimCandidate('fixture-v9-scope-parser', targets);
    expect(candidate).not.toBeNull();
    expect(candidate!.verified).toBe(false);
    expect(candidate!.content).toContain('export function wrapParserForESLint10(parser)');

    // Generated ESM shim must parse cleanly with `node --check`.
    const checkFile = join(fixtureDir, candidate!.filename);
    await writeFile(checkFile, candidate!.content, 'utf8');
    expect(spawnSync(process.execPath, ['--check', checkFile], { encoding: 'utf8' }).stderr).toBe('');

    // Closed-loop verification against real ESLint 10 and ESLint 9 baseline parity.
    const outcome = await verifyRescueCandidate(
      candidate!,
      { baseline: onNine, baselineVersion: V.v9, targetVersion: V.v10 },
      async (cand) => {
        const verified = await probeFixturePlugin('parser-v9-wrapped', 'v9-scope-parser.mjs', 'parser', {
          mode: 'parser',
          cwd: fixtureDir,
          files,
          shimSource: cand.content,
          recordFiles: true,
          recordRuleOutputs: true,
        });
        return classify(verified.probe, verified.stderr);
      }
    );

    expect(outcome.accepted).toBe(true);
    if (outcome.accepted) {
      expect(outcome.artifact.verified).toBe(true);
      expect(outcome.artifact.parityChecked).toBe(true);
      expect(outcome.run.status).toBe('clean');
      expect(outcome.run.ruleOutputs).toEqual(onNine.ruleOutputs);
      expect(outcome.run.fileDigests).toEqual(onNine.fileDigests);

      const snippet = parserRescueSnippet(
        { name: 'fixture-v9-scope-parser', specifier: 'fixture-v9-scope-parser', files: ['**/*.js'] },
        outcome.artifact
      );
      const snippetFile = join(fixtureDir, 'snippet-check.mjs');
      await writeFile(snippetFile, snippet, 'utf8');
      expect(spawnSync(process.execPath, ['--check', snippetFile], { encoding: 'utf8' }).stderr).toBe('');
      expect(snippet).toContain('wrapParserForESLint10');
    }

    // A buggy parser shim that drops `through` resolution must be rejected with SILENT_DRIFT.
    const badCandidate: RescueCandidate = {
      kind: 'shim',
      filename: 'eslint10-parser-shim-bad.mjs',
      apis: ['scopeManager.addGlobals'],
      targetFiles: [],
      verified: false,
      content: [
        'export function wrapParserForESLint10(parser) {',
        '  return {',
        '    ...parser,',
        '    parseForESLint(code, options) {',
        '      const res = parser.parseForESLint(code, options);',
        '      if (res?.scopeManager) {',
        '        res.scopeManager.addGlobals = (names) => {',
        '          const gs = res.scopeManager.scopes[0];',
        '          for (const n of names) {',
        '            if (!gs.set.has(n)) { const v = { name: n, identifiers: [], references: [], defs: [] }; gs.set.set(n, v); gs.variables.push(v); }',
        '          }',
        '        };',
        '      }',
        '      return res;',
        '    },',
        '  };',
        '}',
      ].join('\n'),
    };
    const rejected = await verifyRescueCandidate(
      badCandidate,
      { baseline: onNine, baselineVersion: V.v9, targetVersion: V.v10 },
      async (cand) => {
        const res = await probeFixturePlugin('parser-v9-badshim', 'v9-scope-parser.mjs', 'parser', {
          mode: 'parser',
          cwd: fixtureDir,
          files,
          shimSource: cand.content,
          recordRuleOutputs: true,
        });
        return classify(res.probe, res.stderr);
      }
    );
    expect(rejected.accepted).toBe(false);
    if (!rejected.accepted) {
      expect(rejected.silentDrift?.code).toBe(SILENT_DRIFT);
      expect('artifact' in rejected).toBe(false);
    }
  });

  it('rescues a frozen ScopeManager via the Proxy fallback with zero SILENT_DRIFT', { timeout: 60_000 }, async () => {
    const fixtureDir = await tempDir('e10m-parser-frozen-');
    await writeFiles(fixtureDir, {
      'index.js': 'console.log(window.document, unknownFrozenRef);\n',
    });

    const v9 = await probeFixturePlugin('parser-frozen-9', 'frozen-v9-scope-parser.mjs', 'parser', {
      mode: 'parser',
      eslintDir: ESLINT_9,
      cwd: fixtureDir,
      files: ['index.js'],
      recordRuleOutputs: true,
    });
    const onNine = classify(v9.probe, v9.stderr);
    expect(onNine.status).toBe('clean');
    expect(onNine.ruleOutputs?.['no-undef']?.count).toBe(1);

    const v10 = await probeFixturePlugin('parser-frozen-10', 'frozen-v9-scope-parser.mjs', 'parser', {
      mode: 'parser',
      cwd: fixtureDir,
      files: ['index.js'],
      recordRuleOutputs: true,
    });
    const onTen = classify(v10.probe, v10.stderr);
    expect(onTen.status).toBe('rule-crash');
    expect(onTen.crashingRules[0]!.message).toContain('scopeManager.addGlobals is not a function');

    const candidate = buildParserShimCandidate('fixture-frozen', extractRemovedApiTargets(onTen.crashingRules));
    expect(candidate).not.toBeNull();

    const outcome = await verifyRescueCandidate(
      candidate!,
      { baseline: onNine, baselineVersion: V.v9, targetVersion: V.v10 },
      async (cand) => {
        const res = await probeFixturePlugin('parser-frozen-wrapped', 'frozen-v9-scope-parser.mjs', 'parser', {
          mode: 'parser',
          cwd: fixtureDir,
          files: ['index.js'],
          shimSource: cand.content,
          recordRuleOutputs: true,
        });
        return classify(res.probe, res.stderr);
      }
    );
    expect(outcome.accepted).toBe(true);
    if (outcome.accepted) {
      expect(outcome.run.status).toBe('clean');
      expect(outcome.run.ruleOutputs).toEqual(onNine.ruleOutputs);
    }
  });

  it('handles clean parsers ({ ast } without scopeManager, native addGlobals) and syntax errors without misclassification', { timeout: 60_000 }, async () => {
    const fixtureDir = await tempDir('e10m-parser-edge-');
    await writeFiles(fixtureDir, {
      'valid.js': 'console.log(process.version, unknownSym);\n',
      'broken-syntax.js': 'const oops = ;\n',
    });

    // 1. Parser returning { ast } without scopeManager -> clean on both 9 and 10.
    const noSm9 = await probeFixturePlugin('parser-nosm-9', 'no-scope-parser.mjs', 'parser', {
      mode: 'parser',
      eslintDir: ESLINT_9,
      cwd: fixtureDir,
      files: ['valid.js'],
      recordRuleOutputs: true,
    });
    const noSm10 = await probeFixturePlugin('parser-nosm-10', 'no-scope-parser.mjs', 'parser', {
      mode: 'parser',
      cwd: fixtureDir,
      files: ['valid.js'],
      recordRuleOutputs: true,
    });
    const noSmOnNine = classify(noSm9.probe, noSm9.stderr);
    const noSmOnTen = applySilentDrift(noSmOnNine, classify(noSm10.probe, noSm10.stderr), {
      baselineVersion: V.v9,
      targetVersion: V.v10,
    });
    expect(noSmOnNine.status).toBe('clean');
    expect(noSmOnTen.status).toBe('clean');
    expect(parserVerdictFor(noSmOnNine, noSmOnTen, undefined, V)).toBe('clean');

    // 2. Parser already implementing addGlobals -> clean on both 9 and 10.
    const v10Nine = await probeFixturePlugin('parser-v10-9', 'v10-scope-parser.mjs', 'parser', {
      mode: 'parser',
      eslintDir: ESLINT_9,
      cwd: fixtureDir,
      files: ['valid.js'],
      recordRuleOutputs: true,
    });
    const v10Ten = await probeFixturePlugin('parser-v10-10', 'v10-scope-parser.mjs', 'parser', {
      mode: 'parser',
      cwd: fixtureDir,
      files: ['valid.js'],
      recordRuleOutputs: true,
    });
    const nativeNine = classify(v10Nine.probe, v10Nine.stderr);
    const nativeTen = applySilentDrift(nativeNine, classify(v10Ten.probe, v10Ten.stderr), {
      baselineVersion: V.v9,
      targetVersion: V.v10,
    });
    expect(nativeNine.status).toBe('clean');
    expect(nativeTen.status).toBe('clean');
    expect(parserVerdictFor(nativeNine, nativeTen, undefined, V)).toBe('clean');

    // 3. Syntax error on invalid code -> counted in parseErrors, NOT misclassified as addGlobals crash.
    const syn9 = await probeFixturePlugin('parser-syntax-9', 'v9-scope-parser.mjs', 'parser', {
      mode: 'parser',
      eslintDir: ESLINT_9,
      cwd: fixtureDir,
      files: ['broken-syntax.js'],
      recordRuleOutputs: true,
    });
    const syn10 = await probeFixturePlugin('parser-syntax-10', 'v9-scope-parser.mjs', 'parser', {
      mode: 'parser',
      cwd: fixtureDir,
      files: ['broken-syntax.js'],
      recordRuleOutputs: true,
    });
    const synOnNine = classify(syn9.probe, syn9.stderr);
    const synOnTen = classify(syn10.probe, syn10.stderr);
    expect(synOnNine.status).toBe('clean');
    expect(synOnNine.parseErrors).toBe(1);
    expect(synOnTen.status).toBe('clean');
    expect(synOnTen.parseErrors).toBe(1);
    expect(synOnTen.crashingRules).toEqual([]);
  });

  it('classifies silent no-undef divergence on ESLint 10 as SILENT-DRIFT', { timeout: 60_000 }, async () => {
    const fixtureDir = await tempDir('e10m-parser-drift-');
    await writeFiles(fixtureDir, {
      'app.js': 'console.log(window.name, process.pid);\n',
    });

    const d9 = await probeFixturePlugin('parser-drift-9', 'drift-parser.mjs', 'parser', {
      mode: 'parser',
      eslintDir: ESLINT_9,
      cwd: fixtureDir,
      files: ['app.js'],
      recordRuleOutputs: true,
    });
    const d10 = await probeFixturePlugin('parser-drift-10', 'drift-parser.mjs', 'parser', {
      mode: 'parser',
      cwd: fixtureDir,
      files: ['app.js'],
      recordRuleOutputs: true,
    });

    const onNine = classify(d9.probe, d9.stderr);
    const onTenRaw = classify(d10.probe, d10.stderr);
    expect(onNine.status).toBe('clean');
    expect(onTenRaw.status).toBe('clean');
    expect(onNine.ruleOutputs?.['no-undef']).toBeUndefined();
    expect(onTenRaw.ruleOutputs?.['no-undef']?.count).toBe(3);

    const onTen = applySilentDrift(onNine, onTenRaw, { baselineVersion: V.v9, targetVersion: V.v10 });
    expect(onTen.status).toBe('silent-drift');
    expect(parserVerdictFor(onNine, onTen, undefined, V)).toBe('silent-drift');
    expect(describeParserVerdict('silent-drift', onTen, undefined, V)).toContain('SILENT_DRIFT');
  });
});

describe('PARSERS report rendering and end-to-end scan CLI (--json and --ci)', () => {
  it('renders PARSERS section for CLEAN, RESCUABLE, SILENT-DRIFT, and BLOCKED verdicts', () => {
    const emptyMatrix: Matrix = {
      schemaVersion: 1,
      generatedAt: '2026-12-25T00:00:00.000Z',
      eslintVersions: V,
      plugins: [],
    };
    const cleanRun: PluginRunResult = { status: 'clean', crashingRules: [], totalRules: 1 };
    const parserResults: ParserScanResult[] = [
      {
        name: '@typescript-eslint/parser',
        specifier: '@typescript-eslint/parser',
        version: '8.70.1',
        files: ['**/*.ts'],
        lintedFiles: 3,
        verdict: 'clean',
        reason: 'verified clean on 10.10.0',
        results: { [V.v9]: cleanRun, [V.v10]: cleanRun },
      },
      {
        name: 'eslint-config-next/parser',
        specifier: 'eslint-config-next/parser',
        version: '16.3.6',
        files: ['**/*.js'],
        lintedFiles: 2,
        via: { config: 'eslint-config-next', configVersion: '16.3.6' },
        verdict: 'rescuable',
        reason: 'scopeManager.addGlobals is not a function; verified clean via wrapParserForESLint10() (parity checked vs 9.39.5)',
        results: {
          [V.v9]: cleanRun,
          [V.v10]: {
            status: 'rule-crash',
            crashingRules: [{ rule: 'parser', message: 'scopeManager.addGlobals is not a function', file: 'next.config.mjs' }],
            totalRules: 1,
          },
        },
        snippet: "import eslintConfigNextParser from 'eslint-config-next/parser';\n// wrapParserForESLint10(eslintConfigNextParser)\n",
      },
      {
        name: 'custom-drift-parser',
        specifier: 'custom-drift-parser',
        version: '1.0.0',
        files: ['**/*.js'],
        lintedFiles: 1,
        verdict: 'silent-drift',
        reason: 'SILENT_DRIFT on 10.10.0: 1 rule changed output vs 9.39.5: no-undef (0 -> 2)',
        results: { [V.v9]: cleanRun, [V.v10]: { ...cleanRun, status: 'silent-drift' } },
      },
      {
        name: 'broken-parser',
        specifier: 'broken-parser',
        version: '0.1.0',
        files: ['**/*.js'],
        lintedFiles: 1,
        verdict: 'blocked',
        reason: 'fails to load on 10.10.0: boom',
        results: { [V.v9]: cleanRun, [V.v10]: { status: 'load-fail', crashingRules: [], totalRules: 0, detail: 'boom' } },
      },
    ];

    const report = buildReport(emptyMatrix, {
      plugins: [],
      unknown: [],
      projectDir: '.',
      configPath: 'eslint.config.js',
      parserResults,
    });
    const text = renderReport(report, { color: false });
    expect(text).toContain('PARSERS (4)');
    expect(text).toContain('CLEAN');
    expect(text).toContain('RESCUABLE');
    expect(text).toContain('wrapParserForESLint10(eslintConfigNextParser)');
    expect(text).toContain('SILENT-DRIFT');
    expect(text).toContain('BLOCKED');
    expect(text).toContain('2 of 4 parsers block the upgrade to ESLint 10.10.0.');
    expect(text).not.toContain('\u2014');
  });

  it('runs real eslint10-matrix scan end-to-end across RESCUABLE, SILENT-DRIFT, and BLOCKED parser fixtures', { timeout: 60_000 }, async () => {
    const v9 = await versionOf(ESLINT_9);
    const v10 = await versionOf(ESLINT_10);
    const cacheHome = await seedOfflineEslintCache(v9, v10);
    const prevXdg = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = cacheHome;

    try {
      // 1. Fixture repo with a custom parser returning an ESLint 9 ScopeManager without addGlobals -> RESCUABLE.
      const rescuableRepo = await realpath(await tempDir('e10m-scan-parser-rescuable-'));
      await cp(join(PARSERS, 'v9-scope-parser.mjs'), join(rescuableRepo, 'v9-parser.mjs'));
      // Point meta.name at the local parser file so resolveConfig produces a local file:// parserTarget.
      const v9Body = (await readFile(join(rescuableRepo, 'v9-parser.mjs'), 'utf8')).replace(
        "'fixture-v9-scope-parser'",
        "'./v9-parser.mjs'"
      );
      await writeFile(join(rescuableRepo, 'v9-parser.mjs'), v9Body, 'utf8');
      await writeFiles(rescuableRepo, {
        'package.json': JSON.stringify({ name: 'parser-rescuable-repo', private: true, type: 'module' }),
        'node_modules/.keep': '',
        'eslint.config.js': [
          "import v9Parser from './v9-parser.mjs';",
          "export default [{ files: ['src/**/*.js'], languageOptions: { parser: v9Parser } }];",
          '',
        ].join('\n'),
        'src/index.js': 'console.log(window.location, process.env, unknownToken);\n',
      });
      // Symlink workspace espree & eslint-scope so importing eslint.config.js resolves them.
      await symlink(join(REPO_ROOT, 'node_modules', 'espree'), join(rescuableRepo, 'node_modules', 'espree'), 'junction');
      await symlink(
        join(REPO_ROOT, 'node_modules', 'eslint-scope'),
        join(rescuableRepo, 'node_modules', 'eslint-scope'),
        'junction'
      );

      const jsonRun = await runCli(['scan', rescuableRepo, '--eslint', v10, '--json', '--quiet']);
      expect(jsonRun.code, `stderr: ${jsonRun.stderr}`).toBe(0);
      const parsed = JSON.parse(jsonRun.stdout) as {
        ready: boolean;
        counts: Record<string, number>;
        parserResults: ParserScanResult[];
      };
      expect(parsed.counts).toBeDefined();
      expect(parsed.ready).toBe(true);
      expect(parsed.parserResults).toHaveLength(1);
      const pr = parsed.parserResults[0]!;
      expect(pr.verdict).toBe('rescuable');
      expect(pr.results[v9]!.status).toBe('clean');
      expect(pr.results[v10]!.status).toBe('rule-crash');
      expect(pr.results[v10]!.crashingRules[0]!.message).toContain('scopeManager.addGlobals is not a function');
      expect(pr.rescue?.artifact?.verified).toBe(true);
      expect(pr.rescue?.artifact?.parityChecked).toBe(true);
      expect(pr.snippet).toContain('wrapParserForESLint10');
      const e2eSnippetFile = join(rescuableRepo, 'snippet-verify.mjs');
      await writeFile(e2eSnippetFile, pr.snippet!, 'utf8');
      expect(spawnSync(process.execPath, ['--check', e2eSnippetFile], { encoding: 'utf8' }).stderr).toBe('');

      const humanRun = await runCli(['scan', rescuableRepo, '--eslint', v10, '--no-color', '--quiet']);
      expect(humanRun.code).toBe(0);
      expect(humanRun.stdout).toContain('PARSERS (1)');
      expect(humanRun.stdout).toContain('RESCUABLE');
      expect(humanRun.stdout).toContain('wrapParserForESLint10');

      // 2. Fixture repo whose parser triggers SILENT-DRIFT -> ready: false and --ci exits 1.
      const driftRepo = await realpath(await tempDir('e10m-scan-parser-drift-'));
      await cp(join(PARSERS, 'drift-parser.mjs'), join(driftRepo, 'drift-parser.mjs'));
      const driftBody = (await readFile(join(driftRepo, 'drift-parser.mjs'), 'utf8')).replace(
        "'fixture-drift-parser'",
        "'./drift-parser.mjs'"
      );
      await writeFile(join(driftRepo, 'drift-parser.mjs'), driftBody, 'utf8');
      await writeFiles(driftRepo, {
        'package.json': JSON.stringify({ name: 'parser-drift-repo', private: true, type: 'module' }),
        'node_modules/.keep': '',
        'eslint.config.js': [
          "import driftParser from './drift-parser.mjs';",
          "export default [{ files: ['src/**/*.js'], languageOptions: { parser: driftParser } }];",
          '',
        ].join('\n'),
        'src/index.js': 'console.log(window.location, process.pid);\n',
      });
      await symlink(join(REPO_ROOT, 'node_modules', 'espree'), join(driftRepo, 'node_modules', 'espree'), 'junction');
      await symlink(
        join(REPO_ROOT, 'node_modules', 'eslint-scope'),
        join(driftRepo, 'node_modules', 'eslint-scope'),
        'junction'
      );

      const driftCi = await runCli(['scan', driftRepo, '--eslint', v10, '--ci', '--json', '--quiet']);
      expect(driftCi.code).toBe(1);
      const driftJson = JSON.parse(driftCi.stdout) as { ready: boolean; parserResults: ParserScanResult[] };
      expect(driftJson.ready).toBe(false);
      expect(driftJson.parserResults[0]!.verdict).toBe('silent-drift');

      // 3. Fixture repo whose parser throws an unrescuable error on ESLint 10 only -> BLOCKED, ready: false, --ci exits 1.
      const blockedRepo = await realpath(await tempDir('e10m-scan-parser-blocked-'));
      await writeFiles(blockedRepo, {
        'package.json': JSON.stringify({ name: 'parser-blocked-repo', private: true, type: 'module' }),
        'node_modules/.keep': '',
        'broken-parser.mjs': [
          "import * as espree from 'espree';",
          "import { analyze } from 'eslint-scope';",
          "export const meta = { name: './broken-parser.mjs' };",
          'export function parseForESLint(code, options = {}) {',
          "  const ast = espree.parse(code, { ...options, ecmaVersion: 'latest', sourceType: 'module', loc: true, range: true, comment: true, tokens: true });",
          "  const scopeManager = analyze(ast, { ecmaVersion: 2024, sourceType: 'module' });",
          "  scopeManager.addGlobals = () => { throw new Error('custom scope engine incompatible with ESLint 10'); };",
          '  return { ast, scopeManager };',
          '}',
          'export default { meta, parseForESLint };',
          '',
        ].join('\n'),
        'eslint.config.js': [
          "import broken from './broken-parser.mjs';",
          "export default [{ files: ['src/**/*.js'], languageOptions: { parser: broken } }];",
          '',
        ].join('\n'),
        'src/index.js': 'console.log(1);\n',
      });
      await symlink(join(REPO_ROOT, 'node_modules', 'espree'), join(blockedRepo, 'node_modules', 'espree'), 'junction');
      await symlink(
        join(REPO_ROOT, 'node_modules', 'eslint-scope'),
        join(blockedRepo, 'node_modules', 'eslint-scope'),
        'junction'
      );

      const blockedCi = await runCli(['scan', blockedRepo, '--eslint', v10, '--ci', '--json', '--quiet']);
      expect(blockedCi.code, `stderr: ${blockedCi.stderr}`).toBe(1);
      const blockedJson = JSON.parse(blockedCi.stdout) as { ready: boolean; parserResults: ParserScanResult[] };
      expect(blockedJson.ready).toBe(false);
      expect(blockedJson.parserResults[0]!.verdict).toBe('blocked');
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevXdg;
    }
  });
});
