import * as espree from 'espree';
import { analyze } from 'eslint-scope';

/** Simulates an ESLint 9 custom parser whose ScopeManager lacks addGlobals(names). */
export const meta = { name: 'fixture-v9-scope-parser', version: '1.0.0' };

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
  const real = analyze(ast, {
    ecmaVersion: 2024,
    sourceType: options.sourceType ?? 'module',
    fallback: 'iteration',
  });
  // Strip addGlobals by copying onto a fresh prototype without addGlobals.
  const proto = Object.create(Object.getPrototypeOf(real));
  Object.defineProperty(proto, 'addGlobals', { value: undefined, configurable: true, writable: true });
  const scopeManager = Object.assign(Object.create(proto), real);
  return { ast, scopeManager };
}

export default { meta, parseForESLint };
