import * as espree from 'espree';
import { analyze } from 'eslint-scope';

/** ESLint 10-compatible custom parser whose ScopeManager already implements addGlobals(names). */
export const meta = { name: 'fixture-v10-scope-parser', version: '1.0.0' };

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
  return { ast, scopeManager };
}

export default { meta, parseForESLint };
