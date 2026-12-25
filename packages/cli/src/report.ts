import { palette } from './colour.js';
import { displayPath } from './display-path.js';
import type { MeasuredDrift } from './env-drift.js';
import type {
  HarnessRule,
  Matrix,
  MeasuredEnv,
  ParserScanResult,
  ParserVerdict,
  PluginRow,
  PluginRunResult,
  RescueResult,
} from './matrix.js';
import { rowFor } from './matrix.js';
import { describeSilentDrift, SILENT_DRIFT } from './parity.js';
import { satisfies } from './semver-lite.js';
import type { SharedConfigSource } from './resolve-config.js';
import { pluginNamespace, rescueSnippet, sharedConfigSnippet } from './snippet.js';
import { wrapList } from './wrap.js';

export type Bucket =
  | 'blocked'
  | 'silent-drift'
  | 'rescuable'
  | 'partial-rescue'
  | 'safe-to-force'
  | 'clean'
  | 'harness-misconfig'
  | 'untested'
  | 'unknown';

export interface Entry {
  name: string;
  version: string | null;
  declaredPeerRange: string | null;
  bucket: Bucket;
  result?: PluginRunResult;
  reason: string;
  rescue?: RescueResult;
  /** Copy-pasteable eslint.config.js wiring, present on rescue buckets. */
  snippet?: string;
  /** Present when the plugin is not in package.json and arrives through this shared config. */
  via?: Via;
}

export interface Via {
  config: string;
  configVersion: string;
}

export interface Report {
  eslintVersions: { v9: string; v10: string };
  generatedAt: string;
  projectDir: string;
  configPath: string;
  blocked: Entry[];
  silentDrift: Entry[];
  rescuable: Entry[];
  partialRescue: Entry[];
  safeToForce: Entry[];
  clean: Entry[];
  harnessMisconfig: Entry[];
  untested: Entry[];
  unknown: Entry[];
  overrides: Record<string, { eslint: string }>;
  /** Set by `scan`: what was executed here instead of read from the board. */
  measured?: Measured;
  /** Rows whose verdict was measured against versions this repo does not have. */
  measuredDrift?: MeasuredDrift[];
  /** Anything the reader needs to know about how the answer was reached. */
  notes: string[];
  /** Parsers a shared config sets, which nothing here measured. */
  parsers?: string[];
  /** Measured custom parser results from `scan`. */
  parserResults?: ParserScanResult[];
}

export interface Measured {
  files: number;
  baseline: string;
}

const ISSUE_URL = 'https://github.com/Booyaka101/eslint10-matrix/issues/new';

function describeFailure(rules: string[], result: PluginRunResult, eslintV10: string): string {
  if (result.status === 'load-fail') return `fails to load on ${eslintV10}`;
  if (result.status === 'install-fail') return `could not be installed alongside ${eslintV10}`;
  const shown = rules.slice(0, 3).join(', ');
  const rest = rules.length > 3 ? `, +${rules.length - 3} more` : '';
  const noun = rules.length === 1 ? 'rule crashes' : 'rules crash';
  return `${rules.length} ${noun} on ${eslintV10}: ${shown}${rest}`;
}

/**
 * A failure that reproduces identically on ESLint 9 is not an upgrade blocker,
 * so `blocked` means "breaks on 10 and not on 9". Returns the newly broken rule
 * ids, or null when ESLint 10 is not what breaks this plugin.
 *
 * The runner imports this to decide which plugins enter the rescue pass, so
 * "blocked" cannot mean one thing when the matrix is built and another when it
 * is read.
 */
export function regressionOnTen(onNine: PluginRunResult | undefined, onTen: PluginRunResult): string[] | null {
  if (onTen.status === 'clean') return null;
  // A row measured in a broken environment or flagged for SILENT_DRIFT says
  // something distinct from a rule crash, so it does not enter the crash
  // rescue pass through rescueEligibility().
  if (onTen.status === 'harness-misconfig' || onTen.status === 'silent-drift') return null;
  if (!onNine || onNine.status === 'clean') {
    return onTen.status === 'rule-crash' ? onTen.crashingRules.map((r) => r.rule) : [];
  }
  if (onTen.status !== 'rule-crash' && onNine.status === onTen.status) return null;
  if (onTen.status !== 'rule-crash') return [];

  const alreadyBroken = new Set(onNine.crashingRules.map((r) => r.rule));
  const newlyBroken = onTen.crashingRules.map((r) => r.rule).filter((rule) => !alreadyBroken.has(rule));
  return newlyBroken.length > 0 ? newlyBroken : null;
}

export type Verdict =
  | 'blocked'
  | 'silent-drift'
  | 'rescuable'
  | 'partial-rescue'
  | 'force'
  | 'clean'
  | 'harness-misconfig'
  | 'untested';

/**
 * The single place a matrix row becomes a verdict. The CLI buckets by it and the
 * site colours its table by it, so they cannot drift apart.
 *
 * A rescue result only upgrades a verdict that is blocked to begin with, so a
 * stray rescue field on a clean row can never surface a no-op wrap as a rescue.
 */
export function verdictFor(
  row: PluginRow,
  versions: { v9: string; v10: string }
): { verdict: Verdict; regressedRules: string[] } {
  const onTen = row.results[versions.v10];
  if (!onTen) return { verdict: 'untested', regressedRules: [] };
  if (onTen.status === 'harness-misconfig') return { verdict: 'harness-misconfig', regressedRules: [] };
  if (onTen.status === 'silent-drift') return { verdict: 'silent-drift', regressedRules: [] };

  const regressed = regressionOnTen(row.results[versions.v9], onTen);
  if (regressed !== null) {
    const rescue = row.rescue;
    if (
      rescue?.attempted &&
      rescue.eslintVersion === versions.v10 &&
      rescue.verdict !== 'blocked' &&
      !rescue.silentDrift
    ) {
      return { verdict: rescue.verdict, regressedRules: regressed };
    }
    return { verdict: 'blocked', regressedRules: regressed };
  }

  if (onTen.silentDrift && onTen.silentDrift.driftedRules.length > 0) {
    return { verdict: 'silent-drift', regressedRules: [] };
  }

  return { verdict: satisfies(versions.v10, row.declaredPeerRange) ? 'clean' : 'force', regressedRules: [] };
}

/** Classifies a measured custom parser into CLEAN, RESCUABLE, SILENT-DRIFT, or BLOCKED. */
export function parserVerdictFor(
  onNine: PluginRunResult | undefined,
  onTen: PluginRunResult,
  rescue: RescueResult | undefined,
  versions: { v9: string; v10: string }
): ParserVerdict {
  if (onTen.status === 'silent-drift') return 'silent-drift';
  if (regressionOnTen(onNine, onTen) !== null) {
    if (
      rescue?.attempted &&
      rescue.eslintVersion === versions.v10 &&
      rescue.verdict === 'rescuable' &&
      rescue.artifact?.verified === true &&
      !rescue.silentDrift
    ) {
      return 'rescuable';
    }
    return 'blocked';
  }
  if (onTen.silentDrift && onTen.silentDrift.driftedRules.length > 0) return 'silent-drift';
  return 'clean';
}

export function describeParserVerdict(
  verdict: ParserVerdict,
  onTen: PluginRunResult,
  rescue: RescueResult | undefined,
  versions: { v9: string; v10: string }
): string {
  const firstCrash = onTen.crashingRules[0]?.message;
  if (verdict === 'clean') {
    const parseErrors = onTen.parseErrors ?? 0;
    const lintedFiles = onTen.lintedFiles ?? 0;
    if (lintedFiles > 0 && parseErrors >= lintedFiles) {
      return `0 of ${lintedFiles} ${lintedFiles === 1 ? 'file' : 'files'} parsed (parse errors on both ${versions.v9} and ${versions.v10})`;
    }
    const preexisting =
      onTen.status !== 'clean'
        ? ` (its ${onTen.status} reproduces on ${versions.v9} too, so the upgrade is not what breaks it)`
        : '';
    return `verified clean on ${versions.v10}${preexisting}`;
  }
  if (verdict === 'rescuable') {
    const cause = firstCrash ? `${firstCrash}; ` : '';
    const baseline = rescue?.artifact?.baselineEslintVersion ?? versions.v9;
    return `${cause}verified clean via wrapParserForESLint10() (parity checked vs ${baseline})`;
  }
  if (verdict === 'silent-drift') {
    return onTen.silentDrift
      ? describeSilentDrift(onTen.silentDrift)
      : `${SILENT_DRIFT} on ${versions.v10}: no-undef diagnostics diverged from ${versions.v9}`;
  }
  if (onTen.status === 'load-fail') return `fails to load on ${versions.v10}${onTen.detail ? `: ${onTen.detail}` : ''}`;
  if (onTen.status === 'install-fail') return `could not be installed alongside ${versions.v10}`;
  return firstCrash ? `crashes on ${versions.v10}: ${firstCrash}` : `fails on ${versions.v10}`;
}

export function buildReport(
  matrix: Matrix,
  input: {
    plugins: string[];
    unknown: string[];
    /** Overrides the default UNKNOWN reason for these keys. */
    unknownReasons?: Record<string, string>;
    via?: Record<string, Via & Pick<SharedConfigSource, 'spread'>>;
    projectDir: string;
    configPath: string;
    measured?: Measured;
    measuredDrift?: MeasuredDrift[];
    notes?: string[];
    parsers?: string[];
    parserResults?: ParserScanResult[];
  }
): Report {
  const { v9, v10 } = matrix.eslintVersions;
  const report: Report = {
    eslintVersions: matrix.eslintVersions,
    generatedAt: matrix.generatedAt,
    projectDir: input.projectDir,
    configPath: input.configPath,
    blocked: [],
    silentDrift: [],
    rescuable: [],
    partialRescue: [],
    safeToForce: [],
    clean: [],
    harnessMisconfig: [],
    untested: [],
    unknown: [],
    overrides: {},
    ...(input.measured ? { measured: input.measured } : {}),
    ...(input.measuredDrift?.length ? { measuredDrift: input.measuredDrift } : {}),
    notes: input.notes ?? [],
    ...(input.parsers?.length ? { parsers: input.parsers } : {}),
    ...(input.parserResults !== undefined ? { parserResults: input.parserResults } : {}),
  };

  for (const key of input.unknown) {
    report.unknown.push({
      name: key,
      version: null,
      declaredPeerRange: null,
      bucket: 'unknown',
      reason: input.unknownReasons?.[key] ?? 'used in eslint.config but not found in package.json dependencies',
    });
  }

  for (const name of input.plugins) {
    const row: PluginRow | undefined = rowFor(matrix, name);
    const source = input.via?.[name];
    const via = source ? { via: { config: source.config, configVersion: source.configVersion } } : {};
    if (!row) {
      report.untested.push({
        name,
        version: null,
        declaredPeerRange: null,
        ...via,
        bucket: 'untested',
        reason: `not in the matrix yet - request it at ${ISSUE_URL}?title=${encodeURIComponent(`Add ${name} to the matrix`)}`,
      });
      continue;
    }

    const result = row.results[v10];
    if (!result) {
      report.untested.push({
        name,
        version: row.version,
        declaredPeerRange: row.declaredPeerRange,
        ...via,
        bucket: 'untested',
        reason: `the matrix has no result for eslint ${v10}`,
      });
      continue;
    }

    const base = { name, version: row.version, declaredPeerRange: row.declaredPeerRange, ...via };
    const { verdict, regressedRules } = verdictFor(row, matrix.eslintVersions);

    if (verdict === 'harness-misconfig') {
      report.harnessMisconfig.push({
        ...base,
        bucket: 'harness-misconfig',
        result,
        reason: harnessReason(result),
      });
      continue;
    }

    if (verdict === 'silent-drift') {
      report.silentDrift.push({
        ...base,
        bucket: 'silent-drift',
        result,
        reason: result.silentDrift
          ? describeSilentDrift(result.silentDrift)
          : `${SILENT_DRIFT} on ${v10}: rule output diverged from ${v9} without throwing`,
      });
      continue;
    }

    if (verdict === 'blocked' || verdict === 'rescuable' || verdict === 'partial-rescue') {
      const entry: Entry = {
        ...base,
        bucket: verdict,
        result: { ...result, crashingRules: result.crashingRules.filter((r) => regressedRules.includes(r.rule)) },
        reason: describeFailure(regressedRules, result, v10),
        ...(row.rescue ? { rescue: row.rescue } : {}),
      };
      // `reason` stays exactly what v1.0.0 produced, so anything parsing --json
      // keeps working; the rescue detail travels in the `rescue` object instead.
      if (verdict === 'blocked') {
        report.blocked.push(entry);
      } else {
        if (!source) {
          entry.snippet = row.rescue!.artifact ? row.rescue!.artifact.content : rescueSnippet(row, row.rescue!, v10);
        }
        (verdict === 'rescuable' ? report.rescuable : report.partialRescue).push(entry);
      }
      continue;
    }

    const preexisting = result.status !== 'clean' ? ` (its ${result.status} reproduces on ${v9} too, so the upgrade is not what breaks it)` : '';

    if (verdict === 'clean') {
      report.clean.push({
        ...base,
        bucket: 'clean',
        result,
        reason: `already declares support for ESLint 10${preexisting}`,
      });
    } else {
      report.safeToForce.push({
        ...base,
        bucket: 'safe-to-force',
        result,
        reason: `declares ${row.declaredPeerRange ?? 'no eslint peer range'}, verified clean on ${v10} with all ${result.totalRules} rules enabled${preexisting}`,
      });
      report.overrides[name] = { eslint: '$eslint' };
    }
  }

  // Flat config registers a shared config's plugins together, so every plugin
  // that config brings is rescued by one wrap round it.
  const viaRescues = [...report.rescuable, ...report.partialRescue].filter((entry) => entry.via);
  for (const config of new Set(viaRescues.map((entry) => entry.via!.config))) {
    const entries = viaRescues.filter((entry) => entry.via!.config === config);
    const snippet = sharedConfigSnippet(
      { config, spread: input.via![entries[0]!.name]!.spread },
      entries.map((entry) => ({ name: entry.name, rescue: entry.rescue! })),
      v10
    );
    for (const entry of entries) entry.snippet = snippet;
  }

  const byName = (a: Entry, b: Entry) => a.name.localeCompare(b.name);
  report.blocked.sort(byName);
  report.silentDrift.sort(byName);
  report.rescuable.sort(byName);
  report.partialRescue.sort(byName);
  report.safeToForce.sort(byName);
  report.clean.sort(byName);
  report.harnessMisconfig.sort(byName);
  return report;
}

/** One entry per distinct cause, so four rules failing the same way read as one finding. */
function harnessFindings(result: PluginRunResult | undefined): HarnessRule[] {
  const rules = result?.harness?.rules ?? [];
  return [...new Map(rules.map((rule) => [`${rule.cause}:${rule.subject}`, rule])).values()];
}

function harnessReason(result: PluginRunResult): string {
  const count = result.harness?.rules.length ?? 0;
  const causes = harnessFindings(result)
    .map((finding) => `${finding.cause} (${finding.subject})`)
    .join(', ');
  return `${count} ${count === 1 ? 'rule was' : 'rules were'} measured in a broken environment: ${causes}`;
}

/** The dim note under a row that kept some real crashes and lost some of ours. */
function harnessExclusionNote(entry: Entry): string | null {
  const count = entry.result?.harness?.rules.length ?? 0;
  if (count === 0) return null;
  const causes = harnessFindings(entry.result).map((f) => `${f.cause}: ${f.subject}`).join(', ');
  return `${count} ${count === 1 ? 'rule' : 'rules'} excluded as harness misconfiguration (${causes})`;
}

/** The column every note in the report is clipped or wrapped to fit inside. */
const WIDTH = 120;

/** Keeps a long crash message from running a terminal line past readability. */
function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** What is left for a note printed under `indent` spaces. Never less than legible. */
function budget(indent: number, used = 0): number {
  return Math.max(40, WIDTH - indent - used);
}

function formatCrashLocation(
  crash: { file?: string; fileCount?: number; fileCountCapped?: boolean; message: string },
  prefix: string,
  indent: number
): string | null {
  if (!crash.file) return null;
  const others = (crash.fileCount ?? 1) - 1;
  const atLeast = crash.fileCountCapped ? 'at least ' : '';
  const more = others > 0 ? ` (${atLeast}${others} more ${others === 1 ? 'file' : 'files'})` : '';
  // The message is what gets clipped, never the file count: how much of the repo
  // a crash breaks is the part a reader cannot reconstruct from anywhere else.
  const head = `${prefix}crashed on ${crash.file}: `;
  return `${head}${clip(crash.message, budget(indent, head.length + more.length))}${more}`;
}

function formatDriftSamples(
  drifted: readonly { rule: string; baselineCount: number; targetCount: number; missing: readonly { file: string; line: number; message: string }[]; unexpected: readonly { file: string; line: number; message: string }[] }[],
  prefix: string,
  indent: number
): string[] {
  return drifted.slice(0, 5).map((ruleDrift) => {
    const sample = ruleDrift.missing[0]
      ? `missing at ${ruleDrift.missing[0].file}:${ruleDrift.missing[0].line}: ${ruleDrift.missing[0].message}`
      : ruleDrift.unexpected[0]
        ? `unexpected at ${ruleDrift.unexpected[0].file}:${ruleDrift.unexpected[0].line}: ${ruleDrift.unexpected[0].message}`
        : 'diagnostic digest diverged';
    return clip(`${prefix}${ruleDrift.rule}: ${ruleDrift.baselineCount} -> ${ruleDrift.targetCount} (${sample})`, budget(indent));
  });
}

function indentBlock(text: string, spaces = '    '): string {
  return text
    .trimEnd()
    .split('\n')
    .map((line) => (line === '' ? '' : `${spaces}${line}`))
    .join('\n');
}

/**
 * The file citation `scan` adds: the corpus board has no file to name, so this
 * is empty for a report built from the published matrix.
 */
function crashEvidence(entry: Entry, indent: number): string | null {
  const crash = entry.result?.crashingRules.find((r) => r.file);
  if (!crash) return null;
  return formatCrashLocation(crash, `${pluginNamespace(entry.name)}/${crash.rule} `, indent);
}

/**
 * eslint leads because it is the axis the board is about; the rest are
 * alphabetical so two runs of the same row print in the same order. The site
 * calls this with no cap, having room for the whole list.
 */
export function describeMeasuredEnv(env: MeasuredEnv, max = Number.POSITIVE_INFINITY): string {
  const names = Object.keys(env.deps).sort((a, b) => {
    if (a === 'eslint' || b === 'eslint') return a === 'eslint' ? -1 : 1;
    return a.localeCompare(b);
  });
  const shown = names.slice(0, max).map((name) => `${name} ${env.deps[name] ?? '(missing)'}`);
  const rest = names.length - shown.length;
  if (rest > 0) shown.push(`+${rest} more`);
  shown.push(`node ${env.node}`);
  if (env.npm) shown.push(`npm ${env.npm}`);
  return `measured with ${shown.join(', ')}`;
}

/**
 * The dim line naming the environment the row's ESLint 10 run happened in.
 * Names drop out until it fits: a scoped parser and two long plugin names run
 * this past 170 columns, and it was the one note in the report nothing clipped.
 */
function measuredNoteFor(env: MeasuredEnv | undefined, indent: number): string | null {
  if (!env) return null;
  const room = budget(indent);
  for (let shown = 6; shown > 1; shown -= 1) {
    const line = describeMeasuredEnv(env, shown);
    if (line.length <= room) return line;
  }
  return describeMeasuredEnv(env, 1);
}

function measuredNote(entry: Entry, indent: number): string | null {
  return measuredNoteFor(entry.result?.measuredWith, indent);
}

/** The one-line "why this is still blocked" note under a BLOCKED plugin. */
function blockedRescueNote(rescue: RescueResult | undefined, indent: number): string | null {
  if (!rescue) return null;
  const room = budget(indent);
  if (!rescue.attempted)
    return clip(`@eslint/compat not attempted: ${rescue.skipReason ?? 'no reason recorded'}`, room);
  if (rescue.verificationRejectedReason) {
    return clip(`verified rescue rejected: ${rescue.verificationRejectedReason}`, room);
  }
  return clip(`@eslint/compat did not help: ${rescue.detail ?? 'the wrap changed nothing'}`, room);
}

/**
 * States the measurement rather than the rule list: when every crashing rule
 * recovers, naming them is noise, and when some do not, only those matter.
 */
function rescueLine(entry: Entry, eslintV10: string): string {
  const rescue = entry.rescue!;
  const before = rescue.crashingRulesBefore;
  const broke = before === undefined ? 'fails to load' : `${before} ${before === 1 ? 'rule crashes' : 'rules crash'}`;
  if (rescue.artifact) {
    const kind = rescue.artifact.kind === 'patch-package' ? 'patch-package diff' : 'targeted shim';
    return `${broke} on ${eslintV10}, verified clean via ${kind} (${rescue.artifact.filename}, parity checked vs ${rescue.artifact.baselineEslintVersion})`;
  }
  const fn = `${rescue.fixupFunction ?? 'fixupPluginRules'}()`;
  const after = rescue.crashingRulesAfter ?? 0;
  const older = rescue.preexistingRulesAfter ?? 0;
  // Pre-existing crashes never counted towards the verdict, but they survive the
  // wrap, so saying "all recover" without them would overpromise.
  const alsoOnNine = older > 0 ? ` (${older} more crash on ESLint 9 too and still do)` : '';
  if (after === 0) return `${broke} on ${eslintV10}, all recover wrapped in ${fn}${alsoOnNine}`;
  const residual = (rescue.residualRules ?? []).map((r) => r.rule).join(', ');
  return `${broke} on ${eslintV10}, ${fn} fixes all but ${after}: ${residual}${alsoOnNine}`;
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}

function label(entry: Pick<Entry, 'name' | 'version' | 'via'>): string {
  return `${entry.version ? `${entry.name}@${entry.version}` : entry.name}${viaSuffix(entry)}`;
}

/** The package.json a reader searches will not name the plugin, so say what does. */
function viaSuffix(entry: Pick<Entry, 'via'>): string {
  if (!entry.via) return '';
  return ` (via ${entry.via.configVersion ? `${entry.via.config}@${entry.via.configVersion}` : entry.via.config})`;
}

/** One line for the bucket, or one per plugin once via suffixes would run it past a terminal. */
function labelLines(entries: Entry[]): string[] {
  return entries.some((entry) => entry.via) ? entries.map((entry) => `  ${label(entry)}`) : [`  ${entries.map(label).join(', ')}`];
}

export function renderOverrides(overrides: Record<string, { eslint: string }>): string {
  const body = JSON.stringify({ overrides }, null, 2);
  return body
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n');
}

export function renderReport(report: Report, options: { color?: boolean } = {}): string {
  const { dim, bold, red, yellow, green } = palette(options.color ?? false);

  const total =
    report.blocked.length +
    report.silentDrift.length +
    report.rescuable.length +
    report.partialRescue.length +
    report.safeToForce.length +
    report.clean.length +
    report.harnessMisconfig.length +
    report.untested.length;
  const out: string[] = [];
  const plural = total === 1 ? 'plugin' : 'plugins';
  const parserCount = report.parserResults?.length ?? 0;
  const parserScope =
    parserCount > 0
      ? total === 0
        ? `${parserCount} ${parserCount === 1 ? 'parser' : 'parsers'}`
        : `${total} ${plural}, ${parserCount} ${parserCount === 1 ? 'parser' : 'parsers'}`
      : `${total} ${plural}`;

  out.push('');
  out.push(bold(`ESLint ${report.eslintVersions.v10} readiness for ${displayPath(report.projectDir)} (${parserScope})`));
  out.push(
    dim(
      report.measured
        ? `executed here against your installed versions on ${report.measured.files} ${report.measured.files === 1 ? 'file' : 'files'}, baseline eslint ${report.measured.baseline}`
        : `matrix generated ${report.generatedAt}`
    )
  );
  out.push('');

  if (report.blocked.length > 0) {
    out.push(red(bold(`BLOCKED (${report.blocked.length})`)));
    const width = Math.max(...report.blocked.map((e) => label(e).length));
    for (const entry of report.blocked) {
      out.push(`  ${pad(label(entry), width + 2)}${entry.reason}`);
      const indent = width + 4;
      for (const line of [
        crashEvidence(entry, indent),
        blockedRescueNote(entry.rescue, indent),
        harnessExclusionNote(entry),
        measuredNote(entry, indent),
      ]) {
        if (line) out.push(dim(`  ${' '.repeat(width + 2)}${line}`));
      }
    }
    out.push('');
  }

  if (report.silentDrift.length > 0) {
    out.push(
      red(bold(`${SILENT_DRIFT} (${report.silentDrift.length})`)) +
        '  ran without throwing, but rule diagnostics diverged from the ESLint 9 baseline'
    );
    const width = Math.max(...report.silentDrift.map((e) => label(e).length));
    for (const entry of report.silentDrift) {
      out.push(`  ${pad(label(entry), width + 2)}${entry.reason}`);
      const indent = width + 4;
      const drifted = entry.result?.silentDrift?.driftedRules ?? [];
      for (const line of formatDriftSamples(drifted, `${pluginNamespace(entry.name)}/`, indent)) {
        out.push(dim(`  ${' '.repeat(width + 2)}${line}`));
      }
      const measured = measuredNote(entry, indent);
      if (measured) out.push(dim(`  ${' '.repeat(width + 2)}${measured}`));
    }
    out.push('');
  }

  // Plugins from one shared config share one wrap, across both rescue tiers.
  const printed = new Set<string>();
  /** Both rescue tiers print the same shape: a headline, one install line, then a snippet each. */
  function pushRescueBucket(title: string, note: string, entries: Entry[]): void {
    if (entries.length === 0) return;
    out.push(yellow(bold(`${title} (${entries.length})`)) + `  ${note}`);
    out.push(dim('  npm install --save-dev @eslint/compat, then in eslint.config.js:'));
    for (const entry of entries) {
      out.push('');
      out.push(`  ${label(entry)}  ${rescueLine(entry, report.eslintVersions.v10)}`);
      for (const line of [crashEvidence(entry, 4), harnessExclusionNote(entry), measuredNote(entry, 4)]) {
        if (line) out.push(dim(`    ${line}`));
      }
      if (printed.has(entry.snippet!)) {
        out.push(dim(`    the ${entry.via!.config} wrap above covers it`));
        continue;
      }
      printed.add(entry.snippet!);
      out.push('');
      out.push(indentBlock(entry.snippet!));
    }
    out.push('');
  }

  pushRescueBucket(
    'RESCUABLE',
    'crashes as published, verified clean when wrapped with @eslint/compat',
    report.rescuable
  );
  pushRescueBucket(
    'PARTIAL-RESCUE',
    '@eslint/compat fixes most crashing rules; the rest must stay off',
    report.partialRescue
  );

  if (report.safeToForce.length > 0) {
    out.push(
      yellow(bold(`SAFE TO FORCE (${report.safeToForce.length})`)) +
        `  declared below ^10, verified clean on ${report.eslintVersions.v10} with all rules enabled`
    );
    out.push(...labelLines(report.safeToForce));
    out.push('');
    out.push(dim('  Add to package.json to install them against ESLint 10 anyway:'));
    out.push(renderOverrides(report.overrides));
    out.push('');
  }

  if (report.clean.length > 0) {
    out.push(green(bold(`CLEAN (${report.clean.length})`)) + '  already declares ^10');
    out.push(...labelLines(report.clean));
    out.push('');
  }

  if (report.untested.length > 0) {
    out.push(bold(`UNTESTED (${report.untested.length})`));
    for (const entry of report.untested) out.push(`  ${entry.name}${viaSuffix(entry)}  ${dim(entry.reason)}`);
    out.push('');
  }

  if (report.harnessMisconfig.length > 0) {
    out.push(
      dim(bold(`HARNESS MISCONFIG (${report.harnessMisconfig.length})`)) +
        dim('  measured with a broken environment, not a plugin failure')
    );
    const width = Math.max(...report.harnessMisconfig.map((e) => label(e).length));
    for (const entry of report.harnessMisconfig) {
      out.push(dim(`  ${pad(label(entry), width + 2)}${entry.reason}`));
      const indent = ' '.repeat(width + 2);
      for (const finding of harnessFindings(entry.result)) {
        out.push(dim(`  ${indent}${finding.detail}`));
        out.push(dim(`  ${indent}fix: ${finding.fix}`));
      }
      const measured = measuredNote(entry, width + 4);
      if (measured) out.push(dim(`  ${indent}${measured}`));
      out.push(dim(`  ${indent}${ISSUE_URL}?title=${encodeURIComponent(`${entry.name}: measured with a broken harness`)}`));
    }
    out.push('');
  }

  if (report.unknown.length > 0) {
    out.push(bold(`UNKNOWN (${report.unknown.length})`));
    for (const entry of report.unknown) out.push(`  ${entry.name}  ${dim(entry.reason)}`);
    out.push('');
  }

  if (report.parserResults && report.parserResults.length > 0) {
    out.push(bold(`PARSERS (${report.parserResults.length})`));
    const badgeOf = (verdict: ParserVerdict): string => {
      if (verdict === 'clean') return green(bold('CLEAN'));
      if (verdict === 'rescuable') return yellow(bold('RESCUABLE'));
      if (verdict === 'silent-drift') return red(bold('SILENT-DRIFT'));
      return red(bold('BLOCKED'));
    };
    const v10 = report.eslintVersions.v10;
    for (const parser of report.parserResults) {
      const onTen = parser.results[v10];
      out.push(`  ${label(parser)}  ${badgeOf(parser.verdict)}  ${parser.reason}`);
      const crash = onTen?.crashingRules.find((r) => r.file);
      const crashLine = crash ? formatCrashLocation(crash, '', 4) : null;
      if (crashLine) out.push(dim(`    ${crashLine}`));
      if (parser.verdict === 'silent-drift') {
        for (const line of formatDriftSamples(onTen?.silentDrift?.driftedRules ?? [], '', 4)) {
          out.push(dim(`    ${line}`));
        }
      }
      if (parser.verdict === 'blocked' && parser.rescue) {
        const rescueNote = parser.rescue.verificationRejectedReason
          ? clip(`verified parser rescue rejected: ${parser.rescue.verificationRejectedReason}`, budget(4))
          : !parser.rescue.attempted && parser.rescue.skipReason
            ? clip(`parser rescue not attempted: ${parser.rescue.skipReason}`, budget(4))
            : null;
        if (rescueNote) out.push(dim(`    ${rescueNote}`));
      }
      const measured = measuredNoteFor(onTen?.measuredWith, 4);
      if (measured) out.push(dim(`    ${measured}`));
      if (parser.verdict === 'rescuable' && parser.snippet) {
        out.push('');
        out.push(indentBlock(parser.snippet));
        out.push('');
      }
    }
    if (out[out.length - 1] !== '') out.push('');
  }

  if (report.measuredDrift?.length) {
    out.push(
      yellow(bold(`MEASURED DIFFERENTLY (${report.measuredDrift.length})`)) +
        '  the board reached these verdicts with versions this repo does not have'
    );
    const width = Math.max(...report.measuredDrift.map((d) => d.plugin.length));
    for (const drift of report.measuredDrift) {
      const head = `  ${pad(drift.plugin, width + 2)}`;
      const items = drift.deltas.map((d) => `${d.package} ${d.before}, here ${d.after}`);
      for (const line of wrapList(head, items, WIDTH)) out.push(dim(line));
    }
    // The section states a disagreement and cannot say whether it matters. The
    // command that can is the one that runs the plugins here, so say so rather
    // than leaving the reader with a fact and no move.
    out.push(dim('  eslint10-matrix scan measures these against the versions you have'));
    out.push('');
  }

  if (report.notes.length > 0) {
    for (const note of report.notes) out.push(dim(note));
    out.push('');
  }

  const blocking =
    report.blocked.length + report.silentDrift.length + report.rescuable.length + report.partialRescue.length;
  const parserResults = report.parserResults ?? [];
  const blockingParsers = parserResults.filter((p) => p.verdict === 'blocked' || p.verdict === 'silent-drift');
  const rescuableParsers = parserResults.filter((p) => p.verdict === 'rescuable');

  if (blocking === 0 && blockingParsers.length > 0) {
    const parserPlural = parserResults.length === 1 ? 'parser' : 'parsers';
    const verb = blockingParsers.length === 1 ? 'blocks' : 'block';
    out.push(
      red(
        `${blockingParsers.length} of ${parserResults.length} ${parserPlural} ${verb} the upgrade to ESLint ${report.eslintVersions.v10}.`
      )
    );
  } else if (blocking === 0 && report.parsers?.length) {
    out.push(
      green(`No plugin blocks the upgrade to ESLint ${report.eslintVersions.v10}`) +
        `, but the ${report.parsers.join(' and ')} ${report.parsers.length === 1 ? 'parser is' : 'parsers are'} not measured.`
    );
  } else if (blocking === 0 && rescuableParsers.length > 0) {
    const parserNoun = rescuableParsers.length === 1 ? 'parser is' : 'parsers are';
    out.push(
      green(`No plugin blocks the upgrade to ESLint ${report.eslintVersions.v10}`) +
        `; ${rescuableParsers.length} ${parserNoun} rescuable with wrapParserForESLint10().`
    );
  } else if (blocking === 0) {
    out.push(green(`Nothing blocks the upgrade to ESLint ${report.eslintVersions.v10}.`));
  } else {
    const worst = report.blocked
      .filter((e) => e.result?.status === 'rule-crash')
      .flatMap((e) => e.result?.crashingRules.map((r) => `${e.name}/${r.rule}: ${r.message}`) ?? []);
    if (worst.length > 0) {
      out.push(dim('First crash observed:'));
      out.push(dim(`  ${worst[0]}`));
      out.push('');
    }
    const rescued = report.rescuable.length + report.partialRescue.length;
    const rescueNote =
      rescued === 0
        ? ''
        : blocking === 1
          ? ' (rescuable with @eslint/compat)'
          : ` (${rescued} of them rescuable with @eslint/compat)`;
    const parserParts: string[] = [];
    if (blockingParsers.length > 0) {
      parserParts.push(`${blockingParsers.length} blocking ${blockingParsers.length === 1 ? 'parser' : 'parsers'}`);
    }
    if (rescuableParsers.length > 0) {
      parserParts.push(`${rescuableParsers.length} rescuable ${rescuableParsers.length === 1 ? 'parser' : 'parsers'}`);
    }
    const parserNote = parserParts.length > 0 ? ` Plus ${parserParts.join(' and ')}.` : '';
    out.push(
      `${blocking} of ${total} ${plural} ${blocking === 1 ? 'blocks' : 'block'} the upgrade to ESLint ${report.eslintVersions.v10}${rescueNote}.${parserNote}`
    );
  }
  out.push('');
  return out.join('\n');
}
