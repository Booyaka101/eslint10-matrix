import { basename } from 'node:path';
import type {
  CrashCallSite,
  CrashingRule,
  PluginRunResult,
  RescueArtifactKind,
  RescueResult,
  SilentDriftReport,
  VerifiedRescueArtifact,
} from './matrix.js';
import { describeSilentDrift, detectSilentDrift } from './parity.js';
import { regressionOnTen } from './report.js';

export const COMPAT_VERSION = '2.1.1';
export const COMPAT_SPEC = `@eslint/compat@${COMPAT_VERSION}`;

/** Matches ESLint 10's missing ScopeManager#addGlobals(names) parser failure. */
export function isAddGlobalsFailure(message: string): boolean {
  return /\baddGlobals\s+is not a function\b/i.test(message);
}

/** Causes a rule wrapper cannot touch: nothing else is guessed at. */
const NOT_RESCUABLE: ReadonlyArray<readonly [RegExp, string]> = [
  [/cannot find (module|package)|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/i, 'missing dependency'],
  [/unsupported engine|EBADENGINE|requires node/i, 'node engine mismatch'],
  [/failed to load parser|error while loading parser|parsing error/i, 'parser failure'],
];

export type Eligibility =
  | { kind: 'not-blocked' }
  | { kind: 'skip'; reason: string }
  | { kind: 'attempt'; newlyBroken: string[] };

/**
 * Decides whether the rescue pass runs. Clean, safe-to-force and pre-existing
 * breakage never reach it. Everything else does: whether the wrap helps is
 * measured, not predicted from the message text. Reading the message was wrong
 * for eslint-plugin-import, whose "Cannot use 'in' operator to search for
 * 'sourceType' in undefined" does not look like a removed context API and is
 * fixed by fixupPluginRules anyway.
 */
export function rescueEligibility(onNine: PluginRunResult | undefined, onTen: PluginRunResult): Eligibility {
  const newlyBroken = regressionOnTen(onNine, onTen);
  if (newlyBroken === null) return { kind: 'not-blocked' };

  // The reason is a short classification, not prose: the failing message it was
  // derived from is already on the row in results[v10], so echoing it here would
  // only make the field harder to group by.
  if (onTen.status === 'install-fail') {
    return { kind: 'skip', reason: 'install failure, and @eslint/compat wraps rules rather than installs' };
  }

  const messages =
    onTen.status === 'rule-crash'
      ? onTen.crashingRules.filter((r) => newlyBroken.includes(r.rule)).map((r) => r.message)
      : [onTen.detail ?? ''];

  // A plugin that breaks both ways is what PARTIAL-RESCUE is for, so the pass is
  // skipped only when every new failure has a cause a wrapper cannot touch.
  // `scopeManager.addGlobals is not a function` is eligible for parser rescue
  // even when wrapped in a "Parsing error:" message.
  const reasons = messages.map((message) => {
    if (isAddGlobalsFailure(message)) return null;
    const match = NOT_RESCUABLE.find(([pattern]) => pattern.test(message));
    return match?.[1] ?? null;
  });
  const blocking = reasons.find((reason) => reason !== null);
  if (blocking && reasons.every((reason) => reason !== null)) return { kind: 'skip', reason: blocking };

  return { kind: 'attempt', newlyBroken };
}

export function skippedRescue(eslintVersion: string, reason: string): RescueResult {
  return { eslintVersion, compatVersion: COMPAT_VERSION, attempted: false, verdict: 'blocked', skipReason: reason };
}

/**
 * Turns the before/after crash counts into the measured verdict. A rule that
 * already crashed on ESLint 9 stays out of the residual set for the same
 * reason it never made the plugin BLOCKED in the first place.
 *
 * When ESLint 9 baseline rule outputs were recorded, the differential parity
 * oracle also checks the wrapped run so a rescue never trades loud crashes for
 * silent rule drift.
 */
export function deriveRescue(
  onNine: PluginRunResult | undefined,
  onTen: PluginRunResult,
  wrapped: PluginRunResult,
  eslintVersion: string,
  newlyBroken: string[],
  baselineVersion = '9.x'
): RescueResult {
  const base: RescueResult = {
    eslintVersion,
    compatVersion: COMPAT_VERSION,
    attempted: true,
    verdict: 'blocked',
    crashingRulesBefore: onTen.status === 'rule-crash' ? newlyBroken.length : undefined,
  };

  if (wrapped.status === 'install-fail') {
    return { ...base, detail: `rescue probe could not install ${COMPAT_SPEC}: ${wrapped.detail ?? 'unknown'}` };
  }
  if (wrapped.status === 'load-fail') {
    const detail = wrapped.detail ?? 'unknown';
    return {
      ...base,
      fixupFunction: wrapped.fixupFunction,
      detail: detail.startsWith('@eslint/compat failed to load')
        ? detail
        : `still fails to load with @eslint/compat installed: ${detail}`,
    };
  }

  const alreadyBroken = new Set(onNine?.status === 'rule-crash' ? onNine.crashingRules.map((r) => r.rule) : []);
  const residual: CrashingRule[] = wrapped.crashingRules.filter((r) => !alreadyBroken.has(r.rule));
  const preexisting = wrapped.crashingRules.length - residual.length;
  const fixup = {
    fixupFunction: wrapped.fixupFunction ?? 'fixupPluginRules',
    ...(wrapped.fixupConfigKey ? { fixupConfigKey: wrapped.fixupConfigKey } : {}),
    ...(preexisting > 0 ? { preexistingRulesAfter: preexisting } : {}),
  } as const;

  const silentDrift = detectSilentDrift(onNine, wrapped, {
    baselineVersion,
    targetVersion: eslintVersion,
  });
  if (silentDrift) {
    return {
      ...base,
      ...fixup,
      verdict: 'blocked',
      crashingRulesAfter: residual.length,
      ...(residual.length > 0 ? { residualRules: residual } : {}),
      silentDrift,
      detail: `${describeSilentDrift(silentDrift)} (wrap rejected to prevent silent drift)`,
    };
  }

  if (residual.length === 0) {
    return { ...base, ...fixup, verdict: 'rescuable', crashingRulesAfter: 0 };
  }

  // An undefined "before" means the baseline was load-fail: nothing ran at all,
  // so loading with only residual crashes is still an improvement.
  const before = base.crashingRulesBefore;
  if (before === undefined || residual.length < before) {
    return { ...base, ...fixup, verdict: 'partial-rescue', crashingRulesAfter: residual.length, residualRules: residual };
  }

  return {
    ...base,
    ...fixup,
    crashingRulesAfter: residual.length,
    residualRules: residual,
    detail: 'the wrap did not reduce the crash count',
  };
}

// --- Removed-API stack capture -> targeted shim / patch-package rescue -------

interface RemovedApiSpec {
  readonly scope: 'context' | 'sourceCode' | 'scopeManager';
  readonly needsNodeTracking?: boolean;
  /** Rewrites one offending line containing this removed API call, or returns null if unsafe. */
  readonly rewriteLine?: (line: string, receiverPattern: string) => string | null;
  /** Method body injected into the targeted Proxy shim. */
  readonly shimHandler: string;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function rewriteCall(suffixPattern: string, replacement: string): (line: string, receiver: string) => string | null {
  return (line, receiver) => {
    const pattern = new RegExp(`(${receiver})\\.${suffixPattern}`, 'g');
    const updated = line.replace(pattern, replacement);
    return updated === line ? null : updated;
  };
}

const REMOVED_API_CATALOG: Readonly<Record<string, RemovedApiSpec>> = {
  getFilename: {
    scope: 'context',
    rewriteLine: rewriteCall('getFilename\\(\\s*\\)', '$1.filename'),
    shimHandler: '() => context.filename',
  },
  getPhysicalFilename: {
    scope: 'context',
    rewriteLine: rewriteCall('getPhysicalFilename\\(\\s*\\)', '$1.physicalFilename'),
    shimHandler: '() => context.physicalFilename',
  },
  getCwd: {
    scope: 'context',
    rewriteLine: rewriteCall('getCwd\\(\\s*\\)', '$1.cwd'),
    shimHandler: '() => context.cwd',
  },
  getSourceCode: {
    scope: 'context',
    rewriteLine: rewriteCall('getSourceCode\\(\\s*\\)', '$1.sourceCode'),
    shimHandler: '() => wrapSourceCode(context.sourceCode)',
  },
  getDeclaredVariables: {
    scope: 'context',
    rewriteLine: rewriteCall('getDeclaredVariables\\(', '$1.sourceCode.getDeclaredVariables('),
    shimHandler: '(node) => context.sourceCode.getDeclaredVariables(node)',
  },
  getAncestors: {
    scope: 'context',
    needsNodeTracking: true,
    shimHandler: '(node) => context.sourceCode.getAncestors(node ?? currentNode)',
  },
  getScope: {
    scope: 'context',
    needsNodeTracking: true,
    shimHandler: '(node) => context.sourceCode.getScope(node ?? currentNode)',
  },
  markVariableAsUsed: {
    scope: 'context',
    needsNodeTracking: true,
    shimHandler: '(name, node) => context.sourceCode.markVariableAsUsed(name, node ?? currentNode)',
  },
  isSpaceBetweenTokens: {
    scope: 'sourceCode',
    rewriteLine: rewriteCall('isSpaceBetweenTokens\\(', '$1.isSpaceBetween('),
    shimHandler: '(first, second) => sc.isSpaceBetween(first, second)',
  },
  getTokenOrCommentBefore: {
    scope: 'sourceCode',
    rewriteLine: rewriteCall('getTokenOrCommentBefore\\(([^(),]+)\\)', '$1.getTokenBefore($2, { includeComments: true })'),
    shimHandler: '(node, options) => sc.getTokenBefore(node, normalizeTokenOption(options))',
  },
  getTokenOrCommentAfter: {
    scope: 'sourceCode',
    rewriteLine: rewriteCall('getTokenOrCommentAfter\\(([^(),]+)\\)', '$1.getTokenAfter($2, { includeComments: true })'),
    shimHandler: '(node, options) => sc.getTokenAfter(node, normalizeTokenOption(options))',
  },
  addGlobals: {
    scope: 'scopeManager',
    shimHandler: '',
  },
};

const MESSAGE_CALL_PATTERN = /\b([A-Za-z_$][\w$.]*)\.([A-Za-z_$][\w$]*)\s+is not a function/;

export interface RemovedApiTarget {
  rule: string;
  api: string;
  receiver?: string;
  method: string;
  scope: 'context' | 'sourceCode' | 'scopeManager';
  callSite?: CrashCallSite;
}

function parseApiName(raw: string | undefined): { receiver?: string; method: string } | null {
  if (!raw) return null;
  const dot = raw.lastIndexOf('.');
  const method = dot === -1 ? raw : raw.slice(dot + 1);
  if (!(method in REMOVED_API_CATALOG)) return null;
  return { ...(dot !== -1 ? { receiver: raw.slice(0, dot) } : {}), method };
}

/**
 * Extracts supported ESLint 10 removed-API targets from crashing rules and
 * their captured stack frames. Unknown or unsupported crashes are skipped so
 * synthesis only ever targets recognized removed APIs.
 */
export function extractRemovedApiTargets(crashingRules: readonly CrashingRule[]): RemovedApiTarget[] {
  const targets: RemovedApiTarget[] = [];
  for (const crash of crashingRules) {
    let parsed = parseApiName(crash.callSite?.removedApi);
    if (!parsed) {
      const match = MESSAGE_CALL_PATTERN.exec(crash.message);
      if (match) parsed = parseApiName(`${match[1]}.${match[2]}`);
    }
    if (!parsed) continue;
    const spec = REMOVED_API_CATALOG[parsed.method]!;
    targets.push({
      rule: crash.rule,
      api: parsed.receiver ? `${parsed.receiver}.${parsed.method}` : parsed.method,
      ...(parsed.receiver ? { receiver: parsed.receiver } : {}),
      method: parsed.method,
      scope: spec.scope,
      ...(crash.callSite ? { callSite: crash.callSite } : {}),
    });
  }
  return targets;
}

/** Standard `patch-package` filename, replacing `/` in scoped names with `+`. */
export function patchPackageFilename(pluginName: string, version: string): string {
  return `patches/${pluginName.replace(/\//g, '+')}+${version}.patch`;
}

/**
 * Generates a standard `patch-package`-compatible unified diff between two
 * versions of one file, merging overlapping context windows.
 */
export function buildUnifiedDiff(
  packagePath: string,
  original: string,
  updated: string,
  contextLines = 3
): string {
  if (original === updated) return '';
  const origLines = original.replace(/\r\n/g, '\n').split('\n');
  const nextLines = updated.replace(/\r\n/g, '\n').split('\n');
  const maxLen = Math.max(origLines.length, nextLines.length);

  const changed: number[] = [];
  for (let i = 0; i < maxLen; i += 1) {
    if (origLines[i] !== nextLines[i]) changed.push(i);
  }
  if (changed.length === 0) return '';

  const ranges: Array<[number, number]> = [];
  for (const idx of changed) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(maxLen - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) prev[1] = Math.max(prev[1], end);
    else ranges.push([start, end]);
  }

  const normPath = packagePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const out: string[] = [
    `diff --git a/${normPath} b/${normPath}`,
    `--- a/${normPath}`,
    `+++ b/${normPath}`,
  ];

  for (const [start, end] of ranges) {
    const hunkBody: string[] = [];
    let oldCount = 0;
    let newCount = 0;
    for (let i = start; i <= end; i += 1) {
      const oldLine = origLines[i];
      const newLine = nextLines[i];
      if (oldLine === newLine) {
        if (oldLine !== undefined) {
          hunkBody.push(` ${oldLine}`);
          oldCount += 1;
          newCount += 1;
        }
      } else {
        if (oldLine !== undefined) {
          hunkBody.push(`-${oldLine}`);
          oldCount += 1;
        }
        if (newLine !== undefined) {
          hunkBody.push(`+${newLine}`);
          newCount += 1;
        }
      }
    }
    out.push(`@@ -${start + 1},${oldCount} +${start + 1},${newCount} @@`);
    out.push(...hunkBody);
  }

  return `${out.join('\n')}\n`;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Applies a single-file unified diff strictly, throwing on any context or
 * deletion mismatch so closed-loop verification proves the patch itself applies
 * cleanly before running ESLint 10.
 */
export function applyUnifiedPatch(original: string, patchText: string): string {
  const usesCrlf = original.includes('\r\n');
  const origLines = original.replace(/\r\n/g, '\n').split('\n');
  const patchLines = patchText.replace(/\r\n/g, '\n').split('\n');

  const out: string[] = [];
  let cursor = 0;
  let i = 0;
  let appliedHunks = 0;

  while (i < patchLines.length) {
    const header = HUNK_HEADER.exec(patchLines[i]!);
    if (!header) {
      i += 1;
      continue;
    }
    appliedHunks += 1;
    const oldStart = Number(header[1]) - 1;
    if (oldStart < cursor || oldStart > origLines.length) {
      throw new Error(`patch hunk at line ${oldStart + 1} is out of bounds`);
    }
    while (cursor < oldStart) {
      out.push(origLines[cursor]!);
      cursor += 1;
    }
    i += 1;

    while (i < patchLines.length) {
      const line = patchLines[i]!;
      if (line.startsWith('@@ ') || line.startsWith('diff --git ')) break;
      if (line === '' && i === patchLines.length - 1) {
        i += 1;
        break;
      }
      if (line.startsWith('\\ No newline')) {
        i += 1;
        continue;
      }
      const prefix = line[0];
      const payload = line.slice(1);
      if (prefix === ' ') {
        if (origLines[cursor] !== payload) {
          throw new Error(`patch context mismatch at line ${cursor + 1}`);
        }
        out.push(origLines[cursor]!);
        cursor += 1;
      } else if (prefix === '-') {
        if (origLines[cursor] !== payload) {
          throw new Error(`patch deletion mismatch at line ${cursor + 1}`);
        }
        cursor += 1;
      } else if (prefix === '+') {
        out.push(payload);
      } else {
        break;
      }
      i += 1;
    }
  }

  if (appliedHunks === 0) throw new Error('patch contains no valid hunks');
  while (cursor < origLines.length) {
    out.push(origLines[cursor]!);
    cursor += 1;
  }
  const joined = out.join('\n');
  return usesCrlf ? joined.replace(/\n/g, '\r\n') : joined;
}

export interface PatchFileEdit {
  /** Absolute or resolved file path on disk where the crash originated. */
  sourceFile: string;
  /** Package-relative `node_modules/...` path used in the unified diff headers. */
  packagePath: string;
  /** Unified diff for this single file. */
  diff: string;
}

/**
 * Unverified candidate rescue produced from stack capture. Candidates MUST
 * never be emitted directly to callers or written as accepted fixes; they can
 * only be promoted to `VerifiedRescueArtifact` by `verifyRescueCandidate`.
 */
export interface RescueCandidate {
  readonly kind: RescueArtifactKind;
  readonly filename: string;
  readonly content: string;
  readonly apis: string[];
  readonly targetFiles: string[];
  readonly verified: false;
  readonly patchEdits?: readonly PatchFileEdit[];
}

/**
 * Synthesizes an unverified `patch-package` unified diff candidate targeting
 * only the exact offending lines captured from ESLint 10 stack frames.
 */
export async function buildPatchPackageCandidate(
  pluginName: string,
  version: string,
  targets: readonly RemovedApiTarget[],
  readSource: (file: string) => Promise<string | null>
): Promise<RescueCandidate | null> {
  const byFile = new Map<string, RemovedApiTarget[]>();
  for (const target of targets) {
    if (!target.callSite?.file || !target.callSite.line) continue;
    const spec = REMOVED_API_CATALOG[target.method];
    if (!spec?.rewriteLine) continue;
    const list = byFile.get(target.callSite.file) ?? [];
    list.push(target);
    byFile.set(target.callSite.file, list);
  }
  if (byFile.size === 0) return null;

  const edits: PatchFileEdit[] = [];
  const apis = new Set<string>();
  const targetFiles: string[] = [];

  for (const [sourceFile, fileTargets] of byFile) {
    const original = await readSource(sourceFile);
    if (original === null) continue;
    const usesCrlf = original.includes('\r\n');
    const lines = original.replace(/\r\n/g, '\n').split('\n');
    let changed = false;

    for (const target of fileTargets) {
      const idx = target.callSite!.line - 1;
      if (idx < 0 || idx >= lines.length) continue;
      const spec = REMOVED_API_CATALOG[target.method]!;
      const receiverPattern = target.receiver
        ? escapeRegExp(target.receiver)
        : '[A-Za-z_$][\\w$.]*';
      const rewritten =
        spec.rewriteLine!(lines[idx]!, receiverPattern) ??
        spec.rewriteLine!(lines[idx]!, '[A-Za-z_$][\\w$.]*');
      if (rewritten !== null && rewritten !== lines[idx]) {
        lines[idx] = rewritten;
        changed = true;
        apis.add(target.api);
      }
    }

    if (!changed) continue;
    const updated = usesCrlf ? lines.join('\r\n') : lines.join('\n');
    const packagePath =
      fileTargets.find((t) => t.callSite?.packagePath)?.callSite?.packagePath ??
      `node_modules/${pluginName}/${basename(sourceFile)}`;
    const diff = buildUnifiedDiff(packagePath, original, updated);
    if (!diff) continue;
    edits.push({ sourceFile, packagePath, diff });
    targetFiles.push(packagePath);
  }

  if (edits.length === 0) return null;
  return {
    kind: 'patch-package',
    filename: patchPackageFilename(pluginName, version),
    content: edits.map((e) => e.diff).join(''),
    apis: [...apis].sort(),
    targetFiles: [...new Set(targetFiles)].sort(),
    verified: false,
    patchEdits: edits,
  };
}

/**
 * Synthesizes an unverified minimal ESM shim wrapping only the removed ESLint
 * 10 APIs observed in the captured crash stack frames.
 */
export function buildShimCandidate(pluginName: string, targets: readonly RemovedApiTarget[]): RescueCandidate | null {
  const methods = [
    ...new Set(
      targets
        .map((t) => t.method)
        .filter((m) => m in REMOVED_API_CATALOG && REMOVED_API_CATALOG[m]!.scope !== 'scopeManager')
    ),
  ].sort();
  if (methods.length === 0) return null;

  const contextMethods = methods.filter((m) => REMOVED_API_CATALOG[m]!.scope === 'context');
  const sourceCodeMethods = methods.filter((m) => REMOVED_API_CATALOG[m]!.scope === 'sourceCode');
  const needsNodeTracking = contextMethods.some((m) => REMOVED_API_CATALOG[m]!.needsNodeTracking);
  const needsTokenOptionHelper = sourceCodeMethods.some(
    (m) => m === 'getTokenOrCommentBefore' || m === 'getTokenOrCommentAfter'
  );

  const lines: string[] = [
    `// Targeted ESLint 10 compatibility shim for ${pluginName}`,
    `// Covers observed removed APIs: ${methods.join(', ')}`,
    '',
  ];

  if (needsTokenOptionHelper) {
    lines.push(
      'function normalizeTokenOption(options) {',
      '  if (typeof options === "number") return { skip: options, includeComments: true };',
      '  if (typeof options === "function") return { filter: options, includeComments: true };',
      '  return { ...(options ?? {}), includeComments: true };',
      '}',
      ''
    );
  }

  if (sourceCodeMethods.length > 0) {
    lines.push(
      'const sourceCodeCache = new WeakMap();',
      'function wrapSourceCode(sc) {',
      '  if (!sc || typeof sc !== "object") return sc;',
      '  const cached = sourceCodeCache.get(sc);',
      '  if (cached) return cached;',
      '  const shims = {',
      ...sourceCodeMethods.map((m) => `    ${m}: ${REMOVED_API_CATALOG[m]!.shimHandler},`),
      '  };',
      '  // Proxy over Object.create(sc) avoids Proxy invariants on frozen ESLint 10 objects.',
      '  const proxy = new Proxy(Object.create(sc), {',
      '    get(_target, prop) {',
      '      if (typeof prop === "string" && Object.hasOwn(shims, prop) && typeof sc[prop] !== "function") {',
      '        return shims[prop];',
      '      }',
      '      const value = Reflect.get(sc, prop, sc);',
      '      return typeof value === "function" ? value.bind(sc) : value;',
      '    },',
      '  });',
      '  sourceCodeCache.set(sc, proxy);',
      '  return proxy;',
      '}',
      ''
    );
  } else {
    lines.push('function wrapSourceCode(sc) {', '  return sc;', '}', '');
  }

  lines.push('function wrapRule(rule) {', '  if (!rule || typeof rule.create !== "function") return rule;', '  return {', '    ...rule,', '    create(context) {');

  if (needsNodeTracking) {
    lines.push('      let currentNode = null;');
  }

  lines.push(
    '      const contextShims = {',
    ...contextMethods.map((m) => `        ${m}: ${REMOVED_API_CATALOG[m]!.shimHandler},`),
    '      };',
    '      const proxiedContext = new Proxy(Object.create(context), {',
    '        get(_target, prop) {',
    ...(sourceCodeMethods.length > 0 ? ['          if (prop === "sourceCode") return wrapSourceCode(context.sourceCode);'] : []),
    '          if (typeof prop === "string" && Object.hasOwn(contextShims, prop) && typeof context[prop] !== "function") {',
    '            return contextShims[prop];',
    '          }',
    '          const value = Reflect.get(context, prop, context);',
    '          return typeof value === "function" ? value.bind(context) : value;',
    '        },',
    '      });',
    '      const listeners = rule.create(proxiedContext);'
  );

  if (needsNodeTracking) {
    lines.push(
      '      if (!listeners || typeof listeners !== "object") return listeners;',
      '      const wrapped = {};',
      '      for (const [selector, handler] of Object.entries(listeners)) {',
      '        wrapped[selector] = typeof handler === "function" ? function (node, ...rest) {',
      '          const prev = currentNode;',
      '          currentNode = node;',
      '          try { return handler.call(this, node, ...rest); } finally { currentNode = prev; }',
      '        } : handler;',
      '      }',
      '      return wrapped;'
    );
  } else {
    lines.push('      return listeners;');
  }

  lines.push(
    '    },',
    '  };',
    '}',
    '',
    'export function wrapPlugin(plugin) {',
    '  if (!plugin || typeof plugin !== "object" || !plugin.rules) return plugin;',
    '  const rules = Object.fromEntries(Object.entries(plugin.rules).map(([id, rule]) => [id, wrapRule(rule)]));',
    '  return { ...plugin, rules };',
    '}',
    '',
    'export default wrapPlugin;',
    ''
  );

  const safeSlug = pluginName.replace(/^@/, '').replace(/[^a-zA-Z0-9._-]+/g, '-');
  const apis = [...new Set(targets.filter((t) => methods.includes(t.method)).map((t) => t.api))].sort();
  const targetFiles = [
    ...new Set(targets.map((t) => t.callSite?.packagePath ?? t.callSite?.file).filter((v): v is string => Boolean(v))),
  ].sort();

  return {
    kind: 'shim',
    filename: `eslint10-shim-${safeSlug}.mjs`,
    content: lines.join('\n'),
    apis,
    targetFiles,
    verified: false,
  };
}

/**
 * Synthesizes an unverified ESM parser shim implementing `wrapParserForESLint10(parser)`
 * for parsers returning an ESLint 9 `ScopeManager` without `addGlobals(names)`.
 * Follows `eslint-scope` `GlobalScope#__addVariables` semantics and falls back
 * to a `Proxy(Object.create(scopeManager))` when the `ScopeManager` is frozen.
 */
export function buildParserShimCandidate(
  parserName: string,
  targets: readonly RemovedApiTarget[]
): RescueCandidate | null {
  const addGlobalsTargets = targets.filter((t) => t.method === 'addGlobals');
  if (addGlobalsTargets.length === 0) return null;

  const lines: string[] = [
    `// Targeted ESLint 10 parser compatibility shim for ${parserName}`,
    '// Adds ScopeManager#addGlobals(names) per eslint-scope semantics',
    '',
    'function replaceArray(owner, key, next) {',
    '  try {',
    '    owner[key] = next;',
    '  } catch {',
    '    if (Array.isArray(owner[key])) {',
    '      owner[key].length = 0;',
    '      owner[key].push(...next);',
    '    }',
    '  }',
    '}',
    '',
    'function createAddGlobals(scopeManager) {',
    '  return function addGlobals(names) {',
    '    const globalScope = scopeManager.globalScope ?? scopeManager.scopes?.[0];',
    '    if (!globalScope || !globalScope.set || !Array.isArray(globalScope.variables)) return;',
    '    const list = Array.isArray(names) ? names : [];',
    '    for (const name of list) {',
    '      if (typeof globalScope.__defineGeneric === "function") {',
    '        globalScope.__defineGeneric(name, globalScope.set, globalScope.variables, null, null);',
    '      } else if (!globalScope.set.has(name)) {',
    '        const variable = {',
    '          name,',
    '          identifiers: [],',
    '          references: [],',
    '          defs: [],',
    '          tainted: false,',
    '          stack: true,',
    '          scope: globalScope,',
    '        };',
    '        globalScope.set.set(name, variable);',
    '        globalScope.variables.push(variable);',
    '      }',
    '    }',
    '',
    '    const namesSet = new Set(list);',
    '',
    '    if (Array.isArray(globalScope.through)) {',
    '      const remaining = [];',
    '      for (const reference of globalScope.through) {',
    '        const refName = reference?.identifier?.name;',
    '        if (typeof refName === "string" && namesSet.has(refName)) {',
    '          const variable = globalScope.set.get(refName);',
    '          if (variable) {',
    '            reference.resolved = variable;',
    '            if (Array.isArray(variable.references)) variable.references.push(reference);',
    '            continue;',
    '          }',
    '        }',
    '        remaining.push(reference);',
    '      }',
    '      replaceArray(globalScope, "through", remaining);',
    '    }',
    '',
    '    if (globalScope.implicit) {',
    '      if (Array.isArray(globalScope.implicit.variables)) {',
    '        const keptVars = globalScope.implicit.variables.filter((variable) => {',
    '          if (namesSet.has(variable.name)) {',
    '            globalScope.implicit.set?.delete?.(variable.name);',
    '            return false;',
    '          }',
    '          return true;',
    '        });',
    '        replaceArray(globalScope.implicit, "variables", keptVars);',
    '      }',
    '      if (Array.isArray(globalScope.implicit.left)) {',
    '        const keptLeft = globalScope.implicit.left.filter(',
    '          (reference) => !namesSet.has(reference?.identifier?.name)',
    '        );',
    '        replaceArray(globalScope.implicit, "left", keptLeft);',
    '      }',
    '    }',
    '  };',
    '}',
    '',
    'function ensureAddGlobals(scopeManager) {',
    '  if (!scopeManager || typeof scopeManager !== "object") return scopeManager;',
    '  if (typeof scopeManager.addGlobals === "function") return scopeManager;',
    '  const addGlobals = createAddGlobals(scopeManager);',
    '  if (!Object.isFrozen(scopeManager) && Object.isExtensible(scopeManager)) {',
    '    try {',
    '      Object.defineProperty(scopeManager, "addGlobals", {',
    '        value: addGlobals,',
    '        configurable: true,',
    '        writable: true,',
    '        enumerable: false,',
    '      });',
    '      if (typeof scopeManager.addGlobals === "function") return scopeManager;',
    '    } catch {',
    '      // Fall through to Proxy fallback when assignment is disallowed.',
    '    }',
    '  }',
    '  // Proxy over Object.create avoids Proxy invariants on frozen ScopeManager instances.',
    '  return new Proxy(Object.create(scopeManager), {',
    '    get(_target, prop) {',
    '      if (prop === "addGlobals") return addGlobals;',
    '      const value = Reflect.get(scopeManager, prop, scopeManager);',
    '      return typeof value === "function" ? value.bind(scopeManager) : value;',
    '    },',
    '  });',
    '}',
    '',
    'export function wrapParserForESLint10(parser) {',
    '  if (!parser || typeof parser !== "object" || typeof parser.parseForESLint !== "function") {',
    '    return parser;',
    '  }',
    '  const wrapped = Object.assign(Object.create(Object.getPrototypeOf(parser)), parser);',
    '  wrapped.parseForESLint = function parseForESLint(code, options) {',
    '    const result = parser.parseForESLint(code, options);',
    '    if (!result || typeof result !== "object" || !result.scopeManager) return result;',
    '    const scopeManager = ensureAddGlobals(result.scopeManager);',
    '    return scopeManager === result.scopeManager ? result : { ...result, scopeManager };',
    '  };',
    '  return wrapped;',
    '}',
    '',
    'export default wrapParserForESLint10;',
    '',
  ];

  const safeSlug =
    parserName
      .replace(/^@/, '')
      .replace(/^\.+\//, '')
      .replace(/\.[cm]?js$/i, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'parser';
  const apis = [...new Set(addGlobalsTargets.map((t) => t.api))].sort();
  const targetFiles = [
    ...new Set(
      addGlobalsTargets.map((t) => t.callSite?.packagePath ?? t.callSite?.file).filter((v): v is string => Boolean(v))
    ),
  ].sort();

  return {
    kind: 'shim',
    filename: `eslint10-parser-shim-${safeSlug}.mjs`,
    content: lines.join('\n'),
    apis: apis.length > 0 ? apis : ['scopeManager.addGlobals'],
    targetFiles,
    verified: false,
  };
}

export interface VerifyRescueContext {
  baseline: PluginRunResult | undefined;
  baselineVersion: string;
  targetVersion: string;
  /** Optional reader used to dry-run patch-package diffs before executing ESLint 10. */
  readSource?: (file: string) => Promise<string | null>;
}

export type VerificationOutcome =
  | { accepted: true; artifact: VerifiedRescueArtifact; run: PluginRunResult }
  | { accepted: false; reason: string; silentDrift?: SilentDriftReport; run?: PluginRunResult };

/**
 * Mandatory closed-loop verification gate for every synthesized rescue edit.
 *
 * Guardrail: unverified candidates are NEVER accepted or emitted. A candidate
 * becomes a `VerifiedRescueArtifact` only when:
 *   1. The ESLint 9 baseline recorded rule outputs so parity can be verified.
 *   2. For patch-package candidates, every diff hunk applies strictly cleanly.
 *   3. Executing the rescued plugin on ESLint 10 eliminates all new crashes.
 *   4. The differential rule-output parity oracle confirms zero SILENT_DRIFT.
 */
export async function verifyRescueCandidate(
  candidate: RescueCandidate,
  context: VerifyRescueContext,
  execute: (candidate: RescueCandidate) => Promise<PluginRunResult>
): Promise<VerificationOutcome> {
  if (!candidate.content.trim() || candidate.apis.length === 0) {
    return { accepted: false, reason: 'rescue candidate is empty' };
  }

  const { baseline, baselineVersion, targetVersion } = context;
  if (!baseline || baseline.ruleOutputs === undefined) {
    return {
      accepted: false,
      reason: 'ESLint 9 baseline rule outputs were not recorded, so parity cannot be verified',
    };
  }

  if (candidate.kind === 'patch-package' && candidate.patchEdits && context.readSource) {
    for (const edit of candidate.patchEdits) {
      const original = await context.readSource(edit.sourceFile);
      if (original === null) {
        return { accepted: false, reason: `could not read ${edit.packagePath} to verify patch application` };
      }
      try {
        applyUnifiedPatch(original, edit.diff);
      } catch (err) {
        return {
          accepted: false,
          reason: `patch failed to apply cleanly to ${edit.packagePath}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  }

  let run: PluginRunResult;
  try {
    run = await execute(candidate);
  } catch (err) {
    return {
      accepted: false,
      reason: `verification run failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (run.status === 'install-fail' || run.status === 'load-fail' || run.status === 'harness-misconfig') {
    return {
      accepted: false,
      reason: `rescued plugin failed verification with status ${run.status}: ${run.detail ?? 'unknown'}`,
      run,
    };
  }

  if (run.ruleOutputs === undefined) {
    return {
      accepted: false,
      reason: 'verification run did not record rule outputs, so parity against ESLint 9 could not be confirmed',
      run,
    };
  }

  const alreadyBroken = new Set(baseline.status === 'rule-crash' ? baseline.crashingRules.map((r) => r.rule) : []);
  const residual = run.crashingRules.filter((r) => !alreadyBroken.has(r.rule));
  if (residual.length > 0) {
    return {
      accepted: false,
      reason: `rescue left ${residual.length} crashing ${residual.length === 1 ? 'rule' : 'rules'}: ${residual.map((r) => r.rule).join(', ')}`,
      run,
    };
  }

  const silentDrift = detectSilentDrift(baseline, run, {
    baselineVersion,
    targetVersion,
  });
  if (silentDrift) {
    return {
      accepted: false,
      reason: describeSilentDrift(silentDrift),
      silentDrift,
      run,
    };
  }

  const artifact: VerifiedRescueArtifact = {
    kind: candidate.kind,
    filename: candidate.filename,
    content: candidate.content,
    apis: [...candidate.apis],
    targetFiles: [...candidate.targetFiles],
    verified: true,
    baselineEslintVersion: baselineVersion,
    parityChecked: true,
  };

  return { accepted: true, artifact, run };
}
