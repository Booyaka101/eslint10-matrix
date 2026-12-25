import * as espree from 'espree';
import { analyze } from 'eslint-scope';

/**
 * Custom parser with a buggy addGlobals implementation: on ESLint 9, ESLint
 * resolves globals itself so no-undef passes for `console`; on ESLint 10,
 * ESLint delegates to scopeManager.addGlobals(), which here is a no-op,
 * causing silent no-undef drift without throwing.
 */
export const meta = { name: 'fixture-drift-parser', version: '1.0.0' };

export function parseForESLint(code, options = {}) {
  const ast = espree.parse(code, {
    ...options,
    ecmaVersion: 'latest',
    sourceType: options.sourceType ?? 'module',
    ecmaFeatures: { jsx: true, ...(options.ecmaFeatures ?? {}) },
    loc: true,
    range: true,
    comment: true,
    tokens: true,
  });
  const scopeManager = analyze(ast, {
    ecmaVersion: 2024,
    sourceType: options.sourceType ?? 'module',
    fallback: 'iteration',
  });
  // Creates the variable entries so SourceCode.finalize() does not crash,
  // but forgets to resolve `through` references, causing false `no-undef` errors on ESLint 10!
  scopeManager.addGlobals = (names) => {
    const globalScope = scopeManager.scopes[0];
    for (const name of names) {
      if (!globalScope.set.has(name)) {
        const variable = {
          name,
          identifiers: [],
          references: [],
          defs: [],
          tainted: false,
          stack: true,
          scope: globalScope,
        };
        globalScope.set.set(name, variable);
        globalScope.variables.push(variable);
      }
    }
  };
  return { ast, scopeManager };
}

export default { meta, parseForESLint };
