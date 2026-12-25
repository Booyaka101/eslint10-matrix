/**
 * Runs inside a freshly-installed temp directory so that bare specifiers resolve
 * against that directory's own node_modules, while the files it lints are read
 * and reported relative to `cwd`, which is the corpus fixture directory for the
 * nightly board and the caller's own repository for `scan`. Reads
 * probe-input.json, writes probe-result.json, and never throws out of the top
 * level: every failure mode is a recorded phase, because the caller classifies
 * from the file, not the exit code.
 *
 * Its scratch files sit beside this script rather than in the working
 * directory, so the caller can leave the process in the environment root. Some
 * plugins resolve their own toolchain relative to the working directory and
 * hang in a worker thread when it is somewhere else.
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF_FILE = fileURLToPath(import.meta.url);
const HERE = dirname(SELF_FILE);
const INPUT = join(HERE, 'probe-input.json');
const OUTPUT = join(HERE, 'probe-result.json');

/**
 * Rule options fail validation and typed-linting rules refuse to start without
 * `parserOptions.project`. Both are config prerequisites, not compatibility
 * failures, so they must not count as crashes.
 */
const CONFIG_ERROR =
  /Configuration for rule|should NOT have|must NOT have|Value ".*" should be|Unexpected top-level property|Key "rules"|requires? type information|parserOptions\.project|EXPERIMENTAL_useProjectService/i;

const JS_EXTENSIONS = ['.js', '.jsx', '.mjs', '.cjs'];

/** Enough evidence to say how widely a rule breaks without linting every file against it. */
const EVIDENCE_CAP = 25;

/** Bounded sample of messages kept per rule; the digest still hashes every message. */
const OUTPUT_SAMPLE_CAP = 50;

/**
 * Removed ESLint 10 rule-context and SourceCode methods that a stack frame can
 * pinpoint for targeted shim or patch-package synthesis.
 */
const REMOVED_API_NAMES = new Set([
  'getFilename',
  'getPhysicalFilename',
  'getCwd',
  'getSourceCode',
  'getScope',
  'getAncestors',
  'getDeclaredVariables',
  'markVariableAsUsed',
  'getTokenOrCommentBefore',
  'getTokenOrCommentAfter',
  'isSpaceBetweenTokens',
  'getJSDocComment',
  'addGlobals',
]);

const NOT_A_FUNCTION_CALL = /\b([A-Za-z_$][\w$.]*)\.([A-Za-z_$][\w$]*)\s+is not a function/;
const LEGACY_ESLINT_CALL = /\beslint\.LegacyESLint\s+is not a constructor/i;

function normalizeSlashes(filePath) {
  return String(filePath ?? '').replace(/\\/g, '/');
}

function parseStackFrame(line) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed.startsWith('at ')) return null;
  const body = trimmed.slice(3);
  let functionName;
  let location = body;
  const open = body.lastIndexOf(' (');
  if (open !== -1 && body.endsWith(')')) {
    functionName = body.slice(0, open).trim();
    location = body.slice(open + 2, -1);
  }
  const match = /^(.+):(\d+):(\d+)$/.exec(location);
  if (!match) return null;
  let file = match[1];
  const lineNumber = Number(match[2]);
  const column = Number(match[3]);
  if (!Number.isInteger(lineNumber) || !Number.isInteger(column) || lineNumber <= 0) return null;
  if (file.startsWith('file://')) {
    try {
      file = fileURLToPath(file);
    } catch {
      return null;
    }
  }
  return { file, line: lineNumber, column, ...(functionName ? { functionName } : {}) };
}

function isSelfOrNodeFrame(file) {
  const norm = normalizeSlashes(file);
  const selfNorm = normalizeSlashes(SELF_FILE);
  if (!norm || norm === selfNorm || norm.startsWith('node:') || norm.startsWith('internal/')) return true;
  if (norm.includes('<anonymous>')) return true;
  return norm.endsWith('/probe.mjs');
}

function isInternalFrame(file) {
  if (isSelfOrNodeFrame(file)) return true;
  const norm = normalizeSlashes(file);
  return /\/node_modules\/(?:eslint|eslint9|@eslint\/compat)\//.test(norm);
}

function extractPackagePath(file) {
  const norm = normalizeSlashes(file);
  const idx = norm.lastIndexOf('/node_modules/');
  return idx === -1 ? undefined : norm.slice(idx + 1);
}

function detectRemovedApi(message, sourceLine = '') {
  const msg = String(message ?? '');
  if (LEGACY_ESLINT_CALL.test(msg)) return 'eslint.LegacyESLint';
  const callMatch = NOT_A_FUNCTION_CALL.exec(msg);
  if (callMatch) {
    const [, receiver, method] = callMatch;
    return `${receiver}.${method}`;
  }
  for (const name of REMOVED_API_NAMES) {
    if (msg.includes(name) || sourceLine.includes(`.${name}(`)) return name;
  }
  return undefined;
}

async function readSourceLine(filePath, lineNumber, cache) {
  let lines = cache.get(filePath);
  if (lines === undefined) {
    try {
      lines = (await readFile(filePath, 'utf8')).split(/\r?\n/);
    } catch {
      lines = null;
    }
    cache.set(filePath, lines);
  }
  if (!lines || lineNumber < 1 || lineNumber > lines.length) return undefined;
  return lines[lineNumber - 1].trim().slice(0, 240);
}

function isKnownRemovedApi(api) {
  if (!api) return false;
  const dot = api.lastIndexOf('.');
  const method = dot === -1 ? api : api.slice(dot + 1);
  return REMOVED_API_NAMES.has(method);
}

async function extractCallSite(err, specifier, lineCache) {
  const stack = err instanceof Error ? String(err.stack ?? '') : '';
  const message = err instanceof Error ? String(err.message ?? '') : String(err ?? '');
  if (!stack) return undefined;

  const frames = [];
  const fallbackFrames = [];
  for (const rawLine of stack.split('\n')) {
    const parsed = parseStackFrame(rawLine);
    if (!parsed || isSelfOrNodeFrame(parsed.file)) continue;
    fallbackFrames.push(parsed);
    if (!isInternalFrame(parsed.file)) frames.push(parsed);
  }
  // Only fall back to internal ESLint frames for recognized removed APIs (like
  // scopeManager.addGlobals thrown from ESLint's SourceCode.finalize()).
  const pool = frames.length > 0 ? frames : isKnownRemovedApi(detectRemovedApi(message)) ? fallbackFrames : [];
  if (pool.length === 0) return undefined;

  const pkgPrefix = !specifier.startsWith('file:') && !isAbsolute(specifier) ? `node_modules/${specifier}/` : null;
  const chosen =
    (pkgPrefix ? pool.find((f) => normalizeSlashes(f.file).includes(pkgPrefix)) : undefined) ?? pool[0];
  const packagePath = extractPackagePath(chosen.file);
  const sourceLine = await readSourceLine(chosen.file, chosen.line, lineCache);
  const removedApi = detectRemovedApi(message, sourceLine);

  return {
    file: chosen.file,
    ...(packagePath ? { packagePath } : {}),
    line: chosen.line,
    column: chosen.column,
    ...(chosen.functionName ? { functionName: chosen.functionName } : {}),
    ...(removedApi ? { removedApi } : {}),
    ...(sourceLine ? { sourceLine } : {}),
  };
}

function relativeLintFile(baseDir, filePath) {
  const rel = isAbsolute(filePath) ? relative(baseDir, filePath) : filePath;
  return normalizeSlashes(rel);
}

function compareRuleMessages(a, b) {
  return (
    a.file.localeCompare(b.file) ||
    a.line - b.line ||
    a.column - b.column ||
    a.severity - b.severity ||
    (a.messageId ?? '').localeCompare(b.messageId ?? '') ||
    a.message.localeCompare(b.message)
  );
}

function recordRuleMessage(outputsByRule, rule, file, msg) {
  let list = outputsByRule.get(rule);
  if (!list) {
    list = [];
    outputsByRule.set(rule, list);
  }
  const entry = {
    file,
    line: Number(msg.line ?? 0),
    column: Number(msg.column ?? 0),
    severity: Number(msg.severity ?? 0),
    message: String(msg.message ?? ''),
    ...(msg.messageId ? { messageId: String(msg.messageId) } : {}),
  };
  list.push(entry);
  return entry;
}

function hashRuleMessages(messages) {
  const hash = createHash('sha256');
  for (const entry of messages) {
    hash.update(
      `${entry.file}|${entry.line}|${entry.column}|${entry.severity}|${entry.messageId ?? ''}|${entry.message}\n`
    );
  }
  return hash.digest('hex');
}

function finalizeRuleOutputs(outputsByRule) {
  const result = {};
  for (const rule of [...outputsByRule.keys()].sort()) {
    const sorted = [...outputsByRule.get(rule)].sort(compareRuleMessages);
    if (sorted.length === 0) continue;
    result[rule] = {
      count: sorted.length,
      digest: hashRuleMessages(sorted),
      messages: sorted.slice(0, OUTPUT_SAMPLE_CAP),
    };
  }
  return result;
}

function finalizeFileDigests(messagesByFile) {
  const digests = {};
  for (const file of [...messagesByFile.keys()].sort()) {
    const sorted = [...messagesByFile.get(file)].sort(compareRuleMessages);
    digests[file] = hashRuleMessages(sorted);
  }
  return digests;
}

/**
 * Per-rule attribution is rules times files, so a large repo and a plugin with
 * hundreds of rules can outlast the caller's timeout. Stopping early reports
 * fewer rules; being killed reports none at all and reads as a load failure.
 *
 * The budget is the whole process's, not one measure() call's. A rescue probe
 * measures two wrapped candidates, and two fresh budgets plus the lint passes
 * would overrun the six-minute kill this is meant to stay under.
 *
 * It only bounds work that hands the thread back. A rule that blocks it, which
 * is what a plugin resolving its own toolchain in a synchronous worker does,
 * runs no timers and is never interrupted here.
 */
const ATTRIBUTE_BUDGET_MS = 4 * 60_000;
const DEADLINE = Date.now() + ATTRIBUTE_BUDGET_MS;

function errorInfo(err) {
  if (!(err instanceof Error)) return { message: String(err), stack: '' };
  return { message: String(err.message ?? err), stack: String(err.stack ?? '') };
}

function firstLine(text) {
  return String(text ?? '').split('\n')[0].trim().slice(0, 300);
}

/** configs.all is an object in eslintrc-style plugins and an array in flat-config ones. */
function rulesFromConfigsAll(configsAll) {
  if (!configsAll) return [];
  const entries = Array.isArray(configsAll) ? configsAll : [configsAll];
  const ids = [];
  for (const entry of entries) {
    if (entry && typeof entry === 'object' && entry.rules) ids.push(...Object.keys(entry.rules));
  }
  return ids;
}

function collectRuleNames(plugin) {
  const fromAll = rulesFromConfigsAll(plugin.configs?.all);
  const source = fromAll.length > 0 ? fromAll : Object.keys(plugin.rules ?? {});
  // configs.all namespaces ids with the plugin's own prefix; we re-namespace ourselves.
  const bare = source.map((id) => (id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id));
  const known = plugin.rules ? new Set(Object.keys(plugin.rules)) : null;
  const usable = known ? bare.filter((id) => known.has(id)) : bare;
  return [...new Set(usable)];
}

function isPlainJsFile(file) {
  return JS_EXTENSIONS.some((e) => file.endsWith(e));
}

/**
 * A config block matching exactly the extensions in front of us, rather than a
 * fixed list, so a plugin that brings a fixture only its own parser can read
 * gets a block that matches it. Single-extension braces are spelled out because
 * minimatch reads `{ts}` with no comma as the literal characters.
 */
function globFor(files) {
  const extensions = [...new Set(files.map((file) => extname(file).slice(1)).filter(Boolean))].sort();
  if (extensions.length === 0) return '**/*';
  if (extensions.length === 1) return `**/*.${extensions[0]}`;
  return `**/*.{${extensions.join(',')}}`;
}

/**
 * A flat config entry carries plugins as an object map; eslintrc-style configs
 * list plugin names as strings. That difference is the discriminator.
 */
function flatConfigEntries(configs) {
  const out = [];
  for (const [key, value] of Object.entries(configs ?? {})) {
    const entries = Array.isArray(value) ? value : [value];
    const isFlat = entries.some(
      (c) => c && typeof c === 'object' && c.plugins && !Array.isArray(c.plugins)
    );
    if (isFlat) out.push({ key, configs: entries });
  }
  return out;
}

/** Prefers the widest config so the fixupConfigRules path wraps as much as possible. */
function pickFlatConfig(entries) {
  const score = ({ key }) => (/(^|\/)all$/.test(key) ? 2 : /recommended/.test(key) ? 1 : 0);
  return [...entries].sort((a, b) => score(b) - score(a))[0] ?? null;
}

const PARSER_GLOBALS = { console: 'readonly', window: 'readonly', process: 'readonly' };

async function runParserMode(input, result, emit, lineCache) {
  const {
    specifier,
    settings = null,
    parserOptions = null,
    cwd = process.cwd(),
    files = [],
    shimModule = null,
    recordFiles = false,
    recordRuleOutputs = false,
  } = input;
  const baseDir = resolve(cwd);

  let parser;
  try {
    const mod = await import(specifier);
    parser = mod.default ?? mod;
    if (
      parser &&
      typeof parser === 'object' &&
      parser.default &&
      typeof parser.parseForESLint !== 'function' &&
      typeof parser.parse !== 'function'
    ) {
      parser = parser.default;
    }
    if (
      !parser ||
      typeof parser !== 'object' ||
      (typeof parser.parseForESLint !== 'function' && typeof parser.parse !== 'function')
    ) {
      throw new Error('parser module exports neither "parseForESLint" nor "parse"');
    }
    result.parserLoaded = true;
  } catch (err) {
    result.parserLoaded = false;
    const info = errorInfo(err);
    const callSite = await extractCallSite(err, specifier, lineCache);
    result.error = callSite ? { ...info, callSite } : info;
    await emit();
    return;
  }

  let eslintApi;
  try {
    eslintApi = await import('eslint');
  } catch (err) {
    result.phase = 'eslint-load';
    result.error = errorInfo(err);
    await emit();
    return;
  }
  const { Linter } = eslintApi;

  if (shimModule) {
    try {
      const shimUrl = shimModule.startsWith('file:') ? shimModule : pathToFileURL(resolve(shimModule)).href;
      const shimMod = await import(shimUrl);
      const wrapParser = shimMod.wrapParserForESLint10 ?? shimMod.wrapParser ?? shimMod.default;
      if (typeof wrapParser !== 'function') {
        throw new Error('shim module must export wrapParserForESLint10(parser)');
      }
      parser = wrapParser(parser);
    } catch (err) {
      result.phase = 'shim-load';
      result.error = errorInfo(err);
      await emit();
      return;
    }
  }

  result.totalRules = 1;
  result.phase = 'lint';

  const lintableGlob = globFor(files);
  const parserConfig = [
    {
      files: [lintableGlob],
      languageOptions: {
        parser,
        ecmaVersion: 'latest',
        sourceType: typeof parserOptions?.sourceType === 'string' ? parserOptions.sourceType : 'module',
        parserOptions: {
          ...(parserOptions ?? {}),
          ecmaFeatures: { jsx: true, ...(parserOptions?.ecmaFeatures ?? {}) },
        },
        globals: PARSER_GLOBALS,
      },
      ...(settings ? { settings } : {}),
      rules: { 'no-undef': 'error' },
    },
  ];

  const linter = new Linter({ cwd: baseDir });
  const crashed = new Map();
  const outputsByRule = recordRuleOutputs ? new Map() : null;
  const messagesByFile = recordRuleOutputs ? new Map() : null;

  const noteCrash = (rule, message, file, callSite) => {
    const seen = crashed.get(rule);
    if (seen) {
      seen.files.push(file);
      if (!seen.callSite && callSite) seen.callSite = callSite;
    } else {
      crashed.set(rule, { message, files: [file], callSite });
    }
  };

  for (const file of files) {
    if (Date.now() > DEADLINE) break;
    const seenAddGlobals = crashed.get('addGlobals');
    const seenParserCrash = crashed.get('parser');
    if (
      (seenAddGlobals && (!recordFiles || seenAddGlobals.files.length >= EVIDENCE_CAP)) ||
      (seenParserCrash && (!recordFiles || seenParserCrash.files.length >= EVIDENCE_CAP))
    ) {
      break;
    }

    const absFile = isAbsolute(file) ? file : join(baseDir, file);
    let code;
    try {
      code = await readFile(absFile, 'utf8');
    } catch {
      continue;
    }

    const relFile = relativeLintFile(baseDir, absFile);
    result.lintedFiles += 1;
    if (messagesByFile && !messagesByFile.has(relFile)) messagesByFile.set(relFile, []);

    try {
      const messages = linter.verify(code, parserConfig, absFile);
      result.totalMessages += messages.length;
      for (const msg of messages) {
        if (msg.fatal) {
          if (msg.ruleId) {
            noteCrash(msg.ruleId, firstLine(msg.message), file, undefined);
          } else if (/\baddGlobals\s+is not a function\b/i.test(msg.message)) {
            noteCrash('addGlobals', firstLine(msg.message), file, {
              file: absFile,
              line: Number(msg.line ?? 1),
              column: Number(msg.column ?? 1),
              removedApi: 'scopeManager.addGlobals',
            });
          } else {
            result.parseErrors += 1;
            if (!result.firstParseError) result.firstParseError = firstLine(msg.message);
          }
          continue;
        }
        if (outputsByRule && msg.ruleId) {
          const entry = recordRuleMessage(outputsByRule, msg.ruleId, relFile, msg);
          if (messagesByFile) messagesByFile.get(relFile).push(entry);
        }
      }
    } catch (err) {
      const message = firstLine(err?.message ?? err);
      const callSite = await extractCallSite(err, specifier, lineCache);
      const crashKey = /\baddGlobals\s+is not a function\b/i.test(message) ? 'addGlobals' : 'parser';
      noteCrash(crashKey, message, file, callSite);
    }
  }

  result.crashingRules = [...crashed].map(([rule, { message, files: hitFiles, callSite }]) => ({
    rule,
    message,
    ...(recordFiles
      ? {
          file: hitFiles[0],
          fileCount: hitFiles.length,
          ...(hitFiles.length >= EVIDENCE_CAP ? { fileCountCapped: true } : {}),
        }
      : {}),
    ...(callSite ? { callSite } : {}),
  }));
  if (outputsByRule) result.ruleOutputs = finalizeRuleOutputs(outputsByRule);
  if (messagesByFile) result.fileDigests = finalizeFileDigests(messagesByFile);
  result.phase = 'done';
  result.ok = true;
  await emit();
}

async function main() {
  const result = {
    phase: 'load',
    ok: false,
    totalRules: 0,
    crashingRules: [],
    configInvalidRules: [],
    lintedFiles: 0,
    totalMessages: 0,
    parseErrors: 0,
    error: null,
  };
  const emit = () => writeFile(OUTPUT, JSON.stringify(result, null, 2));

  let input;
  try {
    input = JSON.parse(await readFile(INPUT, 'utf8'));
  } catch (err) {
    result.phase = 'input';
    result.error = errorInfo(err);
    await emit();
    return;
  }

  const {
    mode = 'plugin',
    specifier,
    namespace,
    settings = null,
    parserSpecifier = null,
    cwd = process.cwd(),
    files = [],
    fixup = false,
    shimModule = null,
    recordFiles = false,
    recordRuleOutputs = false,
  } = input;
  const baseDir = resolve(cwd);
  const lineCache = new Map();

  if (mode === 'parser') {
    await runParserMode(input, result, emit, lineCache);
    return;
  }

  // --- load phase -----------------------------------------------------------
  let plugin;
  try {
    const mod = await import(specifier);
    plugin = mod.default ?? mod;
    if (plugin && typeof plugin === 'object' && plugin.default && !plugin.rules && !plugin.configs) {
      plugin = plugin.default; // double-default from transpiled CJS interop
    }
    if (!plugin || typeof plugin !== 'object') {
      throw new Error(`plugin module did not export an object (got ${typeof plugin})`);
    }
    // typescript-eslint and other meta-packages export the plugin beside their
    // configs and parser rather than being one.
    if (!plugin.rules && plugin.plugin?.rules) plugin = plugin.plugin;
    if (!plugin.rules && !plugin.configs) {
      throw new Error('plugin module exports neither "rules" nor "configs"');
    }
  } catch (err) {
    const info = errorInfo(err);
    const callSite = await extractCallSite(err, specifier, lineCache);
    result.error = callSite ? { ...info, callSite } : info;
    await emit();
    return;
  }

  let eslintApi;
  try {
    eslintApi = await import('eslint');
  } catch (err) {
    result.phase = 'eslint-load';
    result.error = errorInfo(err);
    await emit();
    return;
  }
  const { ESLint, Linter } = eslintApi;

  // --- fixup / shim candidates (rescue pass only) ---------------------------
  // Both wrap paths are measured and the cleaner one is recorded. They differ
  // only when the config's plugin object carries rules the top-level `rules` map
  // does not, since fixupConfigRules applies the same fixupRule underneath.
  let candidates = [{ plugin }];
  if (shimModule) {
    try {
      const shimUrl = shimModule.startsWith('file:') ? shimModule : pathToFileURL(resolve(shimModule)).href;
      const shimMod = await import(shimUrl);
      const wrapPlugin = shimMod.wrapPlugin ?? shimMod.default;
      if (typeof wrapPlugin !== 'function') {
        throw new Error('shim module must export wrapPlugin(plugin)');
      }
      candidates = [{ plugin: wrapPlugin(plugin) }];
    } catch (err) {
      result.phase = 'shim-load';
      result.error = errorInfo(err);
      await emit();
      return;
    }
  } else if (fixup) {
    let compat;
    try {
      compat = await import('@eslint/compat');
    } catch (err) {
      result.phase = 'compat-load';
      result.error = errorInfo(err);
      await emit();
      return;
    }
    try {
      candidates = [{ plugin: compat.fixupPluginRules(plugin), fixupFunction: 'fixupPluginRules' }];
      const flat = pickFlatConfig(flatConfigEntries(plugin.configs));
      if (flat) {
        const wrappedConfigs = compat.fixupConfigRules(flat.configs);
        for (const config of wrappedConfigs) {
          const wrapped = Object.values(config?.plugins ?? {}).find((p) => p && typeof p === 'object' && p.rules);
          if (wrapped) {
            candidates.push({ plugin: wrapped, fixupFunction: 'fixupConfigRules', fixupConfigKey: flat.key });
            break;
          }
        }
      }
    } catch (err) {
      result.phase = 'compat-load';
      result.error = errorInfo(err);
      await emit();
      return;
    }
  }

  // --- collect phase --------------------------------------------------------
  result.phase = 'collect';
  let ruleNames;
  try {
    ruleNames = collectRuleNames(plugin);
    result.totalRules = ruleNames.length;
  } catch (err) {
    const info = errorInfo(err);
    const callSite = await extractCallSite(err, specifier, lineCache);
    result.error = callSite ? { ...info, callSite } : info;
    await emit();
    return;
  }

  if (ruleNames.length === 0) {
    result.phase = 'done';
    result.ok = true;
    await emit();
    return;
  }

  // The parser covers every extension, not just the TypeScript ones:
  // typescript-eslint rules read fields espree never produces, and espree on a
  // .js file crashes them for a reason no ESLint 10 upgrade would hit.
  // Absent until the import is attempted, so that `parserLoaded === false` means
  // "asked for one and did not get it" rather than "died before reaching this".
  // The caller voids a whole run on that distinction.
  let parser = null;
  if (parserSpecifier) {
    try {
      const mod = await import(parserSpecifier);
      parser = mod.default ?? mod;
      result.parserLoaded = true;
    } catch {
      parser = null; // TypeScript fixtures get skipped rather than reported as parse noise
      result.parserLoaded = false;
    }
  }

  // TypeScript sources, and any extension a plugin brought its own parser for,
  // are skipped rather than reported as parse noise when no parser loaded.
  const usableFiles = parser ? files : files.filter(isPlainJsFile);

  const rules = Object.fromEntries(ruleNames.map((id) => [`${namespace}/${id}`, 'error']));
  const languageOptions = {
    ...(parser ? { parser } : {}),
    ecmaVersion: 'latest',
    sourceType: 'module',
    parserOptions: { ecmaFeatures: { jsx: true } },
  };
  const lintableGlob = globFor(usableFiles);

  function buildConfig(pluginObject, activeRules) {
    const common = { plugins: { [namespace]: pluginObject }, ...(settings ? { settings } : {}) };
    return [{ ...common, files: [lintableGlob], languageOptions, rules: activeRules }];
  }

  let sources = null;
  async function readSources() {
    if (sources) return sources;
    sources = new Map();
    for (const file of usableFiles) {
      try {
        sources.set(file, await readFile(isAbsolute(file) ? file : join(baseDir, file), 'utf8'));
      } catch {
        /* unreadable fixture: skip */
      }
    }
    return sources;
  }

  /**
   * The full flow for one plugin object: every rule at once, then one rule at a
   * time when that fails. A rule that throws aborts the whole run, so the
   * all-rules pass can only ever name the first casualty; re-linting per rule
   * is the only way to enumerate them.
   */
  async function measure(pluginObject) {
    const outcome = {
      phase: 'instantiate',
      fatal: null,
      crashingRules: [],
      configInvalidRules: [],
      lintedFiles: 0,
      totalMessages: 0,
      parseErrors: 0,
      ...(recordRuleOutputs ? { ruleOutputs: {} } : {}),
    };

    let eslint;
    try {
      eslint = new ESLint({
        cwd: baseDir,
        overrideConfigFile: true,
        overrideConfig: buildConfig(pluginObject, rules),
        errorOnUnmatchedPattern: false,
      });
    } catch (err) {
      const info = errorInfo(err);
      const callSite = await extractCallSite(err, specifier, lineCache);
      outcome.fatal = callSite ? { ...info, callSite } : info;
      return outcome;
    }

    outcome.phase = 'lint';
    let fastPathClean;
    const fastOutputs = recordRuleOutputs ? new Map() : null;
    try {
      const reports = await eslint.lintFiles(usableFiles);
      outcome.lintedFiles = reports.length;
      let fatalWithRule = 0;
      for (const report of reports) {
        outcome.totalMessages += report.messages.length;
        const relFile = fastOutputs ? relativeLintFile(baseDir, report.filePath) : '';
        for (const message of report.messages) {
          if (message.fatal) {
            if (message.ruleId) fatalWithRule += 1;
            else outcome.parseErrors += 1;
            continue;
          }
          if (fastOutputs && message.ruleId) {
            const slash = message.ruleId.lastIndexOf('/');
            const ruleName = slash === -1 ? message.ruleId : message.ruleId.slice(slash + 1);
            recordRuleMessage(fastOutputs, ruleName, relFile, message);
          }
        }
      }
      fastPathClean = fatalWithRule === 0;
    } catch {
      fastPathClean = false; // fall through to per-rule attribution
    }

    if (fastPathClean) {
      if (fastOutputs) outcome.ruleOutputs = finalizeRuleOutputs(fastOutputs);
      outcome.phase = 'done';
      return outcome;
    }

    outcome.phase = 'attribute';
    const linter = new Linter({ cwd: baseDir });
    const crashed = new Map();
    const configInvalid = new Map();
    const attrOutputs = recordRuleOutputs ? new Map() : null;
    let truncated = false;

    const note = (id, message, file, callSite) => {
      if (attrOutputs) attrOutputs.delete(id);
      const seen = crashed.get(id);
      if (seen) {
        seen.files.push(file);
        if (!seen.callSite && callSite) seen.callSite = callSite;
      } else {
        crashed.set(id, { message, files: [file], callSite });
      }
    };

    for (const id of ruleNames) {
      if (Date.now() > DEADLINE) {
        truncated = true;
        break;
      }
      const qualified = `${namespace}/${id}`;
      for (const [file, code] of await readSources()) {
        if (configInvalid.has(id)) break;
        // Without file evidence the first crash is the whole answer; with it the
        // rule keeps going, up to the cap, so the report can say how much of the
        // repo it breaks.
        const seen = crashed.get(id);
        if (seen && (!recordFiles || seen.files.length >= EVIDENCE_CAP)) break;
        const single = buildConfig(pluginObject, { [qualified]: 'error' });
        try {
          const messages = linter.verify(code, single, file);
          const fatal = messages.find((m) => m.fatal && m.ruleId);
          if (fatal) {
            note(id, firstLine(fatal.message), file, undefined);
          } else if (attrOutputs) {
            const relFile = relativeLintFile(baseDir, file);
            for (const msg of messages) {
              if (!msg.fatal && msg.ruleId) recordRuleMessage(attrOutputs, id, relFile, msg);
            }
          }
        } catch (err) {
          const message = firstLine(err?.message ?? err);
          if (CONFIG_ERROR.test(message)) {
            if (attrOutputs) attrOutputs.delete(id);
            configInvalid.set(id, message);
          } else {
            const callSite = await extractCallSite(err, specifier, lineCache);
            note(id, message, file, callSite);
          }
        }
      }
    }

    outcome.crashingRules = [...crashed].map(([rule, { message, files, callSite }]) => ({
      rule,
      message,
      ...(recordFiles
        ? {
            file: files[0],
            fileCount: files.length,
            ...(files.length >= EVIDENCE_CAP ? { fileCountCapped: true } : {}),
          }
        : {}),
      ...(callSite ? { callSite } : {}),
    }));
    outcome.configInvalidRules = [...configInvalid].map(([rule, message]) => ({ rule, message }));
    if (attrOutputs) outcome.ruleOutputs = finalizeRuleOutputs(attrOutputs);
    if (truncated && crashed.size === 0) {
      outcome.fatal = {
        message: `the all-rules pass crashed, but naming the rule ran out of time after ${ATTRIBUTE_BUDGET_MS / 1000}s over ${ruleNames.length} rules and ${usableFiles.length} files`,
        stack: '',
      };
      return outcome;
    }
    outcome.phase = 'done';
    return outcome;
  }

  const badness = (o) => (o.fatal ? Number.MAX_SAFE_INTEGER : o.crashingRules.length);
  let best = null;
  let bestCandidate = null;
  for (const candidate of candidates) {
    // Reporting the first candidate's measurement beats starting a second one
    // with no time left and being killed with nothing written.
    if (best && Date.now() > DEADLINE) break;
    const outcome = await measure(candidate.plugin);
    if (!best || badness(outcome) < badness(best)) {
      best = outcome;
      bestCandidate = candidate;
    }
    if (badness(best) === 0) break;
  }

  result.phase = best.phase;
  result.lintedFiles = best.lintedFiles;
  result.totalMessages = best.totalMessages;
  result.parseErrors = best.parseErrors;
  if (bestCandidate.fixupFunction) {
    result.fixupFunction = bestCandidate.fixupFunction;
    if (bestCandidate.fixupConfigKey) result.fixupConfigKey = bestCandidate.fixupConfigKey;
  }
  if (best.fatal) {
    result.error = best.fatal;
    await emit();
    return;
  }
  result.crashingRules = best.crashingRules;
  result.configInvalidRules = best.configInvalidRules;
  if (recordRuleOutputs) result.ruleOutputs = best.ruleOutputs ?? {};
  result.ok = true;
  await emit();
}

try {
  await main();
} catch (err) {
  await writeFile(
    OUTPUT,
    JSON.stringify({ phase: 'probe-internal', ok: false, totalRules: 0, crashingRules: [], error: errorInfo(err) }, null, 2)
  ).catch(() => {});
  process.exitCode = 1;
}
