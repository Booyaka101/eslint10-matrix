import type { PluginRunResult, RuleDrift, RuleMessage, RuleOutputRecord, SilentDriftReport } from './matrix.js';

/** Machine-readable oracle code raised when rule outputs diverge silently without throwing. */
export const SILENT_DRIFT = 'SILENT_DRIFT' as const;

export interface ParityOptions {
  baselineVersion: string;
  targetVersion: string;
  /** Additional rule names to exclude from parity comparison (e.g. known crashing rules). */
  excludeRules?: ReadonlySet<string>;
}

const EMPTY_RECORD: RuleOutputRecord = { count: 0, digest: '', messages: [] };

const UNMEASURED_STATUSES = new Set(['load-fail', 'install-fail', 'harness-misconfig']);

/** Stable identity key for multiset comparison of canonical rule messages. */
export function canonicalMessageKey(msg: RuleMessage): string {
  return `${msg.file}|${msg.line}|${msg.column}|${msg.severity}|${msg.messageId ?? ''}|${msg.message}`;
}

function subtractMessages(source: readonly RuleMessage[], against: readonly RuleMessage[]): RuleMessage[] {
  const counts = new Map<string, number>();
  for (const msg of against) {
    const key = canonicalMessageKey(msg);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const remainder: RuleMessage[] = [];
  for (const msg of source) {
    const key = canonicalMessageKey(msg);
    const remaining = counts.get(key) ?? 0;
    if (remaining > 0) counts.set(key, remaining - 1);
    else remainder.push(msg);
  }
  return remainder;
}

/**
 * Multiset difference between baseline and target message samples. Preserves
 * duplicate counts so a rule emitting two identical diagnostics on ESLint 9 and
 * only one on ESLint 10 reports one missing diagnostic.
 */
export function diffMessageLists(
  baseline: readonly RuleMessage[],
  target: readonly RuleMessage[]
): { missing: RuleMessage[]; unexpected: RuleMessage[] } {
  return {
    missing: subtractMessages(baseline, target),
    unexpected: subtractMessages(target, baseline),
  };
}

function excludedRuleSet(
  baseline: PluginRunResult,
  target: PluginRunResult,
  extra?: ReadonlySet<string>
): Set<string> {
  const excluded = new Set<string>(extra);
  for (const rule of baseline.crashingRules) excluded.add(rule.rule);
  for (const rule of target.crashingRules) excluded.add(rule.rule);
  for (const rule of baseline.configInvalidRules ?? []) excluded.add(rule);
  for (const rule of target.configInvalidRules ?? []) excluded.add(rule);
  return excluded;
}

/**
 * Differential rule-output parity oracle. Compares non-crashing rule outputs
 * between the ESLint 9 baseline and an ESLint 10 or rescued run, returning a
 * SILENT_DRIFT report whenever any rule silently changes its diagnostics
 * without throwing. Returns null when outputs match or parity cannot be
 * evaluated (missing recordings or load/install/harness failures).
 */
export function detectSilentDrift(
  baseline: PluginRunResult | undefined,
  target: PluginRunResult,
  options: ParityOptions
): SilentDriftReport | null {
  if (!baseline || baseline.ruleOutputs === undefined || target.ruleOutputs === undefined) return null;
  if (UNMEASURED_STATUSES.has(baseline.status) || UNMEASURED_STATUSES.has(target.status)) return null;

  const excluded = excludedRuleSet(baseline, target, options.excludeRules);
  const rules = [...new Set([...Object.keys(baseline.ruleOutputs), ...Object.keys(target.ruleOutputs)])].sort();
  const driftedRules: RuleDrift[] = [];

  for (const rule of rules) {
    if (excluded.has(rule)) continue;
    const baseRec = baseline.ruleOutputs[rule] ?? EMPTY_RECORD;
    const targetRec = target.ruleOutputs[rule] ?? EMPTY_RECORD;
    if (baseRec.count === targetRec.count && baseRec.digest === targetRec.digest) continue;

    const { missing, unexpected } = diffMessageLists(baseRec.messages, targetRec.messages);
    driftedRules.push({
      rule,
      baselineCount: baseRec.count,
      targetCount: targetRec.count,
      baselineDigest: baseRec.digest,
      targetDigest: targetRec.digest,
      missing,
      unexpected,
    });
  }

  if (driftedRules.length === 0) return null;
  return {
    code: SILENT_DRIFT,
    baselineVersion: options.baselineVersion,
    targetVersion: options.targetVersion,
    driftedRules,
  };
}

/**
 * Evaluates parity against the ESLint 9 baseline and upgrades a superficially
 * clean ESLint 10 result to `silent-drift` when non-crashing rules diverged.
 * A run that already crashed keeps its `rule-crash` status and carries the
 * `silentDrift` finding alongside it.
 */
export function applySilentDrift(
  baseline: PluginRunResult | undefined,
  target: PluginRunResult,
  options: ParityOptions
): PluginRunResult {
  const silentDrift = detectSilentDrift(baseline, target, options);
  if (!silentDrift) return target;
  return {
    ...target,
    status: target.status === 'clean' ? 'silent-drift' : target.status,
    silentDrift,
  };
}

/** Concise one-line summary for reports and rejection details (no em dashes). */
export function describeSilentDrift(report: SilentDriftReport): string {
  const count = report.driftedRules.length;
  const shown = report.driftedRules
    .slice(0, 3)
    .map((d) => `${d.rule} (${d.baselineCount} -> ${d.targetCount})`)
    .join(', ');
  const rest = count > 3 ? `, +${count - 3} more` : '';
  const noun = count === 1 ? 'rule changed output' : 'rules changed output';
  return `${SILENT_DRIFT} on ${report.targetVersion}: ${count} ${noun} vs ${report.baselineVersion}: ${shown}${rest}`;
}
