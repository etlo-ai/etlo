import { relative, resolve } from 'node:path'
import type { PluginObj, types as BabelTypes } from '@babel/core'
import { defineConfig, type Plugin } from 'vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'
import tailwindcss from '@tailwindcss/vite'

const DESKTOP_ROOT = resolve(import.meta.dirname)

const HTML_INTRINSIC_TAGS = new Set([
  'a',
  'article',
  'aside',
  'button',
  'dd',
  'details',
  'dialog',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'input',
  'label',
  'li',
  'main',
  'menu',
  'nav',
  'ol',
  'p',
  'section',
  'select',
  'span',
  'summary',
  'table',
  'tbody',
  'td',
  'textarea',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
])

function reviewLocBabelPlugin({ types: t }: { types: typeof BabelTypes }): PluginObj {
  return {
    visitor: {
      JSXOpeningElement(path, state) {
        const filename = state.filename
        if (!filename || !filename.endsWith('.tsx')) return
        const rel = relative(DESKTOP_ROOT, filename).replaceAll('\\', '/')
        if (!rel.startsWith('src/') || rel.startsWith('src/components/ui/')) return
        if (path.node.name.type !== 'JSXIdentifier') return
        if (!HTML_INTRINSIC_TAGS.has(path.node.name.name)) return
        const line = path.node.loc?.start.line
        if (!line) return
        const hasAttr = path.node.attributes.some(
          (attr) =>
            attr.type === 'JSXAttribute' &&
            attr.name.type === 'JSXIdentifier' &&
            attr.name.name === 'data-review-loc',
        )
        if (hasAttr) return
        path.node.attributes.push(
          t.jsxAttribute(t.jsxIdentifier('data-review-loc'), t.stringLiteral(`${rel}:${line}`)),
        )
      },
    },
  }
}

const contentSecurityPolicy = (): Plugin => ({
  name: 'etlo-csp',
  apply: 'build',
  transformIndexHtml: () => [
    {
      tag: 'meta',
      attrs: {
        'http-equiv': 'Content-Security-Policy',
        content:
          "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' http://127.0.0.1:*; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'",
      },
      injectTo: 'head-prepend',
    },
  ],
})

const PRUNED_SHIKI_LANGS_MODULE = `
const bash = () => import('shiki/langs/shellscript.mjs')
const js = () => import('shiki/langs/javascript.mjs')
const md = () => import('shiki/langs/markdown.mjs')
const py = () => import('shiki/langs/python.mjs')
const ts = () => import('shiki/langs/typescript.mjs')
const yaml = () => import('shiki/langs/yaml.mjs')
export const bundledLanguages = {
  bash,
  css: () => import('shiki/langs/css.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  javascript: js,
  js,
  json: () => import('shiki/langs/json.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  markdown: md,
  md,
  py,
  python: py,
  sh: bash,
  shell: bash,
  shellscript: bash,
  sql: () => import('shiki/langs/sql.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  ts,
  typescript: ts,
  yaml,
  yml: yaml,
  zsh: bash,
}
`

const PRUNED_MODULES: Record<string, string> = {
  'shiki/langs': PRUNED_SHIKI_LANGS_MODULE,
  '@pierre/highlights/themes/loader': 'export const themes = {}\n',
  '@pierre/theming/themes': 'export const themes = { getTheme: () => undefined }\n',
  'shiki/wasm': 'export default undefined\n',
}

// @pierre/diffs: dynamically imports the full Shiki language catalog, bundled theme catalogs, and Oniguruma WASM
// even though Etlo configures `preferredHighlighter: 'highlights'` with its own custom theme (`CODE_DIFF_THEME`).
const pruneDiffsCatalogs = (): Plugin => ({
  name: 'etlo-prune-diffs-catalogs',
  enforce: 'pre',
  resolveId(source) {
    if (source in PRUNED_MODULES) return `\0etlo:pruned:${source}`
    return null
  },
  load(id) {
    if (id.startsWith('\0etlo:pruned:')) return PRUNED_MODULES[id.slice('\0etlo:pruned:'.length)] ?? null
    return null
  },
})

export default defineConfig(({ command }) => {
  const proofMode = command === 'serve' || process.env.VITE_PROOF_BRIDGE === '1'
  return {
    base: './',
    server: {
      port: 5173,
      strictPort: true,
      watch: { ignored: ['**/release/**'] },
      headers: { 'Content-Security-Policy': "img-src 'self' data:" },
      warmup: {
        clientFiles: [
          './src/features/dashboard/text/text-block.tsx',
          './src/features/data/data-view.tsx',
          './src/features/data/tables/table-view.tsx',
          './src/features/metrics/metrics-view.tsx',
          './src/features/connectors/connectors-view.tsx',
          './src/features/community/community-view.tsx',
          './src/features/community/add-from-community.tsx',
          './src/features/explore/explore-view.tsx',
          './src/features/history/history-view.tsx',
          './src/features/settings/settings-dialog.tsx',
          './src/features/shell/search-dialog.tsx',
        ],
      },
    },
    resolve: { tsconfigPaths: true },
    // Vite: a worker's default format, iife, inlines its dynamic imports: every grammar the diff worker may load.
    worker: { format: 'es', plugins: () => [pruneDiffsCatalogs()] },
    plugins: [
      tailwindcss(),
      react(),
      babel({
        parallel: !proofMode,
        sourceMap: command === 'serve',
        presets: [reactCompilerPreset()],
        plugins: proofMode ? [reviewLocBabelPlugin] : [],
      }),
      pruneDiffsCatalogs(),
      contentSecurityPolicy(),
    ],
  }
})
