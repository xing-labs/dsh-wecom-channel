import { readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { transform } from 'lightningcss'
import { defineConfig } from 'tsdown'
import manifest from './package.json' with { type: 'json' }

// Single-entry version of DSH's packages/client/tsdown.client.ts. The host
// supplies these modules so controls share its React instance and theme.
const shared = ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives/client']
const styles = new Map<string, string>()
const cssPrefix = '\0wecom-css:'

export default defineConfig({
  entry: { client: 'src/client/index.ts' },
  tsconfig: 'tsconfig.client.json',
  platform: 'browser',
  // tsdown defaults CJS to Node, but DSH executes this factory in the browser.
  inputOptions: { platform: 'browser' },
  format: 'cjs',
  target: 'es2024',
  outDir: 'dist',
  clean: false,
  dts: false,
  sourcemap: true,
  minify: { compress: false, mangle: false },
  deps: { neverBundle: shared, onlyBundle: ['zod'], alwaysBundle: [/^zod(\/|$)/] },
  plugins: [
    {
      name: 'dsh-css-modules',
      resolveId(source, importer) {
        if (importer && source.endsWith('.module.css'))
          return cssPrefix + resolve(importer, '..', source) + '.mjs'
      },
      load(id) {
        if (!id.startsWith(cssPrefix)) return
        const file = id.slice(cssPrefix.length, -4)
        this.addWatchFile(file)
        const filename = relative(import.meta.dirname, file).replaceAll('\\', '/')
        const css = transform({
          filename,
          code: readFileSync(file),
          cssModules: true,
          minify: true,
        })
        styles.set(filename, css.code.toString())
        // Lightning CSS does not guarantee a stable export iteration order.
        const names = css.exports ?? {}
        const classes = Object.fromEntries(
          Object.keys(names)
            .sort()
            .map(key => [key, names[key].name]),
        )
        return 'export default ' + JSON.stringify(classes)
      },
    },
  ],
  outputOptions: {
    entryFileNames: 'client.js',
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(manifest.name)}, factory: (require) => {`,
    intro: 'var module = { exports: {} }; var exports = module.exports;',
    footer() {
      const entries = Array.from(
        styles,
        ([path, css]) => `${JSON.stringify(path)}: { text: () => ${JSON.stringify(css)} }`,
      )
      return `return module.exports; }, meta: () => ({ stylesheets: { ${entries.join(',')} } }) });`
    },
  },
})
