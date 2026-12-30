import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  copyFileSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import semver from 'semver'
import manifest from '../package.json' with { type: 'json' }
import { packageName } from '../src/shared.ts'

export function planRelease(version: string, expected = version, tags: string[] = []) {
  if (semver.valid(version) !== version || version !== expected) {
    throw new Error(
      `版本必须是与 package.json 一致的 SemVer，当前为 ${version}，输入为 ${expected}。`,
    )
  }
  const channel = semver.prerelease(version) ? 'next' : 'latest'
  for (const tag of tags) {
    const previous = tag.slice(1)
    if (!tag.startsWith('v') || semver.valid(previous) !== previous) continue
    // A future preview must not prevent a stable patch on the current line.
    if (channel === 'latest' && semver.prerelease(previous)) continue
    if (semver.lte(version, previous)) throw new Error(`发布版本必须高于已有标签 ${tag}。`)
  }
  return { version, tag: 'v' + version, channel }
}

interface PackReport {
  name: string
  version: string
  filename: string
  files: { path: string }[]
}

function checkArchive(archive: string) {
  // Keep the consumer outside the repository so undeclared dependencies cannot leak in.
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-wecom-consumer-'))
  try {
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
    execFileSync(
      'npm',
      [
        'install',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--prefer-offline',
        '--no-package-lock',
        resolve(archive),
      ],
      { cwd, stdio: 'inherit' },
    )
    copyFileSync(new URL('./check-package.ts', import.meta.url), join(cwd, 'check-package.ts'))
    execFileSync(process.execPath, ['check-package.ts'], { cwd, stdio: 'inherit' })

    const consumer = join(cwd, 'consumer.mts')
    writeFileSync(
      consumer,
      `
      import { Config, apply, type CommandHandler } from '${packageName}'
      import { apply as applyClient } from '${packageName}/client'
      const handle: CommandHandler = async event => event.reply(event.args)
      export { Config, apply, applyClient, handle }
    `,
    )
    execFileSync(
      'pnpm',
      [
        'exec',
        'tsc',
        '--ignoreConfig',
        '--noEmit',
        '--strict',
        '--module',
        'NodeNext',
        '--target',
        'ES2023',
        '--lib',
        'ES2023,DOM,ESNext.Disposable',
        consumer,
      ],
      { stdio: 'inherit' },
    )
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

function pack() {
  const tags =
    process.env.RELEASE_PUBLISH === 'true'
      ? execFileSync('git', ['tag', '--list', 'v*'], { encoding: 'utf8' }).trim().split('\n')
      : []
  const plan = planRelease(manifest.version, process.env.RELEASE_VERSION, tags)
  if (manifest.name !== packageName || manifest.publishConfig.access !== 'public') {
    throw new Error('包名或发布范围与插件配置不一致。')
  }

  const dir = 'artifacts'
  mkdirSync(dir, { recursive: true })
  const report: PackReport = JSON.parse(
    execFileSync('pnpm', ['pack', '--json', '--pack-destination', dir], { encoding: 'utf8' }),
  )
  const archive = basename(report.filename)
  if (
    report.name !== manifest.name ||
    report.version !== plan.version ||
    archive !== `${manifest.name.slice(1).replace('/', '-')}-${plan.version}.tgz`
  ) {
    throw new Error('打包结果与目标包名或版本不一致。')
  }
  const files = new Set(report.files.map(file => file.path))
  for (const file of [
    manifest.main,
    manifest.types,
    manifest.exports['./client'].default,
    manifest.exports['./client'].types,
    manifest.dsh.bundle.patch,
    // Keep internal modules and their declarations together as the Host is split.
    ...globSync('dist/**/*.{js,d.ts}').map(file => file.replaceAll('\\', '/')),
    'locale/zh.json',
    'locale/en.json',
    'package.json',
    'LICENSE',
    'README.md',
    'CONTRIBUTING.md',
    'docs/architecture.md',
  ]) {
    if (!files.has(file.replace(/^\.\//, ''))) throw new Error(`缺少发布文件 ${file}`)
  }

  const path = join(dir, archive)
  checkArchive(path)
  const bytes = readFileSync(path)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
  writeFileSync(join(dir, archive + '.sha256'), `${sha256}  ${archive}\n`)
  if (process.env.GITHUB_OUTPUT) {
    for (const [key, value] of Object.entries({ ...plan, archive, sha256, integrity })) {
      appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`)
    }
  }
  console.log(
    `${manifest.name}@${plan.version} → ${plan.channel} · ${dir}/${archive}\nSHA-256 ${sha256}`,
  )
}

if (import.meta.main) pack()
