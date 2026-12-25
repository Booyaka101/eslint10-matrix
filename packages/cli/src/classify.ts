import type { CrashCallSite, CrashingRule, FixupFunction, PluginRunResult, RuleOutputRecord } from './matrix.js';

/** Raw shape written by probe/probe.mjs. */
export interface ProbeResult {
  phase:
    | 'input'
    | 'load'
    | 'eslint-load'
    | 'compat-load'
    | 'shim-load'
    | 'collect'
    | 'instantiate'
    | 'lint'
    | 'attribute'
    | 'done'
    | 'probe-internal';
  ok: boolean;
  totalRules: number;
  crashingRules: CrashingRule[];
  configInvalidRules?: CrashingRule[];
  lintedFiles?: number;
  totalMessages?: number;
  parseErrors?: number;
  firstParseError?: string;
  parserLoaded?: boolean;
  fixupFunction?: FixupFunction;
  fixupConfigKey?: string;
  ruleOutputs?: Record<string, RuleOutputRecord>;
  fileDigests?: Record<string, string>;
  error?: { message: string; stack: string; callSite?: CrashCallSite } | null;
}

/** `Error while loading rule 'react/display-name': ...` */
const QUOTED_RULE = /rule\s+['"`]([^'"`]+)['"`]/;

/** A bare `ns/rule` or `@scope/ns/rule` mentioned in a rethrown rule error. */
const RULE_TOKEN = /\b([\w@][\w.-]*(?:\/[\w.-]+)+)\b/;

/** Distinguishes a rule id from a module path, which matches RULE_TOKEN just as well. */
const MODULE_FILE = /\.(?:[cm]?js|[cm]?ts)$/i;

/** Last resort: the plugin's own rule file, named in a stack frame. */
const RULE_FILE_IN_STACK =
  /node_modules[\\/](?:@[^\\/]+[\\/])?eslint-plugin[^\\/]*[\\/](?:.*[\\/])?rules[\\/]([\w-]+)\.[cm]?js/i;

export function ruleIdFromError(message: string, stack = ''): string | null {
  const quoted = QUOTED_RULE.exec(message)?.[1];
  if (quoted) return quoted;

  const token = RULE_TOKEN.exec(message)?.[1];
  if (token && !token.includes('\\') && !MODULE_FILE.test(token)) return token;

  return RULE_FILE_IN_STACK.exec(stack)?.[1] ?? null;
}

function stripNamespace(ruleId: string): string {
  const slash = ruleId.lastIndexOf('/');
  return slash === -1 ? ruleId : ruleId.slice(slash + 1);
}

export function installFail(detail: string): PluginRunResult {
  return { status: 'install-fail', crashingRules: [], totalRules: 0, detail: truncate(detail) };
}

export function loadFail(detail: string, totalRules = 0): PluginRunResult {
  return { status: 'load-fail', crashingRules: [], totalRules, detail: truncate(detail) };
}

function truncate(text: string, max = 400): string {
  const line = String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean).join(' ');
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * What the probe observed about its own environment rather than about the
 * plugin. The harness detectors need all three to tell "this plugin is broken"
 * from "we measured it wrong", so none of them may be dropped here again.
 * Absent fields stay absent: a `false` on every row of the board is noise.
 */
function probeFacts(probe: ProbeResult | null, parserRequested: boolean): Partial<PluginRunResult> {
  // `parserLoaded` is left absent when the probe never reached its parser import,
  // because a probe that died in an earlier phase has nothing to say about the
  // parser and a `false` here would void the whole run on no evidence.
  return {
    ...(parserRequested ? { parserRequested: true } : {}),
    ...(parserRequested && probe?.parserLoaded !== undefined ? { parserLoaded: probe.parserLoaded } : {}),
    ...(probe?.parseErrors ? { parseErrors: probe.parseErrors, lintedFiles: probe.lintedFiles ?? 0 } : {}),
    ...(!probe?.parseErrors && probe?.fileDigests !== undefined && probe.lintedFiles !== undefined
      ? { lintedFiles: probe.lintedFiles }
      : {}),
    ...(probe?.firstParseError ? { detail: probe.firstParseError } : {}),
  };
}

/**
 * Ordinary lint errors are the expected output of enabling every rule, so volume
 * of reports never affects the verdict. Only a failure to load the module and a
 * rule that throws or emits a fatal message count against a plugin.
 */
export function classify(probe: ProbeResult | null, childStderr = '', parserRequested = false): PluginRunResult {
  return { ...classifyStatus(probe, childStderr), ...probeFacts(probe, parserRequested) };
}

function classifyStatus(probe: ProbeResult | null, childStderr: string): PluginRunResult {
  if (!probe) {
    const ruleId = ruleIdFromError(childStderr, childStderr);
    if (ruleId) {
      return {
        status: 'rule-crash',
        crashingRules: [{ rule: stripNamespace(ruleId), message: truncate(firstMeaningfulLine(childStderr), 300) }],
        totalRules: 0,
        detail: 'probe produced no result file',
      };
    }
    return loadFail(firstMeaningfulLine(childStderr) || 'probe produced no result file');
  }

  if (probe.phase === 'load' || probe.phase === 'eslint-load' || probe.phase === 'input' || probe.phase === 'probe-internal') {
    return loadFail(probe.error?.message ?? `probe failed during ${probe.phase}`, probe.totalRules);
  }

  if (probe.phase === 'compat-load') {
    return loadFail(`@eslint/compat failed to load: ${probe.error?.message ?? 'unknown'}`, probe.totalRules);
  }

  if (probe.phase === 'shim-load') {
    return loadFail(`targeted shim failed to load: ${probe.error?.message ?? 'unknown'}`, probe.totalRules);
  }

  if (probe.phase === 'instantiate' || probe.phase === 'collect') {
    const message = probe.error?.message ?? '';
    const ruleId = ruleIdFromError(message, probe.error?.stack ?? '');
    if (ruleId) {
      return {
        status: 'rule-crash',
        crashingRules: [
          {
            rule: stripNamespace(ruleId),
            message: truncate(message, 300),
            ...(probe.error?.callSite ? { callSite: probe.error.callSite } : {}),
          },
        ],
        totalRules: probe.totalRules,
      };
    }
    return loadFail(message || `probe failed during ${probe.phase}`, probe.totalRules);
  }

  if (!probe.ok) {
    return loadFail(probe.error?.message ?? `probe stopped during ${probe.phase}`, probe.totalRules);
  }

  const crashingRules: CrashingRule[] = (probe.crashingRules ?? []).map((entry) => ({
    rule: stripNamespace(entry.rule),
    message: truncate(entry.message, 300),
    ...(entry.file ? { file: entry.file } : {}),
    ...(entry.fileCount && entry.fileCount > 1 ? { fileCount: entry.fileCount } : {}),
    ...(entry.fileCountCapped ? { fileCountCapped: true } : {}),
    ...(entry.callSite ? { callSite: entry.callSite } : {}),
  }));

  const fixup = probe.fixupFunction
    ? { fixupFunction: probe.fixupFunction, ...(probe.fixupConfigKey ? { fixupConfigKey: probe.fixupConfigKey } : {}) }
    : {};
  const invalidRules = (probe.configInvalidRules ?? []).map((entry) => stripNamespace(entry.rule));
  const extras = {
    ...fixup,
    ...(invalidRules.length > 0 ? { configInvalidRules: invalidRules } : {}),
    ...(probe.ruleOutputs !== undefined ? { ruleOutputs: probe.ruleOutputs } : {}),
    ...(probe.fileDigests !== undefined ? { fileDigests: probe.fileDigests } : {}),
  };

  if (crashingRules.length > 0) {
    return { status: 'rule-crash', crashingRules, totalRules: probe.totalRules, ...extras };
  }

  return { status: 'clean', crashingRules: [], totalRules: probe.totalRules, ...extras };
}

function firstMeaningfulLine(text: string): string {
  const lines = String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const interesting = lines.find((l) => /error|cannot|failed|not a function|undefined/i.test(l));
  return truncate(interesting ?? lines[0] ?? '', 300);
}
