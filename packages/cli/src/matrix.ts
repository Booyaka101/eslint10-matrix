import { execFile } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const DEFAULT_MATRIX_URL = 'https://booyaka101.github.io/eslint10-matrix/matrix.json';

export type Status = 'clean' | 'rule-crash' | 'load-fail' | 'install-fail' | 'harness-misconfig' | 'silent-drift';

/** Why a measurement says more about our environment than about the plugin. */
export type HarnessCause = 'missing-peer' | 'parser-unavailable' | 'ast-shape' | 'corpus-unparsed';

export interface HarnessFinding {
  cause: HarnessCause;
  /** The package, parser or directory the cause is about. Keeps a report line short. */
  subject: string;
  detail: string;
  fix: string;
}

export interface HarnessRule extends CrashingRule, HarnessFinding {}

/** Rules excluded from a verdict because the environment was wrong, not the plugin. */
export interface HarnessReport {
  rules: HarnessRule[];
}

/** Offending source call site captured from an ESLint 10 crash stack trace. */
export interface CrashCallSite {
  /** Resolved source file path where the crash originated. */
  file: string;
  /** Package-relative `node_modules/...` path with POSIX separators, when inside a package. */
  packagePath?: string;
  /** 1-based line number in the offending file. */
  line: number;
  /** 1-based column number in the offending file. */
  column: number;
  /** Stack frame function name, when present. */
  functionName?: string;
  /** Detected removed ESLint API identifier, e.g. `context.getFilename`. */
  removedApi?: string;
  /** Trimmed offending source line read from disk at `line`. */
  sourceLine?: string;
}

/** Canonical non-fatal lint diagnostic emitted by a rule. */
export interface RuleMessage {
  /** Lint target file path relative to the scan root (POSIX slashes). */
  file: string;
  line: number;
  column: number;
  severity: number;
  message: string;
  messageId?: string;
}

/** Deterministic per-rule output summary used by the differential parity oracle. */
export interface RuleOutputRecord {
  count: number;
  digest: string;
  messages: RuleMessage[];
}

/** Rule-level divergence detected when ESLint 10 or a rescue changes output without throwing. */
export interface RuleDrift {
  rule: string;
  baselineCount: number;
  targetCount: number;
  baselineDigest: string;
  targetDigest: string;
  missing: RuleMessage[];
  unexpected: RuleMessage[];
}

/** Differential parity oracle finding flagging silent rule output divergence. */
export interface SilentDriftReport {
  code: 'SILENT_DRIFT';
  baselineVersion: string;
  targetVersion: string;
  driftedRules: RuleDrift[];
}

export interface CrashingRule {
  rule: string;
  message: string;
  /** `scan` only: the first repo file the rule crashed on, relative to the repo root. */
  file?: string;
  /** `scan` only: how many scanned files the rule crashed on, when more than one. */
  fileCount?: number;
  /** Set when the count above is a floor: attribution stopped at the evidence cap. */
  fileCountCapped?: boolean;
  /** Offending stack frame and removed-API call site captured by the probe. */
  callSite?: CrashCallSite;
}

/**
 * What was actually on disk when the run happened, read back out of the probe's
 * own node_modules. A spec is a wish and a range resolves differently on
 * different days, so a verdict that does not carry this cannot say which
 * environment produced it. `null` means we asked npm for the package and it was
 * not there afterwards, which is the interesting case.
 */
export interface MeasuredEnv {
  node: string;
  npm: string | null;
  deps: Record<string, string | null>;
}

export interface PluginRunResult {
  status: Status;
  crashingRules: CrashingRule[];
  totalRules: number;
  /** Populated for install-fail and load-fail so the reader can see why. */
  detail?: string;
  /** Set on rescue-pass results: which @eslint/compat function produced this run. */
  fixupFunction?: FixupFunction;
  /** Set when fixupConfigRules was used: the plugin config key it wrapped. */
  fixupConfigKey?: string;
  /** The run supplied a `parser`, so a crash reading AST fields is on us. */
  parserRequested?: boolean;
  /** Whether that parser imported. Only meaningful alongside parserRequested. */
  parserLoaded?: boolean;
  /** Fatal messages carrying no rule id: files that did not parse at all. */
  parseErrors?: number;
  /** The denominator for `parseErrors`. Recorded only alongside it. */
  lintedFiles?: number;
  /** Present when `partitionHarness` moved rules off this result. */
  harness?: HarnessReport;
  /** The resolved environment this run happened in. Absent when nothing installed. */
  measuredWith?: MeasuredEnv;
  /** Rules skipped due to config prerequisites (option schema or typed-linting requirements). */
  configInvalidRules?: string[];
  /** Per-rule non-fatal output records captured for differential parity checking. */
  ruleOutputs?: Record<string, RuleOutputRecord>;
  /** Deterministic per-file SHA-256 digests of `no-undef` diagnostics in parser mode. */
  fileDigests?: Record<string, string>;
  /** Present when non-crashing rule outputs diverged silently from the ESLint 9 baseline. */
  silentDrift?: SilentDriftReport;
}

export type ParserVerdict = 'clean' | 'rescuable' | 'silent-drift' | 'blocked';

export interface ParserScanResult {
  name: string;
  specifier: string;
  version: string | null;
  files: string[];
  lintedFiles: number;
  via?: { config: string; configVersion: string };
  verdict: ParserVerdict;
  reason: string;
  results: Record<string, PluginRunResult>;
  rescue?: RescueResult;
  snippet?: string;
}

export type FixupFunction = 'fixupPluginRules' | 'fixupConfigRules';

export type RescueVerdict = 'rescuable' | 'partial-rescue' | 'blocked';

export type RescueArtifactKind = 'patch-package' | 'shim';

/**
 * Verified patch-package diff or targeted shim wrapper. Every emitted artifact
 * has passed closed-loop verification against the ESLint 9 baseline with zero
 * crashes and zero SILENT_DRIFT.
 */
export interface VerifiedRescueArtifact {
  kind: RescueArtifactKind;
  filename: string;
  content: string;
  apis: string[];
  targetFiles: string[];
  verified: true;
  baselineEslintVersion: string;
  parityChecked: true;
}

/** Outcome of re-running a blocked plugin wrapped by @eslint/compat or a verified rescue. */
export interface RescueResult {
  eslintVersion: string;
  compatVersion: string;
  attempted: boolean;
  verdict: RescueVerdict;
  skipReason?: string;
  fixupFunction?: FixupFunction;
  fixupConfigKey?: string;
  crashingRulesBefore?: number;
  crashingRulesAfter?: number;
  residualRules?: CrashingRule[];
  preexistingRulesAfter?: number;
  detail?: string;
  /** Present when a rescue attempt triggered SILENT_DRIFT relative to the ESLint 9 baseline. */
  silentDrift?: SilentDriftReport;
  /** Emitted only after closed-loop verification against the ESLint 9 baseline succeeds. */
  artifact?: VerifiedRescueArtifact;
  /** Explains why a synthesized rescue candidate was rejected during closed-loop verification. */
  verificationRejectedReason?: string;
}

export interface PluginRow {
  name: string;
  version: string | null;
  declaredPeerRange: string | null;
  weeklyDownloads: number;
  results: Record<string, PluginRunResult>;
  rescue?: RescueResult;
}

export interface Matrix {
  schemaVersion: number;
  generatedAt: string;
  eslintVersions: { v9: string; v10: string };
  plugins: PluginRow[];
}

export interface MatrixLoad {
  matrix: Matrix;
  source: 'network' | 'cache' | 'file' | 'git';
  /** Set when the network failed and a cached copy was used instead. */
  staleReason?: string;
  cachedAt?: string;
}

export class MatrixError extends Error {
  constructor(message: string, readonly hint?: string) {
    super(message);
    this.name = 'MatrixError';
  }
}

export function cacheDir(): string {
  const base = process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache');
  return join(base, 'eslint10-matrix');
}

export function cachePath(): string {
  return join(cacheDir(), 'matrix.json');
}

export function assertMatrixShape(value: unknown): asserts value is Matrix {
  const m = value as Partial<Matrix> | null;
  if (!m || typeof m !== 'object') throw new MatrixError('matrix document is not an object');
  if (m.schemaVersion !== 1) {
    throw new MatrixError(
      `unsupported matrix schemaVersion: ${String(m.schemaVersion)}`,
      'Upgrade the CLI: npm install -g eslint10-matrix@latest'
    );
  }
  if (!m.eslintVersions?.v9 || !m.eslintVersions?.v10) throw new MatrixError('matrix is missing eslintVersions');
  if (!Array.isArray(m.plugins)) throw new MatrixError('matrix is missing a plugins array');
}

async function readCache(): Promise<{ matrix: Matrix; cachedAt: string } | null> {
  try {
    const path = cachePath();
    const [raw, info] = await Promise.all([readFile(path, 'utf8'), stat(path)]);
    const parsed = JSON.parse(raw) as unknown;
    assertMatrixShape(parsed);
    return { matrix: parsed, cachedAt: info.mtime.toISOString() };
  } catch {
    return null;
  }
}

async function writeCache(matrix: Matrix): Promise<void> {
  try {
    await mkdir(cacheDir(), { recursive: true });
    await writeFile(cachePath(), JSON.stringify(matrix), 'utf8');
  } catch {
    /* a read-only cache directory must never fail the command */
  }
}

function isHttpUrl(source: string): boolean {
  try {
    return ['http:', 'https:'].includes(new URL(source).protocol);
  } catch {
    return false;
  }
}

/** Parses and shape-checks a board from anywhere, naming the source if it is bad. */
function parseBoard(raw: string, label: string): Matrix {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new MatrixError(`${label} is not valid JSON`);
  }
  assertMatrixShape(parsed);
  return parsed;
}

async function loadFromFile(path: string): Promise<MatrixLoad> {
  let raw: string;
  try {
    raw = await readFile(resolve(path), 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new MatrixError(
      code === 'ENOENT' ? `matrix file not found: ${resolve(path)}` : `could not read ${resolve(path)}: ${String(err)}`,
      'Give a matrix.json path, an http(s) URL, or a git revision like HEAD~7:matrix.json.'
    );
  }
  return { matrix: parseBoard(raw, resolve(path)), source: 'file' };
}

/**
 * Splits `HEAD~7:matrix.json` into the revision and the path git wants. Null for
 * anything that is not one: a leading colon, and `C:\boards\matrix.json`, where the
 * colon is a Windows drive letter rather than a revision.
 */
function gitSource(source: string): { ref: string; path: string } | null {
  const at = source.indexOf(':');
  // A leading dash would reach `git show` as an option, and some of those write
  // files. Nothing shaped like a flag is a revision.
  if (at < 2 || source.startsWith('-')) return null;
  const path = source.slice(at + 1);
  return path ? { ref: source.slice(0, at), path } : null;
}

/**
 * Reads a board out of git history. The nightly commits matrix.json every day, so
 * every past board is already in the repository; this is how you address one
 * without checking anything out. The path is relative to the repository root,
 * the way `git show` takes it, unless it starts with `./`.
 */
async function loadFromGit(ref: string, path: string): Promise<MatrixLoad> {
  const spec = `${ref}:${path}`;
  let raw: string;
  try {
    // The board is 27kB today. The cap is only here so a wrong revision pointing at
    // something enormous fails instead of buffering it.
    const { stdout } = await run('git', ['show', spec], { maxBuffer: 32 * 1024 * 1024 });
    raw = stdout;
  } catch (err) {
    const said = (err as { stderr?: string }).stderr?.trim().split('\n')[0];
    throw new MatrixError(
      `git could not read ${spec}${said ? `: ${said}` : ''}`,
      'Inside a git repository, the path is relative to the repository root. Prefix it with ./ to make it relative to where you are.'
    );
  }
  return { matrix: parseBoard(raw, spec), source: 'git' };
}

async function onDisk(path: string): Promise<boolean> {
  try {
    return (await stat(resolve(path))).isFile();
  } catch {
    return false;
  }
}

export async function loadMatrix(options: {
  url?: string;
  file?: string;
  noCache?: boolean;
  timeoutMs?: number;
} = {}): Promise<MatrixLoad> {
  if (options.file) return loadFromFile(options.file);

  const source = options.url ?? DEFAULT_MATRIX_URL;
  const timeoutMs = options.timeoutMs ?? 15_000;

  if (source.startsWith('file:')) return loadFromFile(fileURLToPath(source));
  // Anything that is not http(s) is a path. A bare `--matrix matrix.json` used to
  // parse as a URL, fail to fetch, and fall back to the cached board without
  // saying that the file had been ignored.
  if (!isHttpUrl(source)) {
    const git = gitSource(source);
    // A file that is actually there wins. A colon in a directory name is rarer than
    // a revision, but when the path exists there is nothing left to guess about.
    if (git && !(await onDisk(source))) return loadFromGit(git.ref, git.path);
    return loadFromFile(source);
  }
  const url = source;

  let networkError: string;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } });
      if (res.status === 429) {
        const retryAfter = res.headers.get('retry-after');
        throw new Error(`rate limited (HTTP 429)${retryAfter ? `, retry after ${retryAfter}s` : ''}`);
      }
      if (res.status === 404) throw new Error('HTTP 404 - nothing published there');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const parsed = (await res.json()) as unknown;
      assertMatrixShape(parsed);
      if (!options.noCache) await writeCache(parsed);
      return { matrix: parsed, source: 'network' };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    if (err instanceof MatrixError) throw err;
    const raw = err instanceof Error ? err.message : String(err);
    networkError = /abort/i.test(raw) ? `timed out after ${timeoutMs / 1000}s` : raw;
  }

  if (!options.noCache) {
    const cached = await readCache();
    if (cached) {
      return { matrix: cached.matrix, source: 'cache', staleReason: networkError, cachedAt: cached.cachedAt };
    }
  }

  // "no cached copy" would be a lie when --no-cache told us not to look for one.
  const cacheNote = options.noCache ? '' : ' and no cached copy is available';
  throw new MatrixError(
    `could not fetch the matrix from ${url}: ${networkError}${cacheNote}`,
    'Check your network, or point the command at a local matrix.json instead.'
  );
}

export function rowFor(matrix: Matrix, packageName: string): PluginRow | undefined {
  return matrix.plugins.find((p) => p.name === packageName);
}
