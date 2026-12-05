import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import eslintPluginPrettierRecommended from 'eslint-plugin-prettier/recommended';
import globals from 'globals';

export default [
  // Vendored third-party builds stay byte-identical to their package (design 055); out/, .agent/
  // and tools/ hold generated reports, design reference snippets and one-off mapping files.
  { ignores: ['client/src/vendor/**', 'out/**', '.agent/**', 'tools/**'] },
  js.configs.recommended,
  prettier,
  eslintPluginPrettierRecommended,
  {
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.node,
        ...globals.es2021,
      },
    },
    rules: {
      'no-unused-vars': 'warn',
      'no-console': 'warn',
      'prettier/prettier': [
        'warn',
        {
          endOfLine: 'auto',
        },
      ],
    },
  },
  // How a Pokémon in play is stored is known in one place (design 093): the engine asks
  // pokemon-in-play.mjs (isRoot, isAttached, activeOf, rootsIn, …) and never tests `attachedTo`
  // for null, or as a yes/no, itself. cards.mjs holds the two predicates.
  {
    files: ['shared/engine/**/*.mjs'],
    ignores: ['shared/engine/cards.mjs', 'shared/engine/**/*.test.mjs'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...[
          "UnaryExpression[operator='!'][argument.property.name='attachedTo']",
          "UnaryExpression[operator='!'][argument.expression.property.name='attachedTo']",
          "BinaryExpression[operator=/^[!=]==?$/][left.property.name='attachedTo'][right.raw='null']",
          "BinaryExpression[operator=/^[!=]==?$/][left.expression.property.name='attachedTo'][right.raw='null']",
          "BinaryExpression[operator=/^[!=]==?$/][left.property.name='attachedTo'][right.type='Identifier'][right.name='undefined']",
          "BinaryExpression[operator=/^[!=]==?$/][left.expression.property.name='attachedTo'][right.type='Identifier'][right.name='undefined']",
          "BinaryExpression[operator=/^[!=]==?$/][right.property.name='attachedTo'][left.raw='null']",
          // Used as a yes/no: `if (c.attachedTo)`, `c.attachedTo || …`, `(c) => c.attachedTo && …`, `c.attachedTo ? … : …`.
          "IfStatement > MemberExpression.test[property.name='attachedTo']",
          "IfStatement > ChainExpression.test > MemberExpression[property.name='attachedTo']",
          "ConditionalExpression > MemberExpression.test[property.name='attachedTo']",
          "ConditionalExpression > ChainExpression.test > MemberExpression[property.name='attachedTo']",
          "LogicalExpression[operator=/^(&&|\\|\\|)$/] > MemberExpression[property.name='attachedTo']",
          "LogicalExpression[operator=/^(&&|\\|\\|)$/] > ChainExpression > MemberExpression[property.name='attachedTo']",
          "ArrowFunctionExpression > MemberExpression.body[property.name='attachedTo']",
        ].map((selector) => ({
          selector,
          message: 'Use isRoot / isAttached (or activeOf, rootsIn, …) from shared/engine/pokemon-in-play.mjs.',
        })),
      ],
    },
  },
];
