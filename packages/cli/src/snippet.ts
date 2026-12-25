import type { PluginRow, RescueResult, VerifiedRescueArtifact } from './matrix.js';

/**
 * ESLint's own convention: eslint-plugin-x is referenced as `x`,
 * @scope/eslint-plugin as `@scope`, @scope/eslint-plugin-x as `@scope/x`.
 * Duplicated from the runner because the CLI ships standalone;
 * test/rescue.test.ts pins the two against each other.
 */
export function pluginNamespace(packageName: string): string {
  if (packageName.startsWith('@')) {
    const slash = packageName.indexOf('/');
    const scope = packageName.slice(0, slash);
    const rest = packageName.slice(slash + 1);
    if (rest === 'eslint-plugin') return scope;
    if (rest.startsWith('eslint-plugin-')) return `${scope}/${rest.slice('eslint-plugin-'.length)}`;
    return `${scope}/${rest}`;
  }
  return packageName.startsWith('eslint-plugin-')
    ? packageName.slice('eslint-plugin-'.length)
    : packageName;
}

/** `react` needs no quotes as an object key; `jsx-a11y` and `@typescript-eslint` do. */
function objectKey(namespace: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(namespace) ? namespace : `'${namespace}'`;
}

/**
 * Legal as an object key but not as a binding, which is how eslint-plugin-import
 * used to produce `import import from 'eslint-plugin-import'`.
 */
const RESERVED = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else',
  'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'implements', 'import', 'in',
  'instanceof', 'interface', 'let', 'new', 'null', 'package', 'private', 'protected', 'public', 'return', 'static',
  'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
]);

/** `.recommended`, or `['flat/recommended']` for a key that is not an identifier. */
function propertyAccess(key: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `['${key}']`;
}

/** `jsx-a11y` -> jsxA11y, `@typescript-eslint` -> typescriptEslint, `import` -> pluginImport, `./v9-parser.mjs` -> v9Parser. */
export function importBinding(namespace: string): string {
  const cleaned = namespace.replace(/^@/, '').replace(/\.[cm]?js$/i, '');
  const camel = cleaned
    .split(/[^a-zA-Z0-9_$]+/)
    .filter(Boolean)
    .map((part, i) => (i === 0 ? part : part[0]!.toUpperCase() + part.slice(1)))
    .join('');
  if (/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(camel) && !RESERVED.has(camel)) return camel;
  return `plugin${camel.charAt(0).toUpperCase()}${camel.slice(1)}`;
}

/** The rules-off block for rules that still crash wrapped, empty when there are none. */
function rulesOff(rows: { name: string; rescue: RescueResult }[], eslintV10: string): string[] {
  const off = rows.flatMap(({ name, rescue }) =>
    (rescue.residualRules ?? []).map((r) => `      '${pluginNamespace(name)}/${r.rule}': 'off',`)
  );
  return off.length > 0
    ? ['    rules: {', `      // still crash on ESLint ${eslintV10} even wrapped; keep them off`, ...off, '    },']
    : [];
}

/**
 * The copy-pasteable eslint.config.js wiring for a RESCUABLE or PARTIAL-RESCUE
 * plugin, using whichever @eslint/compat function the matrix measured as the
 * one that worked.
 */
export function rescueSnippet(row: Pick<PluginRow, 'name'>, rescue: RescueResult, eslintV10: string): string {
  const namespace = pluginNamespace(row.name);
  const binding = importBinding(namespace);
  const fn = rescue.fixupFunction ?? 'fixupPluginRules';
  const residual = rulesOff([{ name: row.name, rescue }], eslintV10);

  if (fn === 'fixupConfigRules' && rescue.fixupConfigKey) {
    return [
      `import { fixupConfigRules } from '@eslint/compat';`,
      `import ${binding} from '${row.name}';`,
      '',
      'export default [',
    '  // ...the rest of your config',
      `  ...fixupConfigRules(${binding}.configs['${rescue.fixupConfigKey}']),`,
      ...(residual.length > 0 ? ['  {', ...residual, '  },'] : []),
      '];',
      '',
    ].join('\n');
  }

  return [
    `import { fixupPluginRules } from '@eslint/compat';`,
    `import ${binding} from '${row.name}';`,
    '',
    'export default [',
    '  // ...the rest of your config',
    '  {',
    `    plugins: { ${objectKey(namespace)}: fixupPluginRules(${binding}) },`,
    ...residual,
    '  },',
    '];',
    '',
  ].join('\n');
}

/**
 * The wiring for plugins a shared config registers. Flat config refuses a
 * second definition under the same key, so the wrap goes round the config, and
 * one wrap rescues every plugin it brings.
 */
export function sharedConfigSnippet(
  source: { config: string; spread?: 'call' | `configs.${string}` },
  rows: { name: string; rescue: RescueResult }[],
  eslintV10: string
): string {
  const binding = importBinding(source.config);
  const residual = rulesOff(rows, eslintV10);
  const [spread, hint] =
    source.spread === 'call'
      ? [`${binding}({ /* your options */ })`, 'keeping the options you pass it now']
      : source.spread
        ? [`${binding}.configs${propertyAccess(source.spread.slice('configs.'.length))}`, 'and each of its other configs you spread']
        : [binding, 'whichever of its entry points you import'];
  return [
    `import { fixupConfigRules } from '@eslint/compat';`,
    `import ${binding} from '${source.config}';`,
    '',
    'export default [',
    `  // ${source.config} registers its plugins itself: wrap it where you spread it,`,
    `  // ${hint}`,
    `  ...fixupConfigRules(${spread}),`,
    '  // ...the rest of your config',
    ...(residual.length > 0 ? ['  {', ...residual, '  },'] : []),
    '];',
    '',
  ].join('\n');
}

/**
 * Copy-pasteable `eslint.config.js` wrapper snippet for a parser verified clean
 * under `wrapParserForESLint10(parser)`. Embeds the verified helper directly so
 * the block works as a single paste without creating an extra file.
 *
 * For shared-config parsers (`via` present), maps over the shared config array
 * in-place so overlapping parser blocks (like `eslint-config-next`'s
 * `@typescript-eslint/parser` on `.ts`/`.tsx`) and `parserOptions` stay intact.
 */
export function parserRescueSnippet(
  parser: {
    name: string;
    specifier: string;
    files: string[];
    via?: { config: string; spread?: 'call' | `configs.${string}` };
  },
  artifact: VerifiedRescueArtifact
): string {
  const helperBody = artifact.content.replace(/\nexport default wrapParserForESLint10;\s*$/m, '').trimEnd();

  if (parser.via) {
    const configBinding = importBinding(parser.via.config);
    const expr =
      parser.via.spread === 'call'
        ? `${configBinding}({ /* your options */ })`
        : parser.via.spread
          ? `${configBinding}.configs${propertyAccess(parser.via.spread.slice('configs.'.length))}`
          : configBinding;
    return [
      `import ${configBinding} from '${parser.via.config}';`,
      '',
      helperBody,
      '',
      'export default [',
      `  // Wrap ${parser.name} in-place so other parser blocks and parserOptions stay intact`,
      `  ...${expr}.map((block) =>`,
      `    block.languageOptions?.parser?.meta?.name === '${parser.name}'`,
      '      ? {',
      '          ...block,',
      '          languageOptions: {',
      '            ...block.languageOptions,',
      '            parser: wrapParserForESLint10(block.languageOptions.parser),',
      '          },',
      '        }',
      '      : block',
      '  ),',
      '  // ...the rest of your config',
      '];',
      '',
    ].join('\n');
  }

  const binding = importBinding(parser.name);
  const importPath = parser.specifier.startsWith('file:') ? parser.name : parser.specifier;
  const filesLine =
    parser.files.length > 0 ? [`    files: [${parser.files.map((f) => `'${f}'`).join(', ')}],`] : [];
  return [
    `import ${binding} from '${importPath}';`,
    '',
    helperBody,
    '',
    'export default [',
    '  // ...the rest of your config',
    '  {',
    ...filesLine,
    `    languageOptions: { parser: wrapParserForESLint10(${binding}) },`,
    '  },',
    '];',
    '',
  ].join('\n');
}
