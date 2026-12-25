import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classify, installFail, type ProbeResult } from './classify.js';
import { readJsonFile } from './installed.js';
import { cacheDir } from './matrix.js';
import type { MeasuredEnv, PluginRunResult, RescueResult } from './matrix.js';
import {
  applyUnifiedPatch,
  buildParserShimCandidate,
  buildPatchPackageCandidate,
  buildShimCandidate,
  COMPAT_SPEC,
  COMPAT_VERSION,
  deriveRescue,
  extractRemovedApiTargets,
  rescueEligibility,
  skippedRescue,
  verifyRescueCandidate,
  type RescueCandidate,
} from './rescue.js';

const HERE = dirname(fileURLToPath(import.meta.url));
/** Ships beside dist/ in the published package, and in the repo checkout too. */
const PROBE = resolve(HERE, '..', 'probe', 'probe.mjs');

const INSTALL_TIMEOUT_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 6 * 60_000;
const NPM_VERSION_TIMEOUT_MS = 30_000;

export interface ProbePlan {
  /** Probe execution mode: `'plugin'` (default) or `'parser'`. */
  mode?: 'plugin' | 'parser';
  /** npm specs installed into the isolated environment, eslint included. */
  deps: string[];
  /** What the probe imports: a bare specifier or a file URL. */
  specifier: string;
  namespace: string;
  settings?: Record<string, unknown> | null;
  parserSpecifier?: string | null;
  /** Optional `languageOptions.parserOptions` forwarded to parser mode. */
  parserOptions?: Record<string, unknown> | null;
  /** Directory the linted files are relative to. Defaults to the install dir. */
  cwd?: string;
  /** Paths to lint, relative to `cwd`. */
  files: string[];
  /** Record which files each crashing rule broke on. Off for the fixture corpus. */
  recordFiles?: boolean;
  /** Record per-rule non-fatal outputs for differential parity checking. */
  recordRuleOutputs?: boolean;
  fixup?: boolean;
  /** Optional ESM shim module source written into runDir and applied to the plugin. */
  shimSource?: string;
  /** Runs inside the freshly installed directory before the probe does. */
  prepare?: (dir: string) => Promise<void>;
}

export interface ProbeOptions {
  keepTemp?: boolean;
  /** Reuse installed environments under ~/.cache/eslint10-matrix/envs. */
  cache?: boolean;
  onLog?: (message: string) => void;
}

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * `shell` is opt-in per call: npm resolves to npm.cmd on Windows and Node refuses
 * to spawn a .cmd without a shell, while process.execPath lives under
 * "C:\Program Files\..." and gets torn in half by one.
 */
export function run(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  shell = false
): Promise<CommandResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      cwd,
      shell,
      env: { ...process.env, NO_COLOR: '1', npm_config_update_notifier: 'false' },
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (c) => {
      stdout += c;
    });
    child.stderr.on('data', (c) => {
      stderr += c;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolvePromise({ code: null, stdout, stderr: `${stderr}\n${err.message}`, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr, timedOut });
    });
  });
}

/** Exported so a test can build a cache hit the way prepareEnvironment finds one. */
export function envKey(deps: readonly string[]): string {
  return createHash('sha256').update([...deps].sort().join('\n')).digest('hex').slice(0, 16);
}

export function envsDir(): string {
  return join(cacheDir(), 'envs');
}

const ENV_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Each cached environment is a full npm install, so the directory has to be
 * bounded. Anything untouched for a fortnight is a plugin version nobody scans
 * any more.
 */
export async function pruneEnvs(maxAgeMs = ENV_MAX_AGE_MS): Promise<number> {
  let removed = 0;
  const cutoff = Date.now() - maxAgeMs;
  let entries;
  try {
    entries = await readdir(envsDir(), { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(envsDir(), entry.name);
    try {
      const info = await stat(dir);
      if (info.mtimeMs > cutoff) continue;
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
      removed += 1;
    } catch {
      /* another scan may be using it: leaving it is always safe */
    }
  }
  return removed;
}

/**
 * Package names and semver ranges only ever need these. `scan` builds its specs
 * from version strings and peer ranges read out of the caller's own
 * node_modules, and npm is spawned through a shell, so anything outside this set
 * would reach sh as syntax rather than as a version.
 */
const SAFE_SPEC = /^[A-Za-z0-9@/._+^~<>=|*\- ]+$/;

export function unsafeSpecs(deps: readonly string[]): string[] {
  return deps.filter((spec) => !SAFE_SPEC.test(spec));
}

/**
 * npm runs through a shell, and spawning through one joins the arguments with
 * spaces and quotes nothing, so a peer range such as `>=4.8.4 <5.9.0` or one
 * containing `||` would arrive as several words and fail to install. Double
 * quotes are the one form both cmd.exe and sh honour. Specs must have passed
 * `unsafeSpecs` first; quoting alone does not stop sh expanding `$(...)`.
 */
export function installArgs(deps: readonly string[]): string[] {
  // The declared peer range is what we are testing, so a plain install would
  // just refuse to resolve. --legacy-peer-deps installs past it deliberately.
  return [
    'install',
    '--no-audit',
    '--no-fund',
    '--no-package-lock',
    '--legacy-peer-deps',
    '--loglevel',
    'error',
    ...deps.map((spec) => `"${spec}"`),
  ];
}

async function npmInstall(dir: string, deps: string[]): Promise<CommandResult> {
  const unsafe = unsafeSpecs(deps);
  if (unsafe.length > 0) {
    return {
      code: 1,
      stdout: '',
      stderr: `refusing to install a spec that is not a package name and version: ${unsafe.join(', ')}`,
      timedOut: false,
    };
  }
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'eslint10-matrix-probe', version: '0.0.0', private: true, type: 'module' }, null, 2)
  );
  return run('npm', installArgs(deps), dir, INSTALL_TIMEOUT_MS, true);
}

interface Environment {
  dir: string;
  reused: boolean;
  /** The directory is this run's alone, so it can be removed afterwards. */
  temporary?: boolean;
  install?: CommandResult;
}

/**
 * A cached environment is keyed by its exact dependency specs, so reuse can only
 * ever hand back the same install. Building into a temp directory and renaming
 * means a half-finished install is never mistaken for a cache hit.
 */
async function prepareEnvironment(deps: string[], options: ProbeOptions): Promise<Environment> {
  if (!options.cache) {
    const dir = await mkdtemp(join(tmpdir(), 'e10m-'));
    return { dir, reused: false, temporary: true, install: await npmInstall(dir, deps) };
  }

  const target = join(envsDir(), envKey(deps));
  if (existsSync(join(target, 'node_modules'))) return { dir: target, reused: true };

  await mkdir(envsDir(), { recursive: true });
  const staging = await mkdtemp(join(envsDir(), 'staging-'));
  const install = await npmInstall(staging, deps);
  if (install.code !== 0) {
    await rm(staging, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    return { dir: target, reused: false, install };
  }
  try {
    await rename(staging, target);
  } catch {
    // A parallel scan won the race, or the rename is not permitted here. An
    // existing target is a complete install; otherwise staging is one already,
    // so it is used in place and removed with the run.
    if (!existsSync(join(target, 'node_modules'))) {
      return { dir: staging, reused: false, temporary: true, install };
    }
    await rm(staging, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
  return { dir: target, reused: false, install };
}

/**
 * The package a spec installs. The leading `@` of a scoped name is at index 0,
 * so only a later one can be the range separator.
 */
export function specName(spec: string): string {
  const at = spec.lastIndexOf('@');
  return at > 0 ? spec.slice(0, at) : spec;
}

/** One `npm --version` per process: it is the same answer for every install. */
let npmVersion: string | null | undefined;

async function npmVersionOnce(cwd: string): Promise<string | null> {
  if (npmVersion !== undefined) return npmVersion;
  const result = await run('npm', ['--version'], cwd, NPM_VERSION_TIMEOUT_MS, true);
  const reported = result.stdout.trim().split('\n').pop()?.trim() ?? '';
  npmVersion = result.code === 0 && /^\d/.test(reported) ? reported : null;
  return npmVersion;
}

/**
 * Reads back what npm actually put in the probe's node_modules. Deliberately not
 * `readInstalled`: that walks up from its starting directory, and a probe
 * environment lives under the shared cache, where an upward walk could report a
 * package that was never installed into this run.
 */
export async function measureEnvironment(dir: string, deps: readonly string[]): Promise<MeasuredEnv> {
  const resolved: Record<string, string | null> = {};
  for (const spec of deps) {
    const name = specName(spec);
    const manifest = await readJsonFile<{ version?: string }>(
      join(dir, 'node_modules', ...name.split('/'), 'package.json')
    );
    resolved[name] = typeof manifest?.version === 'string' ? manifest.version : null;
  }
  return { node: process.versions.node, npm: await npmVersionOnce(dir), deps: resolved };
}

/** Installs an isolated environment, runs the probe in it, and classifies the result. */
export async function probe(plan: ProbePlan, options: ProbeOptions = {}): Promise<PluginRunResult> {
  const environment = await prepareEnvironment(plan.deps, options);
  // Measured on a cache hit too: a reused environment can be a fortnight old, so
  // the specs are not evidence of what this run was measured against.
  const measuredWith = existsSync(join(environment.dir, 'node_modules'))
    ? await measureEnvironment(environment.dir, plan.deps)
    : null;
  const result = await runProbe(environment, plan, options);
  return measuredWith ? { ...result, measuredWith } : result;
}

async function runProbe(
  environment: Environment,
  plan: ProbePlan,
  options: ProbeOptions
): Promise<PluginRunResult> {
  const dir = environment.dir;
  const disposable = environment.temporary === true && !options.keepTemp;
  let runDir: string | null = null;
  try {
    const install = environment.install;
    if (install && install.code !== 0) {
      const reason = install.timedOut
        ? `npm install timed out after ${INSTALL_TIMEOUT_MS / 1000}s`
        : install.stderr || install.stdout;
      return installFail(reason);
    }
    if (environment.reused) options.onLog?.(`reusing cached environment ${dir}`);

    await plan.prepare?.(dir);
    // The probe's scratch files live in a subdirectory of their own: the
    // environment above is shared by every run with the same dependency set, and
    // a probe-result.json left by a killed run would be read as this run's
    // answer. Bare imports still resolve upwards into the environment.
    runDir = await mkdtemp(join(dir, 'run-'));
    const script = join(runDir, 'probe.mjs');
    await cp(PROBE, script);
    let shimModule: string | null = null;
    if (plan.shimSource) {
      shimModule = join(runDir, 'shim.mjs');
      await writeFile(shimModule, plan.shimSource, 'utf8');
    }
    await writeFile(
      join(runDir, 'probe-input.json'),
      JSON.stringify(
        {
          ...(plan.mode ? { mode: plan.mode } : {}),
          specifier: plan.specifier,
          namespace: plan.namespace,
          settings: plan.settings ?? null,
          parserSpecifier: plan.parserSpecifier ?? null,
          ...(plan.parserOptions ? { parserOptions: plan.parserOptions } : {}),
          cwd: plan.cwd ?? dir,
          files: plan.files,
          recordFiles: plan.recordFiles ?? false,
          recordRuleOutputs: plan.recordRuleOutputs ?? false,
          fixup: plan.fixup ?? false,
          ...(shimModule ? { shimModule } : {}),
        },
        null,
        2
      )
    );

    // The environment root, not the scratch directory: eslint-plugin-tailwindcss
    // and anything else that resolves its toolchain from the working directory
    // deadlocks in a synckit worker when there is no node_modules there.
    const result = await run(process.execPath, [script], dir, PROBE_TIMEOUT_MS);
    let parsed: ProbeResult | null = null;
    try {
      parsed = JSON.parse(await readFile(join(runDir, 'probe-result.json'), 'utf8')) as ProbeResult;
    } catch {
      parsed = null;
    }
    if (!parsed && result.timedOut) {
      return {
        status: 'load-fail',
        crashingRules: [],
        totalRules: 0,
        detail: `probe timed out after ${PROBE_TIMEOUT_MS / 1000}s`,
      };
    }
    return classify(parsed, result.stderr, plan.parserSpecifier != null);
  } catch (err) {
    return installFail(err instanceof Error ? err.message : String(err));
  } finally {
    if (disposable) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    else if (runDir && !options.keepTemp) {
      await rm(runDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
  }
}

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

async function runVerifiedCandidate(
  candidate: RescueCandidate,
  plan: ProbePlan,
  options: ProbeOptions
): Promise<PluginRunResult> {
  if (candidate.kind === 'shim') {
    return probe({ ...plan, shimSource: candidate.content, recordRuleOutputs: true }, options);
  }
  const edits = candidate.patchEdits ?? [];
  const basePrepare = plan.prepare;
  // Disposable environment (cache: false) so patching never mutates any shared cache.
  return probe(
    {
      ...plan,
      recordRuleOutputs: true,
      prepare: async (dir) => {
        await basePrepare?.(dir);
        for (const edit of edits) {
          const targetPath = join(dir, edit.packagePath);
          const original = await readFile(targetPath, 'utf8');
          const patched = applyUnifiedPatch(original, edit.diff);
          await writeFile(targetPath, patched, 'utf8');
        }
      },
    },
    { ...options, cache: false }
  );
}

async function verifyCandidates(
  candidates: readonly RescueCandidate[],
  baseRescue: RescueResult,
  plan: ProbePlan,
  onNine: PluginRunResult | undefined,
  eslintVersions: { v9: string; v10: string },
  options: ProbeOptions
): Promise<RescueResult> {
  let lastRejection: { reason: string; silentDrift?: RescueResult['silentDrift'] } | null = null;
  for (const candidate of candidates) {
    const outcome = await verifyRescueCandidate(
      candidate,
      {
        baseline: onNine,
        baselineVersion: eslintVersions.v9,
        targetVersion: eslintVersions.v10,
        readSource: readOptionalFile,
      },
      (cand) => runVerifiedCandidate(cand, plan, options)
    );
    if (outcome.accepted) {
      const { residualRules: _r, silentDrift: _s, detail: _d, verificationRejectedReason: _v, ...rest } = baseRescue;
      return {
        ...rest,
        verdict: 'rescuable',
        crashingRulesAfter: 0,
        artifact: outcome.artifact,
      };
    }
    lastRejection = { reason: outcome.reason, silentDrift: outcome.silentDrift };
  }

  return lastRejection
    ? {
        ...baseRescue,
        verificationRejectedReason: lastRejection.reason,
        ...(lastRejection.silentDrift && !baseRescue.silentDrift ? { silentDrift: lastRejection.silentDrift } : {}),
      }
    : baseRescue;
}

/**
 * Runs only for plugins or parsers whose plain v10 result is a regression on
 * ESLint 10. Clean and safe-to-force rows never get a rescue field: a no-op
 * wrap must not be reported as a rescue.
 *
 * For plugins, runs @eslint/compat first and falls back to closed-loop verified
 * patch-package / targeted Proxy shims when @eslint/compat does not fully rescue.
 * For parsers (`plan.mode === 'parser'`), synthesizes and closed-loop verifies
 * a `wrapParserForESLint10(parser)` shim for missing `ScopeManager#addGlobals`.
 */
export async function rescuePass(
  results: Record<string, PluginRunResult>,
  eslintVersions: { v9: string; v10: string },
  wrappedPlan: () => ProbePlan | Promise<ProbePlan>,
  options: ProbeOptions = {},
  meta: { pluginName?: string; pluginVersion?: string | null } = {}
): Promise<RescueResult | undefined> {
  const onNine = results[eslintVersions.v9];
  const onTen = results[eslintVersions.v10]!;
  const eligibility = rescueEligibility(onNine, onTen);
  if (eligibility.kind === 'not-blocked') return undefined;
  if (eligibility.kind === 'skip') return skippedRescue(eslintVersions.v10, eligibility.reason);

  const plan = await wrappedPlan();
  const trackParity = onNine?.ruleOutputs !== undefined;
  const targetName = meta.pluginName ?? plan.specifier;

  if (plan.mode === 'parser') {
    const newlyBrokenCrashes =
      onTen.status === 'rule-crash'
        ? onTen.crashingRules.filter((r) => eligibility.newlyBroken.includes(r.rule))
        : [];
    const targets = extractRemovedApiTargets(newlyBrokenCrashes);
    const parserShim = buildParserShimCandidate(targetName, targets);
    if (!parserShim) {
      return skippedRescue(eslintVersions.v10, 'no parser rescue available for this failure');
    }
    const base: RescueResult = {
      eslintVersion: eslintVersions.v10,
      compatVersion: COMPAT_VERSION,
      attempted: true,
      verdict: 'blocked',
      crashingRulesBefore: newlyBrokenCrashes.length,
    };
    return verifyCandidates([parserShim], base, plan, onNine, eslintVersions, options);
  }

  const wrapped = await probe(
    { ...plan, deps: [...plan.deps, COMPAT_SPEC], fixup: true, recordRuleOutputs: trackParity },
    options
  );
  const compatRescue = deriveRescue(
    onNine,
    onTen,
    wrapped,
    eslintVersions.v10,
    eligibility.newlyBroken,
    eslintVersions.v9
  );
  if (compatRescue.verdict === 'rescuable' || !trackParity || onTen.status !== 'rule-crash') {
    return compatRescue;
  }

  const newlyBrokenCrashes = onTen.crashingRules.filter((r) => eligibility.newlyBroken.includes(r.rule));
  const targets = extractRemovedApiTargets(newlyBrokenCrashes);
  if (targets.length === 0) return compatRescue;

  const pluginVersion = meta.pluginVersion ?? '0.0.0';
  const candidates: RescueCandidate[] = [];
  const patchCandidate = await buildPatchPackageCandidate(targetName, pluginVersion, targets, readOptionalFile);
  if (patchCandidate) candidates.push(patchCandidate);
  const shimCandidate = buildShimCandidate(targetName, targets);
  if (shimCandidate) candidates.push(shimCandidate);

  return verifyCandidates(candidates, compatRescue, plan, onNine, eslintVersions, options);
}

/** Shared by the corpus runner and `scan`: both fan out over plugins. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      out[index] = await fn(items[index]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
