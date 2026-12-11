import { defineConfig } from 'vite'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const esbuild = require(path.resolve(import.meta.dirname, '../node_modules/esbuild'))
const kit = path.resolve(process.env.AGENT_UI_KIT || path.join(import.meta.dirname, '../../agent-ui-kit'))
const here = import.meta.dirname
const kitSlimCss = path.resolve(here, 'src/styles/kit-slim.css')
const arcanaSlimCss = path.resolve(here, 'src/styles/arcana-slim.css')
const preactShim = path.resolve(here, 'src/preact-shim.ts')

function collectSrcText(dir: string): string {
  let out = ''
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f)
    if (fs.statSync(p).isDirectory()) out += collectSrcText(p)
    else if (/\.tsx?$/.test(f)) out += fs.readFileSync(p, 'utf8') + '\n'
  }
  return out
}

function mergeMediaBlocks(css: string): string {
  const mediaMap = new Map<string, string>()
  let out = ''
  let i = 0
  const n = css.length
  while (i < n) {
    if (css.startsWith('@media', i)) {
      const hdrEnd = css.indexOf('{', i)
      if (hdrEnd < 0) { out += css.slice(i); break }
      const hdr = css.slice(i, hdrEnd).trim()
      let depth = 1
      let j = hdrEnd + 1
      while (j < n && depth > 0) {
        if (css[j] === '{') depth++
        else if (css[j] === '}') depth--
        j++
      }
      const body = css.slice(hdrEnd + 1, j - 1)
      if (hdr === '@media (hover:hover) and (pointer:fine)' || hdr === '@media (prefers-reduced-motion:reduce)') {
        mediaMap.set(hdr, (mediaMap.get(hdr) || '') + body)
      } else {
        out += css.slice(i, j)
      }
      i = j
    } else {
      out += css[i++]
    }
  }
  for (const [hdr, body] of mediaMap) out += `${hdr}{${body}}`
  return out
}

function dedupCssRules(css: string): string {
  // Parse top-level rules and safely merge rules with identical bodies when no intervening rule
  // touches any property in that body (or merge consecutive/non-conflicting rules).
  const nodes: { type: 'raw' | 'rule'; raw?: string; sel?: string; body?: string; props?: Set<string> }[] = []
  let i = 0
  const n = css.length
  while (i < n) {
    while (i < n && /\s/.test(css[i])) i++
    if (i >= n) break
    if (css[i] === '@') {
      const start = i
      let d = 0, q = ''
      while (i < n) {
        const ch = css[i]
        if (q) { if (ch === q && css[i - 1] !== '\\') q = '' }
        else if (ch === '"' || ch === "'") q = ch
        else if (ch === '{') d++
        else if (ch === '}') { d--; if (d === 0) { i++; break } }
        else if (ch === ';' && d === 0) { i++; break }
        i++
      }
      nodes.push({ type: 'raw', raw: css.slice(start, i) })
    } else {
      const s = i
      let q = ''
      while (i < n && (q || css[i] !== '{')) {
        const ch = css[i]
        if (q) { if (ch === q && css[i - 1] !== '\\') q = '' }
        else if (ch === '"' || ch === "'") q = ch
        i++
      }
      const sel = css.slice(s, i).trim()
      const b = ++i
      let d = 1
      q = ''
      while (i < n && d > 0) {
        const ch = css[i]
        if (q) { if (ch === q && css[i - 1] !== '\\') q = '' }
        else if (ch === '"' || ch === "'") q = ch
        else if (ch === '{') d++
        else if (ch === '}') d--
        i++
      }
      const body = css.slice(b, i - 1).trim()
      if (body.includes('{') || !sel || !body) {
        nodes.push({ type: 'raw', raw: `${sel}{${body}}` })
      } else {
        const props = new Set<string>()
        for (const part of body.split(';')) {
          const ci = part.indexOf(':')
          if (ci > 0) props.add(part.slice(0, ci).trim())
        }
        nodes.push({ type: 'rule', sel, body, props })
      }
    }
  }
  // Merge identical-body rules into the LAST occurrence (safe if no intervening rule conflicts with the earlier selector's properties).
  // Even safer: merge into the FIRST occurrence whenever no rule between them sets any property in `props` — or into LAST if no intervening rule matches the same selector class!
  const byBody = new Map<string, number[]>()
  nodes.forEach((nd, idx) => {
    if (nd.type === 'rule' && nd.body) {
      if (!byBody.has(nd.body)) byBody.set(nd.body, [])
      byBody.get(nd.body)!.push(idx)
    }
  })
  const removed = new Set<number>()
  const baseClass = (sel: string) => sel.split(/[\s>+~,:[]/)[0]
  for (const [, idxs] of byBody) {
    if (idxs.length < 2) continue
    // Greedily merge each idx into the earliest earlier surviving idx in idxs with no base-selector conflict in between
    const anchors: number[] = [idxs[0]]
    for (let k = 1; k < idxs.length; k++) {
      const b = idxs[k]
      const bSel = nodes[b].sel!
      const bBases = new Set(bSel.split(',').map((x) => baseClass(x.trim())).filter(Boolean))
      let merged = false
      for (const anchor of anchors) {
        let conflict = false
        for (let m = anchor + 1; m < b; m++) {
          if (removed.has(m)) continue
          const nd = nodes[m]
          if (nd.type === 'raw') {
            if (nd.raw && [...bBases].some((bb) => new RegExp(`${bb.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-zA-Z0-9_-])`).test(nd.raw!))) { conflict = true; break }
          } else if (nd.sel) {
            for (const part of nd.sel.split(',')) {
              if (bBases.has(baseClass(part.trim()))) { conflict = true; break }
            }
            if (conflict) break
          }
        }
        if (!conflict) {
          nodes[anchor].sel += ',' + bSel
          removed.add(b)
          merged = true
          break
        }
      }
      if (!merged) anchors.push(b)
    }
  }
  // Also recursively dedup inside @media (hover:hover) and (pointer:fine) blocks
  for (const nd of nodes) {
    if (nd.type === 'raw' && nd.raw?.startsWith('@media (hover:hover) and (pointer:fine){')) {
      const inner = nd.raw.slice('@media (hover:hover) and (pointer:fine){'.length, -1)
      nd.raw = `@media (hover:hover) and (pointer:fine){${dedupCssRules(inner)}}`
    }
  }
  // Hoist `all:unset` + `cursor:pointer` when a top-level rule starts with `all:unset;` and has `cursor:pointer`
  const unsetSels: string[] = []
  for (let idx = 0; idx < nodes.length; idx++) {
    if (removed.has(idx)) continue
    const nd = nodes[idx]
    if (nd.type === 'rule' && nd.body?.startsWith('all:unset;') && /(?:^|;)cursor:pointer(?:;|$)/.test(nd.body)) {
      unsetSels.push(nd.sel!)
      nd.body = nd.body
        .slice('all:unset;'.length)
        .replace(/(?:^|;)cursor:pointer(?=;|$)/, '')
        .replace(/^;/, '')
    }
  }
  // Cascade-safe hoist for non-inherited common declarations on unique single-class rules
  const singleClsRe = /^\.[a-zA-Z_-][a-zA-Z0-9_-]*$/
  const safeNonInherited = new Set(['align-items', 'flex-direction', 'justify-content', 'border-radius', 'transition', 'border', 'box-shadow', 'overflow', 'text-overflow', 'display', 'background'])
  const declCounts = new Map<string, number>()
  for (let idx = 0; idx < nodes.length; idx++) {
    if (removed.has(idx)) continue
    const nd = nodes[idx]
    if (nd.type === 'rule' && nd.body && singleClsRe.test(nd.sel!)) {
      for (const part of nd.body.split(';')) {
        const ci = part.indexOf(':')
        if (ci > 0 && part.length >= 14 && safeNonInherited.has(part.slice(0, ci))) {
          declCounts.set(part, (declCounts.get(part) || 0) + 1)
        }
      }
    }
  }
  const extraHoists: string[] = []
  for (const [decl, cnt] of declCounts) {
    if (cnt < 6) continue
    const prop = decl.slice(0, decl.indexOf(':'))
    const declRe = new RegExp(`(?:^|;)${decl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=;|$)`)
    const propRe = new RegExp(`(?:^|;)${prop}(?:-[a-z-]+)?:`)
    const busy = new Set<string>()
    for (let idx = 0; idx < nodes.length; idx++) {
      if (removed.has(idx)) continue
      const nd = nodes[idx]
      if (nd.type === 'raw' && nd.raw && propRe.test(nd.raw)) {
        for (const m of nd.raw.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) busy.add('.' + m[1])
      } else if (nd.type === 'rule' && nd.body && propRe.test(nd.body)) {
        const isExactSingle = singleClsRe.test(nd.sel!) && declRe.test(nd.body)
        if (!isExactSingle) {
          for (const m of nd.sel!.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) busy.add('.' + m[1])
        }
      }
    }
    const idxs: number[] = []
    let saved = -(decl.length + 2)
    for (let idx = 0; idx < nodes.length; idx++) {
      if (removed.has(idx)) continue
      const nd = nodes[idx]
      if (nd.type === 'rule' && nd.body && singleClsRe.test(nd.sel!) && !busy.has(nd.sel!) && declRe.test(nd.body) && nd.sel!.length + 1 < decl.length) {
        idxs.push(idx)
        saved += decl.length - nd.sel!.length
      }
    }
    if (idxs.length >= 4 && saved > 0) {
      const sels: string[] = []
      for (const idx of idxs) {
        const nd = nodes[idx]
        sels.push(nd.sel!)
        nd.body = nd.body!.replace(declRe, '').replace(/^;/, '')
      }
      extraHoists.push(`${sels.join(',')}{${decl}}`)
    }
  }
  const assembled = nodes
    .map((nd, idx) => (removed.has(idx) ? '' : nd.type === 'raw' ? nd.raw! : nd.body ? `${nd.sel}{${nd.body}}` : ''))
    .join('')
  const hoist = (unsetSels.length >= 4 ? `${unsetSels.join(',')}{all:unset;box-sizing:border-box;cursor:pointer}` : '') + extraHoists.join('')
  if (!hoist) return assembled
  const ffEnd = assembled.lastIndexOf('}@font-face') >= 0 ? assembled.indexOf('}', assembled.lastIndexOf('@font-face')) + 1 : (assembled.startsWith('@font-face') ? assembled.indexOf('}') + 1 : 0)
  return assembled.slice(0, ffEnd) + hoist + assembled.slice(ffEnd)
}

function mangleCssOnlyVars(css: string, forbidden: string): string {
  const forbiddenVars = new Set([...forbidden.matchAll(/--[a-zA-Z0-9_-]+/g)].map((m) => m[0]))
  const counts = new Map<string, number>()
  for (const m of css.matchAll(/(--[a-zA-Z0-9_-]+)/g)) {
    counts.set(m[1], (counts.get(m[1]) || 0) + 1)
  }
  const abc = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
  const gen = (i: number) => (i < 52 ? '--' + abc[i] : '--' + abc[Math.floor(i / 52) - 1] + abc[i % 52])
  const map = new Map<string, string>()
  let idx = 0
  ;[...counts.entries()]
    .filter(([v]) => !forbiddenVars.has(v))
    .sort((a, b) => b[1] * b[0].length - a[1] * a[0].length)
    .forEach(([v]) => {
      let cand = gen(idx++)
      while (forbiddenVars.has(cand)) cand = gen(idx++)
      map.set(v, cand)
    })
  return css.replace(/--[a-zA-Z0-9_-]+/g, (m) => map.get(m) || m)
}

function slimKitAndMinifyHtml(): Plugin {
  return {
    name: 'mim-slim-kit-and-html',
    enforce: 'pre',
    resolveId(source, importer) {
      if (importer && (source === './common-ui.css' || source.endsWith('/common-ui.css'))) return kitSlimCss
      if (source === '@/components/kit/arcana-foundation.css' || source === './arcana-foundation.css' || source.endsWith('/arcana-foundation.css')) return arcanaSlimCss
      return null
    },
    async transformIndexHtml(html, ctx) {
      if (!ctx.path.endsWith('onboarding.html')) return html
      let out = html.replace(/<!--[\s\S]*?-->/g, '')
      const nonStyle = out.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      const styleMatches = [...out.matchAll(/<style([^>]*)>([\s\S]*?)<\/style>/gi)]
      for (const m of styleMatches) {
        let css = m[2].replace(/transition:(?:[a-z-]+ (?:\.[0-9]+s(?: var\(--(?:e|eu|io)\))?|var\(--t\)))(?:,(?:[a-z-]+ (?:\.[0-9]+s(?: var\(--(?:e|eu|io)\))?|var\(--t\))))+/g, 'transition:var(--t)')
        const res = await esbuild.transform(css, { loader: 'css', minify: true })
        const optStyle = dedupCssRules(mangleCssOnlyVars(res.code.trim(), nonStyle))
        out = out.replace(m[0], `<style${m[1]}>${optStyle}</style>`)
      }
      const scriptMatches = [...out.matchAll(/<script((?:(?!\bsrc=)[^>])*)>([\s\S]*?)<\/script>/gi)]
      for (const m of scriptMatches) {
        if (!m[2].trim()) continue
        const res = await esbuild.transform(m[2], { loader: 'js', minify: true, target: 'es2022' })
        out = out.replace(m[0], `<script${m[1]}>${res.code.trim()}</script>`)
      }
      out = out.replace(/>\s+</g, '><').replace(/\n[ \t]+/g, '\n')
      // Shorten private onboarding element IDs (length >= 4, excluding SVG symbol IDs i-*)
      const obIds = [...new Set([...out.matchAll(/\bid="([a-zA-Z][a-zA-Z0-9_-]*)"/g)].map((m) => m[1]).filter((x) => x.length >= 4 && !x.startsWith('i-')))]
      const abc = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
      const idGen = (k: number) => (k < 52 ? '_' + abc[k] : '_' + abc[Math.floor(k / 52) - 1] + abc[k % 52])
      obIds.sort((a, b) => b.length - a.length).forEach((id, k) => {
        const short = idGen(k)
        out = out.replace(new RegExp(`(["#])${id}(?=["\\s.,:)#\\]])`, 'g'), `$1${short}`)
      })
      // Shorten private CSS class names scoped strictly to onboarding.html
      const privCls = [...new Set([...out.matchAll(/\.(tour-[a-z0-9-]+|paste-[a-z0-9-]+|custom-dock[a-z0-9-]*|mood-[a-z0-9-]+|help-line|done-help|done-p|tb-mark|mark-in|mute-x|stagewrap|titlebar|livedot|waitbox|scaler|keyrow|bubble|ghost|pulse|slots|leaving|coda|quiet|music|dots|hint|btns|scene|paste|where|place|handle|twho)\b/g)].map((m) => m[1]))]
      privCls.sort((a, b) => b.length - a.length).forEach((cl, k) => {
        const short = 'k' + k.toString(36)
        if (short.length < cl.length) {
          // Only replace in CSS (.cl), HTML class="..." tokens, and JS selector/classList strings
          out = out.replace(new RegExp(`(<style[^>]*>[\\s\\S]*?<\\/style>)`, 'i'), (s) =>
            s.replace(new RegExp(`\\.${cl}(?![a-zA-Z0-9_-])`, 'g'), `.${short}`),
          )
          out = out.replace(/class="([^"]+)"/g, (_m, cls) =>
            `class="${cls.split(' ').map((c: string) => (c === cl ? short : c)).join(' ')}"`,
          )
          out = out.replace(new RegExp(`(<script[^>]*>[\\s\\S]*?<\\/script>)`, 'i'), (s) =>
            s
              .replace(new RegExp(`\\.${cl}(?![a-zA-Z0-9_-])`, 'g'), `.${short}`)
              .replace(new RegExp(`(className=["']|class=["']|classList\\.(?:add|remove|toggle)\\(["'])${cl}(?=["'\\s])`, 'g'), `$1${short}`),
          )
        }
      })
      return out
    },
    generateBundle(_opts, bundle) {
      const srcText = collectSrcText(path.resolve(here, 'src'))
      for (const item of Object.values(bundle)) {
        if (item.type === 'asset' && item.fileName.endsWith('.css') && typeof item.source === 'string') {
          let css = item.source
          // Compact multi-property transitions that share standard timing tokens
          css = css.replace(/transition:(?:[a-z-]+ (?:var\(--(?:t|fast|state)\)(?: var\(--ease-ui\))?|\.[0-9]+s(?: (?:var\(--ease-ui\)|ease))?|[0-9]+ms(?: (?:var\(--ease-ui\)|ease))?))(?:,(?:[a-z-]+ (?:var\(--(?:t|fast|state)\)(?: var\(--ease-ui\))?|\.[0-9]+s(?: (?:var\(--ease-ui\)|ease))?|[0-9]+ms(?: (?:var\(--ease-ui\)|ease))?)))+/g, 'transition:var(--t)')
          // Strip duplicate outline:2px solid var(--accent) on :focus-visible already set by :where(...):focus-visible
          css = css.replace(/outline:2px solid var\(--accent\)(?:;outline-offset:[0-9-]+px)?/g, '')
          css = css.replace(/;+/g, ';').replace(/\{;/g, '{').replace(/;\}/g, '}').replace(/[^{};]+\{\}/g, '')
          css = dedupCssRules(mergeMediaBlocks(mangleCssOnlyVars(css, srcText)))
          item.source = css
        }
      }
    },
  }
}

export default defineConfig({
  base: './',
  plugins: [slimKitAndMinifyHtml(), react()],
  resolve: {
    alias: [
      { find: /^react$/, replacement: preactShim },
      { find: /^react-dom\/client$/, replacement: preactShim },
      { find: /^react-dom$/, replacement: preactShim },
      { find: /^react\/jsx-runtime$/, replacement: 'preact/jsx-runtime' },
      { find: /^react\/jsx-dev-runtime$/, replacement: 'preact/jsx-dev-runtime' },
      { find: /^@fontsource-variable\/geist$/, replacement: path.resolve(here, 'src/styles/fonts-geist.css') },
      { find: /^@fontsource-variable\/geist-mono$/, replacement: path.resolve(here, 'src/styles/fonts-geist-mono.css') },
      { find: /^lucide-react$/, replacement: path.resolve(here, 'src/components/lucide-slim.tsx') },
      { find: /^@\/components\/kit\/(button|status-pill|digit-roller)$/, replacement: path.resolve(here, 'src/components/Button.tsx') },
      { find: '@kit-nm', replacement: path.join(kit, 'node_modules') },
      { find: '@', replacement: path.join(kit, 'src') },
    ],
    dedupe: ['preact', 'react', 'react-dom'],
  },
  server: { fs: { allow: [kit, here] } },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'esnext',
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: {
        main: path.resolve(here, 'index.html'),
        landscape: path.resolve(here, 'landscape.html'),
        onboarding: path.resolve(here, 'onboarding.html'),
      },
    },
  },
})
