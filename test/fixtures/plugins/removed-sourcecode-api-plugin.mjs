/**
 * Uses removed ESLint 10 SourceCode methods (isSpaceBetweenTokens and
 * getTokenOrCommentBefore) that work on ESLint 9 and throw on ESLint 10.
 */
export default {
  meta: { name: 'eslint-plugin-fixture-sourcecode-api', version: '1.0.0' },
  rules: {
    'space-check': {
      meta: { type: 'layout', schema: [] },
      create(context) {
        const sourceCode = context.sourceCode;
        return {
          VariableDeclaration(node) {
            const first = sourceCode.getFirstToken(node);
            const second = sourceCode.getTokenAfter(first);
            if (first && second && sourceCode.isSpaceBetweenTokens(first, second)) {
              context.report({ node, message: 'spaced declaration tokens' });
            }
          },
        };
      },
    },
    'leading-token-check': {
      meta: { type: 'suggestion', schema: [] },
      create(context) {
        const sourceCode = context.sourceCode;
        return {
          ExportNamedDeclaration(node) {
            const before = sourceCode.getTokenOrCommentBefore(node);
            if (before) {
              context.report({ node, message: `preceded by ${before.type}` });
            }
          },
        };
      },
    },
  },
};
