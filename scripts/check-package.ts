import assert from 'node:assert/strict'
import { globSync, readFileSync, statSync } from 'node:fs'
import type manifest from '../package.json'

// Run the same checks via package self-reference and from a clean npm consumer.
const name = '@xing-labs/dsh-wecom-channel'
const manifestUrl = new URL(import.meta.resolve(`${name}/package.json`))
const pkg: typeof manifest = JSON.parse(readFileSync(manifestUrl, 'utf8'))
const root = new URL('.', manifestUrl)
assert.equal(pkg.name, name)
assert.equal(pkg.exports['.'].default, pkg.main, 'exports["."].default 必须与 main 一致。')
assert.equal(pkg.exports['.'].types, pkg.types, 'exports["."].types 必须与 types 一致。')
assert.ok(pkg.exports['./client']?.types, '必须导出客户端入口及其类型声明。')

function checkFile(path: string) {
  const url = new URL(path, root)
  assert.ok(statSync(url).isFile(), `${path} 必须指向文件。`)
  return url.href
}

for (const [key, target] of Object.entries(pkg.exports)) {
  const path = typeof target === 'string' ? target : target.default
  if (typeof target !== 'string') {
    assert.match(target.types, /\.d\.ts$/)
    checkFile(target.types)
  }
  if (!key.includes('*')) {
    assert.equal(import.meta.resolve(name + key.slice(1)), checkFile(path))
    continue
  }
  const files = globSync(path, { cwd: root })
  assert.ok(files.length, `导出 ${key} 没有匹配的文件。`)
  const [prefix, suffix] = path.slice(2).split('*')
  for (const file of files) {
    const match = file.replaceAll('\\', '/').slice(prefix.length, file.length - suffix.length)
    assert.equal(import.meta.resolve(name + key.slice(1).replace('*', match)), checkFile(file))
  }
}
for (const locale of ['zh', 'en']) {
  const file = `locale/${locale}.json`
  assert.equal(import.meta.resolve(`${name}/${file}`), checkFile(file))
}
const host = await import(name)
assert.equal(host.name, name)
assert.equal(typeof host.apply, 'function')
assert.equal(typeof host.Config, 'function')
