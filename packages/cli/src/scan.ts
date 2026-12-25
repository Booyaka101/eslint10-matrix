import { dirname, resolve, sep } from 'node:path';
import { collectFiles, globToRegExp, LINTABLE_EXTENSIONS } from './collect-files.js';
import { displayPath } from './display-path.js';
import { partitionHarness } from './harness.js';
import { hasNodeModules, readLockfile, resolveInstalled, type InstalledPackage, type Lockfile } from './installed.js';
import type { CrashingRule, Matrix, ParserScanResult, ParserVerdict, PluginRow, PluginRunResult } from './matrix.js';
import { applySilentDrift, describeSilentDrift, detectSilentDrift, SILENT_DRIFT } from './parity.js';
import { mapWithConcurrency, probe, pruneEnvs, rescuePass, type ProbeOptions, type ProbePlan } from './probe-run.js';

export { applySilentDrift, describeSilentDrift, detectSilentDrift, SILENT_DRIFT };
export type { ParserScanResult, ParserVerdict };
import { describeParserVerdict, parserVerdictFor, regressionOnTen } from './report.js';
import {
  findConfigFile,
  readDependencies,
  readWorkspaces,
  resolveConfig,
  looksLikePluginPackage,
  packageRoot,
  type ParserBlock,
  type ResolvedConfig,
  type ResolvedParser,
  type SharedConfigSource,
} from './resolve-config.js';
import { parserRescueSnippet, pluginNamespace } from './snippet.js';
import { TESTED_ESLINT } from './versions.js';

const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'];
const TS_PARSER = '@typescript-eslint/parser';

export class ScanError extends Error {
  constructor(message: string, readonly hint?: string) {
    super(message);
    this.name = 'ScanError';
  }
}

export interface ScanOptions {
  dir: string;
  /** The ESLint 10 release to measure against. */
  eslintVersion?: string;
  /** Package names to measure instead of reading them out of the config. */
  plugins?: string[];
  maxFiles?: number;
  concurrency?: number;
  cache?: boolean;
  onLog?: (message: string) => void;
}

export interface ScanResult {
  matrix: Matrix;
  plugins: string[];
  unknown: string[];
  unknownReasons: Record<string, string>;
  /** Plugins measured at the version a shared config installed, keyed by package. */
  via: Record<string, SharedConfigSource>;
  /** Parsers a shared config sets, which the scan did not measure. */
  parsers: string[];
  /** Custom parsers executed and classified against ESLint 9 and ESLint 10. */
  parserResults: ParserScanResult[];
  projectDir: string;
  configPath: string;
  files: number;
  baseline: string;
  notes: string[];
}

/**
 * The peers a plugin needs to behave like it does in the caller's repo: react
 * for eslint-plugin-react, typescript for the typed rules. Installed versions
 * win over declared ranges, because the point of `scan` is the caller's tree.
 */
async function peerSpecs(
  installed: InstalledPackage,
  fromDir: string,
  lockfile: Lockfile | null
): Promise<string[]> {
  const specs: string[] = [];
  for (const [peer, range] of Object.entries(installed.peerDependencies)) {
    if (peer === 'eslint') continue;
    const here = await resolveInstalled(peer, fromDir, lockfile);
    if (here) specs.push(`${peer}@${here.version}`);
    else if (!installed.optionalPeers.has(peer)) specs.push(`${peer}@${range}`);
  }
  return specs;
}

function isTsFile(file: string): boolean {
  return TS_EXTENSIONS.some((ext) => file.endsWith(ext));
}

interface Confirmed {
  result: PluginRunResult;
  note?: string;
}

function ruleIds(result: PluginRunResult): Set<string> {
  return new Set(result.crashingRules.map((r) => r.rule));
}

/**
 * A crash that does not reproduce is not an upgrade blocker, so anything that
 * looks like a regression is measured twice and only what both runs agree on is
 * reported. The second run reuses the first one's install.
 */
function agree(name: string, first: PluginRunResult, second: PluginRunResult): Confirmed {
  if (first.status === 'rule-crash' && second.status === 'rule-crash') {
    const alsoSecond = ruleIds(second);
    const stable: CrashingRule[] = first.crashingRules.filter((r) => alsoSecond.has(r.rule));
    const dropped = first.crashingRules.length - stable.length;
    if (stable.length === 0) {
      return {
        result: { ...first, status: 'clean', crashingRules: [] },
        note: `${name}: the first run crashed and the second did not agree on a single rule, so it is reported as clean`,
      };
    }
    return {
      result: { ...first, crashingRules: stable },
      ...(dropped > 0
        ? { note: `${name}: ${dropped} ${dropped === 1 ? 'rule crashed' : 'rules crashed'} on only one of two runs and ${dropped === 1 ? 'was' : 'were'} dropped` }
        : {}),
    };
  }

  if (first.status === second.status) return { result: first };
  if (second.status === 'clean' || first.status === 'clean') {
    return {
      result: second.status === 'clean' ? second : first,
      note: `${name}: crashed on one of two runs and not the other, so it is reported as clean`,
    };
  }
  return { result: first, note: `${name}: failed two different ways on two runs (${first.status}, then ${second.status})` };
}

/** Shared ESLint 9 vs 10 execution and double-check confirmation used by plugins and parsers. */
async function measurePair(
  label: string,
  planFor: (eslintVersion: string) => ProbePlan,
  baseline: string,
  target: string,
  probeOptions: ProbeOptions
): Promise<{ onNine: PluginRunResult; onTen: PluginRunResult; localNotes: string[] }> {
  probeOptions.onLog?.(`${label}: measuring on eslint ${baseline} and ${target}`);
  const onNine = await probe(planFor(baseline), probeOptions);
  let onTen = await probe(planFor(target), probeOptions);
  const localNotes: string[] = [];

  if (regressionOnTen(onNine, onTen) !== null) {
    const confirmed = agree(label, onTen, await probe(planFor(target), probeOptions));
    onTen = confirmed.result;
    if (confirmed.note) localNotes.push(confirmed.note);
  }
  return { onNine, onTen, localNotes };
}

/** Extracts any non-default file extensions referenced by a parser block's `files` globs (e.g. `.vue`, `.svelte`). */
function extraExtensionsFromGlobs(patterns: readonly string[]): string[] {
  const known = new Set<string>(LINTABLE_EXTENSIONS);
  const extra = new Set<string>();
  for (const pattern of patterns) {
    const brace = /\.(\{([^}]+)\})$/.exec(pattern);
    if (brace) {
      for (const ext of brace[2]!.split(',')) {
        const cleaned = `.${ext.trim()}`;
        if (/^\.[A-Za-z0-9_-]+$/.test(cleaned) && !known.has(cleaned)) extra.add(cleaned);
      }
      continue;
    }
    const single = /(\.[A-Za-z0-9_-]+)$/.exec(pattern);
    if (single && !known.has(single[1]!)) extra.add(single[1]!);
  }
  return [...extra];
}

async function filesForParser(
  projectDir: string,
  collected: { files: readonly string[]; skipped: number },
  ignores: readonly string[],
  parserTarget: ResolvedParser,
  parserBlocks: readonly ParserBlock[] | undefined,
  maxFiles: number
): Promise<string[]> {
  const parserFiles = parserTarget.files;
  const extraExts = extraExtensionsFromGlobs(parserFiles);
  // Walk unbounded before filtering so a large repo with >maxFiles JS/TS files
  // does not starve a custom parser targeting `.mjs`, `.vue`, or `.svelte` files.
  const needsFullWalk = extraExts.length > 0 || (collected.skipped > 0 && (parserFiles.length > 0 || Boolean(parserBlocks?.length)));
  const pool = needsFullWalk
    ? (await collectFiles(projectDir, { ignores, max: Infinity, extensions: [...LINTABLE_EXTENSIONS, ...extraExts] })).files
    : collected.files;

  const blockMatchers = (parserBlocks ?? []).map((block) => ({
    specifier: block.specifier,
    matchers: block.files.length > 0 ? block.files.map(globToRegExp) : null,
  }));

  const targetMatchers = parserFiles.length > 0 ? parserFiles.map(globToRegExp) : null;
  const matched = pool.filter((file) => {
    const posix = file.split(sep).join('/');
    if (blockMatchers.length > 0) {
      // ESLint flat config applies last-matching-block-wins precedence.
      let winner: string | null = null;
      for (const block of blockMatchers) {
        if (block.matchers === null || block.matchers.some((rx) => rx.test(posix))) {
          winner = block.specifier;
        }
      }
      return winner === parserTarget.specifier;
    }
    return targetMatchers === null || targetMatchers.some((rx) => rx.test(posix));
  });
  return matched.slice(0, maxFiles);
}

export async function scan(options: ScanOptions): Promise<ScanResult> {
  const target = options.eslintVersion ?? TESTED_ESLINT.v10;
  const maxFiles = options.maxFiles ?? 200;
  const named = [...new Set(options.plugins ?? [])].sort();

  // Ahead of resolveConfig, which imports the config: without an install that
  // fails on the first plugin import, and "cannot find package" is a worse
  // answer to "why did the scan stop" than naming the missing install.
  const found = findConfigFile(options.dir);
  const rootDir = found ? dirname(found) : resolve(options.dir);
  if ((found || named.length > 0) && !hasNodeModules(rootDir)) {
    throw new ScanError(
      `no node_modules under ${displayPath(rootDir)}, so there are no installed plugin versions to measure`,
      'Run your package manager\'s install first. `scan` reports on the versions this repo actually has; it will not fall back to whatever npm publishes as latest.'
    );
  }

  // --plugins is the way past a config this tool cannot read: a function export,
  // a TypeScript config Node will not strip. The files and the installed versions
  // are still the caller's, only the config's ignores and settings are lost.
  const resolved: ResolvedConfig =
    named.length > 0
      ? {
          configPath: '(--plugins)',
          projectDir: rootDir,
          plugins: named,
          unknown: [],
          keys: {},
          ignores: [],
          settings: {},
          via: {},
          unknownReasons: {},
          notes: [],
          parsers: [],
          parserTargets: [],
        }
      : await resolveConfig(options.dir);
  const { projectDir, configPath } = resolved;

  const lockfile = await readLockfile(projectDir);
  const eslintHere = await resolveInstalled('eslint', projectDir, lockfile);
  const baseline = eslintHere?.version.startsWith('9.') ? eslintHere.version : TESTED_ESLINT.v9;

  const collected = await collectFiles(projectDir, { ignores: resolved.ignores, max: maxFiles });
  if (collected.files.length === 0) {
    throw new ScanError(
      `found no JavaScript or TypeScript files to lint under ${displayPath(projectDir)}`,
      'Everything matching was ignored by the config, or the sources live elsewhere. Point scan at the directory holding them.'
    );
  }

  const notes: string[] = [];
  if (named.length > 0 && found) {
    notes.push(`--plugins skipped ${displayPath(found)}, so its ignores and settings were not applied`);
  }
  if (collected.skipped > 0) {
    notes.push(`${collected.skipped} more files matched and were not scanned (raise --max-files to include them)`);
  }

  // The probe parses every file with this parser, so a repo with no .ts in it
  // still wants it installed: typescript-eslint's rules crash under espree for
  // a reason no ESLint 10 upgrade would hit.
  const typescriptFiles = collected.files.some(isTsFile);
  // A plugin a shared config installed is measured at the version that config
  // got, which under pnpm or a nested install is not whatever the root resolves.
  // The parser is the one installed beside the typescript-eslint plugin.
  const fromDir = (name: string): string => resolved.via[name]?.dir ?? projectDir;
  const parserDir = fromDir('@typescript-eslint/eslint-plugin');
  const parser = await resolveInstalled(TS_PARSER, parserDir, lockfile);
  const typescript = parser ? await resolveInstalled('typescript', parserDir, lockfile) : null;
  if (typescriptFiles && !parser) {
    notes.push(`no ${TS_PARSER} installed, so the TypeScript files here were skipped`);
  }

  const workspaces = await readWorkspaces(projectDir);
  if (workspaces.length > 0) {
    notes.push(
      `${displayPath(projectDir)} is a workspace root (${workspaces.join(', ')}); scan measures the config here only and does not walk into the packages`
    );
  }

  const deps = named.length > 0 ? {} : await readDependencies(projectDir);
  // typescript-eslint is plugin-shaped by name, and it is in use whenever a plugin arrived through it.
  const viaConfigs = new Set(Object.values(resolved.via).flatMap((source) => (source.through ? [source.config, source.through] : [source.config])));
  const unreferenced = Object.keys(deps)
    .filter((name) => looksLikePluginPackage(name) && !resolved.plugins.includes(name) && !viaConfigs.has(name))
    .sort();
  if (unreferenced.length > 0) {
    notes.push(`installed but not used by ${displayPath(configPath)}, so not scanned: ${unreferenced.join(', ')}`);
  }
  notes.push(...resolved.notes);

  const probeOptions: ProbeOptions = { cache: options.cache ?? true, onLog: options.onLog };
  if (probeOptions.cache) {
    const pruned = await pruneEnvs();
    if (pruned > 0) options.onLog?.(`removed ${pruned} cached installs older than 14 days`);
  }
  const measured: string[] = [];
  const rows: PluginRow[] = [];

  const specs = await Promise.all(
    resolved.plugins.map(async (name) => ({ name, installed: await resolveInstalled(name, fromDir(name), lockfile) }))
  );

  for (const { name, installed } of specs) {
    if (!installed) {
      notes.push(`${name} is used by the config but has no installed version here, so it was not scanned`);
    } else if (installed.source === 'lockfile') {
      notes.push(`${name} was read from ${lockfile ? displayPath(lockfile.path) : 'the lockfile'}, not from node_modules`);
    }
  }

  const runnable = specs.filter((s): s is { name: string; installed: InstalledPackage } => s.installed !== null);

  const results = await mapWithConcurrency(runnable, options.concurrency ?? 3, async ({ name, installed }) => {
    const peers = await peerSpecs(installed, fromDir(name), lockfile);
    const planFor = (eslintVersion: string): ProbePlan => ({
      deps: [
        `eslint@${eslintVersion}`,
        `${name}@${installed.version}`,
        ...peers,
        ...(parser ? [`${TS_PARSER}@${parser.version}`] : []),
        ...(typescript ? [`typescript@${typescript.version}`] : []),
      ],
      specifier: name,
      namespace: pluginNamespace(name),
      settings: resolved.settings,
      parserSpecifier: parser ? TS_PARSER : null,
      cwd: projectDir,
      files: collected.files,
      recordFiles: true,
      recordRuleOutputs: true,
    });

    const { onNine: rawNine, onTen: rawTen, localNotes } = await measurePair(
      `${name}@${installed.version}`,
      planFor,
      baseline,
      target,
      probeOptions
    );

    // Before the rescue pass, so a plugin this environment measured wrong never
    // reads as BLOCKED and never spends an install being rescued.
    const partitioned = partitionHarness(rawNine, rawTen, { plugin: name, recordFiles: true });
    const onNine = partitioned.onNine!;
    const onTen = applySilentDrift(onNine, partitioned.onTen, {
      baselineVersion: baseline,
      targetVersion: target,
    });

    const row: PluginRow = {
      name,
      version: installed.version,
      declaredPeerRange: installed.peerEslintRange,
      weeklyDownloads: 0,
      results: { [baseline]: onNine, [target]: onTen },
    };
    const rescue = await rescuePass(
      row.results,
      { v9: baseline, v10: target },
      () => planFor(target),
      probeOptions,
      { pluginName: name, pluginVersion: installed.version }
    );
    if (rescue) row.rescue = rescue;
    return { row, localNotes };
  });

  for (const { row, localNotes } of results) {
    rows.push(row);
    measured.push(row.name);
    notes.push(...localNotes);
  }

  // --- custom parser execution & closed-loop addGlobals rescue --------------
  const parserRuns = await mapWithConcurrency(
    resolved.parserTargets,
    options.concurrency ?? 3,
    async (parserTarget: ResolvedParser): Promise<{ result: ParserScanResult | null; localNotes: string[] }> => {
      const localNotes: string[] = [];
      const matchingFiles = await filesForParser(
        projectDir,
        collected,
        resolved.ignores,
        parserTarget,
        resolved.parserBlocks,
        maxFiles
      );
      if (matchingFiles.length === 0) {
        localNotes.push(`${parserTarget.name} matched no files in this repo, so it was not scanned`);
        return { result: null, localNotes };
      }

      let version: string | null = null;
      let parserDeps: string[] = [];
      if (!parserTarget.specifier.startsWith('file:')) {
        const pkgName = packageRoot(parserTarget.specifier);
        const installed = await resolveInstalled(pkgName, parserTarget.resolveFromDir, lockfile);
        if (!installed) {
          localNotes.push(`${parserTarget.name} is configured as a parser but has no installed version here, so it was not scanned`);
          return { result: null, localNotes };
        }
        version = installed.version;
        const peers = await peerSpecs(installed, parserTarget.resolveFromDir, lockfile);
        // eslint-config-next/parser imports next/dist/compiled/babel/eslint-parser
        // without declaring `next` in peerDependencies.
        if (pkgName === 'eslint-config-next') {
          const nextPkg =
            (await resolveInstalled('next', parserTarget.resolveFromDir, lockfile)) ??
            (await resolveInstalled('next', projectDir, lockfile));
          if (nextPkg && !peers.some((spec) => spec.startsWith('next@'))) {
            peers.push(`next@${nextPkg.version}`);
          }
        }
        parserDeps = [`${pkgName}@${installed.version}`, ...peers];
      }

      const planFor = (eslintVersion: string): ProbePlan => ({
        mode: 'parser',
        deps: [`eslint@${eslintVersion}`, ...parserDeps],
        specifier: parserTarget.specifier,
        namespace: 'parser',
        settings: resolved.settings,
        ...(parserTarget.parserOptions ? { parserOptions: parserTarget.parserOptions } : {}),
        cwd: projectDir,
        files: matchingFiles,
        recordFiles: true,
        recordRuleOutputs: true,
      });

      const runLabel = version ? `${parserTarget.name}@${version}` : parserTarget.name;
      const measuredPair = await measurePair(runLabel, planFor, baseline, target, probeOptions);
      localNotes.push(...measuredPair.localNotes);

      const onNine = measuredPair.onNine;
      // ESLint wraps exceptions thrown inside `parseForESLint` into fatal
      // `Parsing error:` messages (`parseErrors`). If ESLint 10 introduces new
      // parse errors compared to ESLint 9, promote that to a parser crash so it
      // is classified BLOCKED instead of silently passing as CLEAN.
      let rawTen = measuredPair.onTen;
      const nineParseErrors = onNine.parseErrors ?? 0;
      const tenParseErrors = rawTen.parseErrors ?? 0;
      if (rawTen.status === 'clean' && tenParseErrors > nineParseErrors) {
        rawTen = {
          ...rawTen,
          status: 'rule-crash',
          crashingRules: [
            {
              rule: 'parser',
              message: rawTen.detail ?? `${tenParseErrors - nineParseErrors} new parse failure(s) on ${target}`,
            },
          ],
        };
      }
      // Only flag SILENT_DRIFT when the parser ran without throwing; a crashing
      // parser aborts before `no-undef` runs and is a loud crash, not silent drift.
      const onTen =
        rawTen.status === 'clean'
          ? applySilentDrift(onNine, rawTen, {
              baselineVersion: baseline,
              targetVersion: target,
            })
          : rawTen;
      const pairResults = { [baseline]: onNine, [target]: onTen };
      const rescue = await rescuePass(
        pairResults,
        { v9: baseline, v10: target },
        () => planFor(target),
        probeOptions,
        { pluginName: parserTarget.name, pluginVersion: version }
      );

      const versions = { v9: baseline, v10: target };
      const verdict = parserVerdictFor(onNine, onTen, rescue, versions);
      const reason = describeParserVerdict(verdict, onTen, rescue, versions);
      const snippet =
        verdict === 'rescuable' && rescue?.artifact ? parserRescueSnippet(parserTarget, rescue.artifact) : undefined;
      const via = parserTarget.via
        ? { config: parserTarget.via.config, configVersion: parserTarget.via.configVersion }
        : undefined;

      return {
        result: {
          name: parserTarget.name,
          specifier: parserTarget.specifier,
          version,
          files: parserTarget.files,
          lintedFiles: onTen.lintedFiles ?? matchingFiles.length,
          ...(via ? { via } : {}),
          verdict,
          reason,
          results: pairResults,
          ...(rescue ? { rescue } : {}),
          ...(snippet ? { snippet } : {}),
        },
        localNotes,
      };
    }
  );

  const parserResults: ParserScanResult[] = [];
  for (const { result: parserResult, localNotes } of parserRuns) {
    if (parserResult) parserResults.push(parserResult);
    notes.push(...localNotes);
  }
  parserResults.sort((a, b) => a.name.localeCompare(b.name));

  // Parsers we resolved and processed (whether measured or skipped with their
  // own note) are no longer "unmeasured because scan ignores parsers".
  const handledParserNames = new Set(resolved.parserTargets.map((p) => p.name));
  const unmeasuredParsers = resolved.parsers.filter((p) => !handledParserNames.has(p));
  const filteredNotes = notes.filter(
    (note) =>
      ![...handledParserNames].some(
        (name) => note.includes(`(${name})`) && note.includes('measures plugins, not parsers')
      )
  );

  return {
    matrix: {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      eslintVersions: { v9: baseline, v10: target },
      plugins: rows,
    },
    plugins: measured.sort(),
    unknown: resolved.unknown,
    unknownReasons: resolved.unknownReasons,
    via: resolved.via,
    parsers: unmeasuredParsers,
    parserResults,
    projectDir,
    configPath,
    files: collected.files.length,
    baseline,
    notes: filteredNotes,
  };
}
