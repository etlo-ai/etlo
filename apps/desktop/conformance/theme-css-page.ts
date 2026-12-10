import { drawThemeCss } from '../src/lib/theme-css'

function drawProbe(css: string | undefined) {
  drawThemeCss(document, css)
  return document.adoptedStyleSheets
    .flatMap((sheet) => [...sheet.cssRules].map((rule) => rule.cssText))
    .join('\n')
}

Object.assign(window, { drawProbe })
