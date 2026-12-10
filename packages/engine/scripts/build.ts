import { cp, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'

const PLATFORMS = [
  'linux-x64',
  'linux-x64-musl',
  'linux-arm64',
  'linux-arm64-musl',
  'darwin-arm64',
  'darwin-x64',
  'win32-arm64',
  'win32-x64',
]
const SSH2_NATIVE_ADDON = 'cpu-features'
const CLAUDE_BINARY_PACKAGES = ['@anthropic-ai/claude-agent-sdk', '@anthropic-ai/claude-code']
const root = new URL('..', import.meta.url).pathname
const dist = join(root, 'dist')
const binding = `@duckdb/node-bindings-${process.platform}-${process.arch}`

await rm(dist, { recursive: true, force: true })
// DuckDB: duckdb.node loads libduckdb by rpath from its own folder, so the binding can't be embedded in the binary.
const engineBuild = Bun.spawn(
  [
    'bun',
    'build',
    'src/startup/main.ts',
    '--compile',
    '--bytecode',
    '--format',
    'esm',
    '--minify',
    '--outfile',
    'dist/etlo-engine',
    ...PLATFORMS.flatMap((p) => ['--external', `@duckdb/node-bindings-${p}/duckdb.node`]),
    ...PLATFORMS.flatMap((p) => CLAUDE_BINARY_PACKAGES.flatMap((name) => ['--external', `${name}-${p}`])),
    '--external',
    SSH2_NATIVE_ADDON,
  ],
  { cwd: root, stdio: ['inherit', 'inherit', 'inherit'] },
)
if ((await engineBuild.exited) !== 0) process.exit(1)

const connectorBuild = Bun.spawn(
  [
    'bun',
    'build',
    'src/startup/connector-main.ts',
    '--compile',
    '--bytecode',
    '--format',
    'esm',
    '--minify',
    '--compile-exec-argv=--smol',
    '--outfile',
    'dist/etlo-connector',
    '--external',
    SSH2_NATIVE_ADDON,
  ],
  { cwd: root, stdio: ['inherit', 'inherit', 'inherit'] },
)
if ((await connectorBuild.exited) !== 0) process.exit(1)

// Bun: the isolated install lets only @duckdb/node-bindings, which depends on it, resolve the platform package.
const require = createRequire(createRequire(join(root, 'package.json')).resolve('@duckdb/node-api'))
const bindings = dirname(
  createRequire(require.resolve('@duckdb/node-bindings')).resolve(`${binding}/package.json`),
)
await cp(bindings, join(dist, 'node_modules', binding), { recursive: true, dereference: true })
console.log(`copied ${binding} → dist/node_modules`)
