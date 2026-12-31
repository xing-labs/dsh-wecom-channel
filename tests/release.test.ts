import { expect, test } from 'vitest'
import manifest from '../package.json' with { type: 'json' }
import { checkDependencies } from '../scripts/check-dependencies.ts'
import { planRelease } from '../scripts/release.ts'

test('依赖检查同时报告 DSH、宿主依赖与存储 Schema 的版本偏差', () => {
  const project = structuredClone(manifest)
  project.devDependencies['@deepseek-ai/dsh-agent'] = '^' + project.engines.dsh
  project.peerDependencies['@deepseek-ai/cordis'] = '*'
  project.dependencies.zod = '^' + project.dependencies.zod
  expect(() => checkDependencies(project)).toThrow(/dsh-agent.*engines\.dsh.*cordis.*zod/s)
})

test('正式版和预发布版分别使用 latest 和 next，允许在未来预览版之后发布当前稳定版修复', () => {
  const tags = ['v0.1.0', 'v0.2.0-rc.1', 'other']
  expect(planRelease('0.1.1', '0.1.1', tags)).toEqual({
    version: '0.1.1',
    tag: 'v0.1.1',
    channel: 'latest',
  })
  expect(planRelease('0.2.0-rc.2', '0.2.0-rc.2', tags)).toEqual({
    version: '0.2.0-rc.2',
    tag: 'v0.2.0-rc.2',
    channel: 'next',
  })
})

test('拒绝与清单不符的版本、无效版本、重复标签和版本倒退', () => {
  expect(() => planRelease('0.1.0', '0.2.0')).toThrow(/package.json/)
  expect(() => planRelease('v0.1.0')).toThrow(/SemVer/)
  for (const version of ['0.1.0', '0.0.9', '0.1.0-rc.1', '0.2.0-rc.1']) {
    expect(() => planRelease(version, version, ['v0.1.0', 'v0.2.0-rc.1'])).toThrow(/已有标签/)
  }
})
