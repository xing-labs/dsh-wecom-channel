import { globSync } from 'node:fs'
import { configDefaults, defineConfig } from 'vitest/config'

const include = ['tests/**/*.test.{ts,tsx}']
// Fail on misplaced tests before narrowing discovery to the type-checked suite.
const misplaced = globSync(configDefaults.include, {
  exclude: [...configDefaults.exclude, 'dist/**', 'coverage/**', 'artifacts/**', ...include],
})
if (misplaced.length) {
  throw new Error(
    `测试用例应放在 tests/ 下并命名为 *.test.ts 或 *.test.tsx。\n${misplaced.join('\n')}`,
  )
}

export default defineConfig({ test: { include } })
