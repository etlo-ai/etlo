import { rm } from 'node:fs/promises'

export const ELECTRON_MAIN_BUNDLE = {
  target: 'node',
  format: 'esm',
  external: ['electron'],
} satisfies Partial<Bun.BuildConfig>

if (import.meta.main) {
  const outdir = new URL('../dist-electron/', import.meta.url).pathname
  await rm(outdir, { recursive: true, force: true })

  const builds = await Promise.all([
    Bun.build({
      ...ELECTRON_MAIN_BUNDLE,
      entrypoints: [new URL('../electron/main.ts', import.meta.url).pathname],
      outdir,
      minify: true,
      splitting: true,
    }),
    Bun.build({
      entrypoints: [new URL('../electron/preload.ts', import.meta.url).pathname],
      outdir,
      target: 'node',
      // Electron: a sandboxed preload can't be an ES module.
      format: 'cjs',
      external: ['electron'],
      minify: true,
      naming: '[name].cjs',
    }),
  ])

  for (const build of builds) {
    if (!build.success) {
      for (const log of build.logs) console.error(log)
      process.exit(1)
    }
  }
}
