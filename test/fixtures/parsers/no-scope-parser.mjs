import * as espree from 'espree';

/** Custom parser returning { ast } without a scopeManager (ESLint builds its own). */
export const meta = { name: 'fixture-no-scope-parser', version: '1.0.0' };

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
  return { ast };
}

export default { meta, parseForESLint };
