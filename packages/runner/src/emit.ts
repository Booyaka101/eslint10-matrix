import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { SCHEMA_VERSION, type Matrix, type PluginRow, type PluginRunResult } from './types.js';

const STATUSES = new Set(['clean', 'rule-crash', 'load-fail', 'install-fail', 'harness-misconfig', 'silent-drift']);
const RESCUE_VERDICTS = new Set(['rescuable', 'partial-rescue', 'blocked']);
const HARNESS_CAUSES = new Set(['missing-peer', 'parser-unavailable', 'ast-shape', 'corpus-unparsed']);
const RESCUE_ARTIFACT_KINDS = new Set(['patch-package', 'shim']);

export function buildMatrix(
  eslintVersions: { v9: string; v10: string },
  rows: PluginRow[],
  generatedAt: string
): Matrix {
  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt,
    eslintVersions,
    plugins: [...rows].sort((a, b) => b.weeklyDownloads - a.weeklyDownloads),
  };
}

/** The one harness cause a single major can reach on its own. */
function voidedByParser(result: PluginRunResult): boolean {
  const rules = result.harness?.rules ?? [];
  return rules.length > 0 && rules.every((rule) => rule.cause === 'parser-unavailable');
}

function harnessProblems(at: string, result: PluginRunResult | undefined): string[] {
  const problems: string[] = [];
  if (result?.status === 'harness-misconfig' && (result.harness?.rules.length ?? 0) === 0) {
    problems.push(`${at}.status is harness-misconfig with no harness.rules to explain it`);
  }
  if (result?.harness === undefined) return problems;
  if (!Array.isArray(result.harness.rules)) return [`${at}.harness.rules must be an array`];
  for (const [j, rule] of result.harness.rules.entries()) {
    const hat = `${at}.harness.rules[${j}]`;
    if (!HARNESS_CAUSES.has(rule?.cause)) problems.push(`${hat}.cause invalid: ${rule?.cause}`);
    for (const field of ['rule', 'message', 'subject', 'detail', 'fix'] as const) {
      if (typeof rule?.[field] !== 'string') problems.push(`${hat}.${field} must be a string`);
    }
  }
  return problems;
}

/**
 * An absent `measuredWith` is fine: nothing installed, so there is nothing to
 * record. An empty one is not, because it claims a measurement it does not have.
 */
function measuredProblems(at: string, result: PluginRunResult | undefined): string[] {
  const env = result?.measuredWith;
  if (env === undefined) return [];
  const mat = `${at}.measuredWith`;
  if (!env || typeof env !== 'object') return [`${mat} must be an object when present`];
  const problems: string[] = [];
  if (typeof env.node !== 'string') problems.push(`${mat}.node must be a string`);
  if (env.npm !== null && typeof env.npm !== 'string') problems.push(`${mat}.npm must be string|null`);
  if (!env.deps || typeof env.deps !== 'object') return [...problems, `${mat}.deps must be an object`];
  if (Object.keys(env.deps).length === 0) problems.push(`${mat}.deps is empty; omit measuredWith instead`);
  for (const [name, version] of Object.entries(env.deps)) {
    if (version !== null && typeof version !== 'string') problems.push(`${mat}.deps['${name}'] must be string|null`);
  }
  return problems;
}

function silentDriftProblems(at: string, drift: PluginRunResult['silentDrift']): string[] {
  if (drift === undefined) return [];
  const dat = `${at}.silentDrift`;
  if (!drift || typeof drift !== 'object') return [`${dat} must be an object when present`];
  const problems: string[] = [];
  if (drift.code !== 'SILENT_DRIFT') problems.push(`${dat}.code must be SILENT_DRIFT`);
  if (typeof drift.baselineVersion !== 'string') problems.push(`${dat}.baselineVersion must be a string`);
  if (typeof drift.targetVersion !== 'string') problems.push(`${dat}.targetVersion must be a string`);
  if (!Array.isArray(drift.driftedRules) || drift.driftedRules.length === 0) {
    problems.push(`${dat}.driftedRules must be a non-empty array`);
  }
  return problems;
}

function artifactProblems(at: string, artifact: NonNullable<PluginRow['rescue']>['artifact']): string[] {
  if (artifact === undefined) return [];
  const aat = `${at}.artifact`;
  if (!artifact || typeof artifact !== 'object') return [`${aat} must be an object when present`];
  const problems: string[] = [];
  if (!RESCUE_ARTIFACT_KINDS.has(artifact.kind)) problems.push(`${aat}.kind invalid: ${artifact.kind}`);
  if (typeof artifact.filename !== 'string' || artifact.filename.length === 0) {
    problems.push(`${aat}.filename must be a non-empty string`);
  }
  if (typeof artifact.content !== 'string' || artifact.content.length === 0) {
    problems.push(`${aat}.content must be a non-empty string`);
  }
  if (artifact.verified !== true) problems.push(`${aat}.verified must be true (unverified artifacts cannot be emitted)`);
  if (artifact.parityChecked !== true) {
    problems.push(`${aat}.parityChecked must be true (baseline parity verification is required)`);
  }
  if (typeof artifact.baselineEslintVersion !== 'string') {
    problems.push(`${aat}.baselineEslintVersion must be a string`);
  }
  return problems;
}

/** Returns a list of human-readable problems; empty means the document is valid. */
export function validateMatrix(value: unknown): string[] {
  const problems: string[] = [];
  const m = value as Partial<Matrix>;

  if (!m || typeof m !== 'object') return ['matrix is not an object'];
  if (m.schemaVersion !== SCHEMA_VERSION) problems.push(`schemaVersion must be ${SCHEMA_VERSION}`);
  if (typeof m.generatedAt !== 'string' || Number.isNaN(Date.parse(m.generatedAt))) {
    problems.push('generatedAt must be an ISO timestamp');
  }
  if (!m.eslintVersions || typeof m.eslintVersions.v9 !== 'string' || typeof m.eslintVersions.v10 !== 'string') {
    problems.push('eslintVersions must be {v9, v10} strings');
  }
  if (!Array.isArray(m.plugins)) return [...problems, 'plugins must be an array'];

  const seen = new Set<string>();
  for (const [i, row] of m.plugins.entries()) {
    const at = `plugins[${i}]`;
    if (!row || typeof row.name !== 'string' || row.name.length === 0) {
      problems.push(`${at}.name must be a non-empty string`);
      continue;
    }
    if (seen.has(row.name)) problems.push(`${at}.name duplicated: ${row.name}`);
    seen.add(row.name);

    if (row.version !== null && typeof row.version !== 'string') problems.push(`${at}.version must be string|null`);
    if (row.declaredPeerRange !== null && typeof row.declaredPeerRange !== 'string') {
      problems.push(`${at}.declaredPeerRange must be string|null`);
    }
    if (typeof row.weeklyDownloads !== 'number') problems.push(`${at}.weeklyDownloads must be a number`);
    if (!row.results || typeof row.results !== 'object') {
      problems.push(`${at}.results must be an object`);
      continue;
    }
    for (const [version, result] of Object.entries(row.results)) {
      const rat = `${at}.results['${version}']`;
      if (!STATUSES.has(result?.status)) problems.push(`${rat}.status invalid: ${result?.status}`);
      if (!Array.isArray(result?.crashingRules)) problems.push(`${rat}.crashingRules must be an array`);
      else {
        for (const [j, rule] of result.crashingRules.entries()) {
          if (typeof rule?.rule !== 'string' || typeof rule?.message !== 'string') {
            problems.push(`${rat}.crashingRules[${j}] must be {rule, message} strings`);
          }
        }
      }
      if (typeof result?.totalRules !== 'number') problems.push(`${rat}.totalRules must be a number`);
      if (result?.status === 'silent-drift' && !result.silentDrift) {
        problems.push(`${rat}.status is silent-drift with no silentDrift report to explain it`);
      }
      problems.push(...silentDriftProblems(rat, result?.silentDrift));
      problems.push(...harnessProblems(rat, result));
      problems.push(...measuredProblems(rat, result));
    }

    // Rule-level attribution needs both majors to agree, so a row attributed that
    // way cannot be a misconfiguration on one major and not the other; anything
    // else means a hand-edited board. The exception is a probe whose parser never
    // loaded, which voids its own major's run without the other one's help, and
    // which is recognisable because every rule it carries names that one cause.
    const ten = m.eslintVersions && row.results[m.eslintVersions.v10];
    const nine = m.eslintVersions && row.results[m.eslintVersions.v9];
    if (ten?.status === 'harness-misconfig' && nine?.status !== 'harness-misconfig' && !voidedByParser(ten)) {
      problems.push(`${at} is harness-misconfig on eslint 10 but ${nine?.status ?? 'untested'} on eslint 9`);
    }

    if (row.rescue !== undefined) {
      const rat = `${at}.rescue`;
      if (!row.rescue || typeof row.rescue !== 'object') {
        problems.push(`${rat} must be an object when present`);
        continue;
      }
      if (!RESCUE_VERDICTS.has(row.rescue.verdict)) problems.push(`${rat}.verdict invalid: ${row.rescue.verdict}`);
      if (typeof row.rescue.attempted !== 'boolean') problems.push(`${rat}.attempted must be a boolean`);
      if (typeof row.rescue.eslintVersion !== 'string') problems.push(`${rat}.eslintVersion must be a string`);
      if (typeof row.rescue.compatVersion !== 'string') problems.push(`${rat}.compatVersion must be a string`);
      if (!row.rescue.attempted && typeof row.rescue.skipReason !== 'string') {
        problems.push(`${rat}.skipReason must explain an unattempted rescue`);
      }
      if (row.rescue.residualRules !== undefined) {
        if (!Array.isArray(row.rescue.residualRules)) problems.push(`${rat}.residualRules must be an array`);
        else {
          for (const [j, rule] of row.rescue.residualRules.entries()) {
            if (typeof rule?.rule !== 'string' || typeof rule?.message !== 'string') {
              problems.push(`${rat}.residualRules[${j}] must be {rule, message} strings`);
            }
          }
        }
      }
      problems.push(...silentDriftProblems(rat, row.rescue.silentDrift));
      problems.push(...artifactProblems(rat, row.rescue.artifact));
    }
  }
  return problems;
}

export async function writeMatrix(path: string, matrix: Matrix): Promise<void> {
  const problems = validateMatrix(matrix);
  if (problems.length > 0) {
    throw new Error(`refusing to write an invalid matrix:\n  - ${problems.join('\n  - ')}`);
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(matrix, null, 2)}\n`, 'utf8');
}
