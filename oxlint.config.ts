import { builtinModules } from 'node:module'
import { defineConfig, type OxlintOverride } from 'oxlint'
import { packageName } from './src/shared.ts'

const implementations = ['channel', 'session', 'dsh', 'storage', 'wecom', 'runtime', 'client']

function otherLayers(layer: string) {
  return [
    '**/../index.ts',
    '**/../index.js',
    ...implementations.filter(name => name !== layer).map(name => `**/${name}/**`),
  ]
}

function restrictLayer(layer: string): OxlintOverride {
  const packages = layer === 'wecom' ? ['@deepseek-ai/**'] : ['@deepseek-ai/**', '@wecom/**']
  return {
    files: [`src/${layer}/**/*.{ts,tsx}`],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [packageName],
          patterns: [
            {
              group: [...otherLayers(layer), ...packages],
              message: '通过 contracts 中的接口协作，由 runtime 组装具体实现。',
            },
          ],
        },
      ],
    },
  }
}

export default defineConfig({
  options: {
    typeAware: true,
    denyWarnings: true,
    reportUnusedDisableDirectives: 'error',
  },
  plugins: ['typescript', 'unicorn', 'oxc', 'import', 'react', 'vitest'],
  categories: { correctness: 'error' },
  rules: {
    'import/no-cycle': 'error',
    'typescript/ban-ts-comment': 'error',
    'typescript/consistent-type-imports': 'error',
    'typescript/no-explicit-any': 'error',
    'typescript/no-misused-promises': 'error',
    'typescript/no-non-null-assertion': 'error',
    'typescript/no-unnecessary-type-assertion': 'error',
  },
  env: { node: true },
  overrides: [
    {
      files: ['**/*.{js,jsx,mjs,cjs}'],
      rules: { 'no-undef': 'error' },
    },
    ...['contracts', 'channel', 'session', 'wecom'].map(restrictLayer),
    {
      files: ['src/client/**/*.{ts,tsx}'],
      env: { browser: true, node: false },
      rules: {
        'react/rules-of-hooks': 'error',
        'no-restricted-imports': [
          'error',
          {
            paths: [packageName, ...builtinModules],
            patterns: [
              { regex: '^node:', message: '设置页无法使用 Node.js 内置模块。' },
              {
                group: ['@wecom/**', ...otherLayers('client')],
                message: '设置页只能使用浏览器 API、客户端模块和共享契约。',
              },
            ],
          },
        ],
      },
    },
  ],
  ignorePatterns: ['dist/**', 'coverage/**'],
})
