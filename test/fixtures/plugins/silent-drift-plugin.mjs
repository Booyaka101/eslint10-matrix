/**
 * Never throws on ESLint 9 or ESLint 10, but silently drops all diagnostics on
 * ESLint 10 because it feature-detects the removed context.getFilename() method.
 */
export default {
  meta: { name: 'eslint-plugin-fixture-silent-drift', version: '1.0.0' },
  rules: {
    'require-jsx-check': {
      meta: { type: 'problem', schema: [] },
      create(context) {
        if (typeof context.getFilename !== 'function') return {};
        const filename = context.getFilename();
        return {
          Program(node) {
            if (filename.endsWith('.jsx')) {
              context.report({ node, message: 'jsx component audited' });
            }
          },
        };
      },
    },
  },
};
