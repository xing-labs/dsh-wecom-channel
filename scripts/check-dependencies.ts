import { createRequire } from 'node:module'
import semver from 'semver'
import manifest from '../package.json' with { type: 'json' }
import storage from '@deepseek-ai/dsh-storage-domain/package.json' with { type: 'json' }
import zod from 'zod/package.json' with { type: 'json' }

type Versions = Record<string, string>

export function checkDependencies(project: {
  engines: { dsh: string }
  dependencies: Versions
  devDependencies: Versions
  peerDependencies: Versions
}) {
  const { engines, dependencies, devDependencies, peerDependencies } = project
  const errors: string[] = []
  if (semver.valid(engines.dsh) !== engines.dsh) errors.push('engines.dsh 必须指定确切版本。')

  for (const group of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
    for (const [name, version] of Object.entries(project[group])) {
      if (name.startsWith('@deepseek-ai/dsh-') && version !== engines.dsh) {
        errors.push(
          `${group} 中的 ${name} 为 ${version}，应与 engines.dsh 的 ${engines.dsh} 一致。`,
        )
      }
    }
  }
  for (const [name, version] of Object.entries(peerDependencies)) {
    if (name in devDependencies && devDependencies[name] !== version) {
      errors.push(`${name} 在 peerDependencies 和 devDependencies 中的版本声明不一致。`)
    }
  }

  const fromStorage = createRequire(
    import.meta.resolve('@deepseek-ai/dsh-storage-domain/package.json'),
  )
  const storageZod: typeof zod = fromStorage('zod/package.json')
  if (storage.version !== engines.dsh)
    errors.push('已安装的 dsh-storage-domain 与 engines.dsh 不一致。')
  if (
    dependencies.zod !== storage.dependencies.zod ||
    zod.version !== dependencies.zod ||
    zod.version !== storageZod.version
  ) {
    errors.push('zod 的版本声明及实际安装版本必须与 dsh-storage-domain 保持一致。')
  }
  if (errors.length) throw new Error(errors.join('\n'))
}

if (import.meta.main) checkDependencies(manifest)
