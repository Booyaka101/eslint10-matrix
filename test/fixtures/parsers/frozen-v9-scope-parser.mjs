import * as v9Parser from './v9-scope-parser.mjs';

/** Same ESLint 9 ScopeManager shape without addGlobals, but frozen to exercise the Proxy fallback. */
export const meta = { name: 'fixture-frozen-v9-scope-parser', version: '1.0.0' };

export function parseForESLint(code, options = {}) {
  const result = v9Parser.parseForESLint(code, options);
  // Make addGlobals a non-configurable own undefined property on a frozen instance.
  Object.defineProperty(result.scopeManager, 'addGlobals', {
    value: undefined,
    configurable: false,
    writable: false,
  });
  Object.freeze(result.scopeManager);
  Object.freeze(result);
  return result;
}

export default { meta, parseForESLint };
