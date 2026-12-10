import { describe, expect, test } from 'bun:test'
import {
  BACKDROP_IMAGE_LIMIT,
  BLUR_RANGE,
  COLOR_ROLES,
  GLASS_ROLES,
  SCENE_LIMIT,
  TINT_FLOOR,
  backdropImageName,
  backdropImageProblem,
  backdropImageType,
  contrastTarget,
  gradientCss,
  sceneCss,
  readTheme,
  resolveTheme,
  type ColorRoleName,
  type Theme,
  type ThemeAppearance,
  type ThemeBackdrop,
} from './index'
import { hexChannels, wcagContrastRatio, type Rgb } from './testing/published-formulas'

const GRADIENT: ThemeBackdrop = {
  gradient: {
    angle: 135,
    stops: [
      { color: '#1d3557', at: 0 },
      { color: 'oklch(0.7 0.15 30)', at: 100 },
    ],
  },
  blur: 12,
  tint: 70,
}

const SCENE =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>@media (prefers-reduced-motion: reduce){*{animation:none}}</style><rect width="10" height="10" fill="#1d3557"/></svg>'

function withBackdrop(backdrop: unknown, background = '#fbf7f1'): unknown {
  return {
    version: 1,
    workingOut: 1,
    id: 'glass',
    name: 'Glass',
    seeds: { accent: '#c2603a', contrast: 50 },
    light: { seeds: { background }, colors: {}, backdrop },
  }
}

function problemsOf(value: unknown) {
  const reading = readTheme(value)
  return 'problems' in reading ? reading.problems : []
}

describe('a theme’s backdrop, as its file holds it', () => {
  test('a gradient is read as data: colors, where each stop is, and an angle', () => {
    const reading = readTheme(withBackdrop(GRADIENT))
    expect('theme' in reading && reading.theme.light?.backdrop).toEqual(GRADIENT)
  })

  test('an image is named by a plain file name in the theme’s folder', () => {
    const backdrop = { image: 'backdrop-light.jpg', blur: 0, tint: 100 }
    const reading = readTheme(withBackdrop(backdrop))
    expect('theme' in reading && reading.theme.light?.backdrop).toEqual(backdrop)
  })

  test('a gradient given as a CSS string is refused, and says it is data', () => {
    const problems = problemsOf(withBackdrop({ ...GRADIENT, gradient: 'linear-gradient(red, blue)' }))
    expect(problems.map((problem) => problem.key)).toEqual(['light.backdrop.gradient'])
    expect(problems[0]!.message).toContain('"stops"')
  })

  test('a CSS string in a stop’s color is refused', () => {
    const stops = [
      { color: 'red url(https://example.com/x.png)', at: 0 },
      { color: '#000000', at: 100 },
    ]
    const problems = problemsOf(withBackdrop({ ...GRADIENT, gradient: { angle: 0, stops } }))
    expect(problems.map((problem) => problem.key)).toEqual(['light.backdrop.gradient.stops.0.color'])
  })

  test('a gradient needs two stops in order, each at 0 to 100, and an angle of 0 to 360', () => {
    const one = { angle: 0, stops: [{ color: '#000000', at: 0 }] }
    const backwards = {
      angle: 400,
      stops: [
        { color: '#000000', at: 60 },
        { color: '#ffffff', at: 20 },
      ],
    }
    expect(problemsOf(withBackdrop({ ...GRADIENT, gradient: one })).map((problem) => problem.key)).toEqual([
      'light.backdrop.gradient.stops',
    ])
    expect(
      problemsOf(withBackdrop({ ...GRADIENT, gradient: backwards })).map((problem) => problem.key),
    ).toEqual(['light.backdrop.gradient.angle', 'light.backdrop.gradient.stops.1.at'])
  })

  test('an image name that is a path, or not a JPEG, PNG or WebP name, is refused', () => {
    for (const image of ['../theme.json', 'a/b.png', '.hidden.png', 'backdrop.gif', 'backdrop', '']) {
      const keys = problemsOf(withBackdrop({ image, blur: 0, tint: 80 })).map((problem) => problem.key)
      expect({ image, keys }).toEqual({ image, keys: ['light.backdrop.image'] })
    }
  })

  test('a backdrop is one of an image, a gradient or a scene: never two and not none', () => {
    const both = { ...GRADIENT, image: 'backdrop-light.png' }
    const sceneAndGradient = { ...GRADIENT, scene: SCENE }
    const neither = { blur: 0, tint: 80 }
    for (const backdrop of [both, sceneAndGradient, neither]) {
      expect(problemsOf(withBackdrop(backdrop)).map((problem) => problem.key)).toEqual(['light.backdrop'])
    }
  })

  test('a scene is an SVG picture held as text, kept as written', () => {
    const backdrop = { scene: SCENE, blur: 0, tint: 80 }
    const reading = readTheme(withBackdrop(backdrop))
    expect('theme' in reading && reading.theme.light?.backdrop).toEqual(backdrop)
    expect('theme' in reading && resolveTheme(reading.theme, 'light').backdrop?.scene).toBe(SCENE)
  })

  test('a scene that is not an SVG picture, or over its limit, is refused by its key, saying why', () => {
    const tooBig = `<svg>${'<rect/>'.repeat(SCENE_LIMIT / 7 + 1)}</svg>`
    for (const [scene, says] of [
      ['<html><body></body></html>', '<svg'],
      [42, 'not text'],
      [tooBig, `${SCENE_LIMIT / 1024} KB`],
    ] as const) {
      const problems = problemsOf(withBackdrop({ scene, blur: 0, tint: 80 }))
      expect(problems.map((problem) => problem.key)).toEqual(['light.backdrop.scene'])
      expect(problems[0]!.message).toContain(says)
    }
  })

  test('a scene that could load from an address is refused, naming the part; one pointing inside itself is read', () => {
    const loading = [
      '<svg><image href="https://x.test/a.png"/></svg>',
      "<svg><use xlink:href='//x.test/s.svg#a'/></svg>",
      '<svg><rect style="fill:url(https://x.test/p.svg#g)"/></svg>',
      '<svg><style>@import "https://x.test/a.css";</style></svg>',
      '<svg><style>rect{fill:\\75 rl(https://x.test/p.svg#g)}</style></svg>',
      '<svg><image href="&#104;ttps://x.test/a.png"/></svg>',
      '<svg><rect style="fill:&#117;rl(https://x.test/p.svg#g)"/></svg>',
      '<svg><rect fill="&#x75;&#x72;&#x6C;(//x.test/p.svg#g)"/></svg>',
      '<svg><style>&#64;import "https://x.test/a.css";</style></svg>',
      '<svg><style><![CDATA[rect{fill:url(https://x.test/p.svg#g)}]]></style></svg>',
      '<svg><svg:style xmlns:svg="http://www.w3.org/2000/svg">@import "https://x.test/a.css";</svg:style></svg>',
      '<svg><style></text>@import "https://x.test/a.css";</style></svg>',
      '<svg><rect title="a > b" style="fill:url(https://x.test/p.svg#g)"/></svg>',
    ]
    for (const scene of loading) {
      const problems = problemsOf(withBackdrop({ scene, blur: 0, tint: 80 }))
      expect({ scene, keys: problems.map((problem) => problem.key) }).toEqual({
        scene,
        keys: ['light.backdrop.scene'],
      })
      expect(problems[0]!.message).toContain('loads nothing')
    }
    const inside =
      '<svg><defs><linearGradient id="paper"/></defs><rect fill="url(#paper)"/><rect fill="url(&quot;#paper&quot;)"/><use href="#paper"/><image href="data:image/png;base64,iVBORw0KGgo="/></svg>'
    expect(problemsOf(withBackdrop({ scene: inside, blur: 0, tint: 80 }))).toEqual([])
  })

  test('spaces around an attribute’s = change nothing: inside the picture is read, an address is refused', () => {
    for (const reference of ['href = "#paper"', 'href= "#paper"', 'xlink:href = "#paper"']) {
      const scene = `<svg><defs><linearGradient id="paper"/></defs><use ${reference}/></svg>`
      expect({ reference, problems: problemsOf(withBackdrop({ scene, blur: 0, tint: 80 })) }).toEqual({
        reference,
        problems: [],
      })
    }
    const inline = '<svg><image href = "data:image/png;base64,iVBORw0KGgo="/></svg>'
    expect(problemsOf(withBackdrop({ scene: inline, blur: 0, tint: 80 }))).toEqual([])
    const address = [
      'href = "https://x.test/a.png"',
      'href=  "//x.test/a.png"',
      'href = "&#160;#paper"',
      'href="\u00A0#paper"',
      'style="fill:url(&#160;#paper)"',
    ]
    for (const reference of address) {
      const keys = problemsOf(withBackdrop({ scene: `<svg><image ${reference}/></svg>`, blur: 0, tint: 80 }))
      expect({ reference, keys: keys.map((problem) => problem.key) }).toEqual({
        reference,
        keys: ['light.backdrop.scene'],
      })
    }
  })

  test('a scene holding half a character is refused, since it could not be drawn', () => {
    for (const half of ['\uD800', '\uDC00']) {
      const scene = `<svg><desc>${half}</desc></svg>`
      const problems = problemsOf(withBackdrop({ scene, blur: 0, tint: 80 }))
      expect(problems.map((problem) => problem.key)).toEqual(['light.backdrop.scene'])
      expect(problems[0]!.message).toContain('half of a character')
    }
    const whole = '<svg><desc>\u{1F30A}</desc></svg>'
    expect(problemsOf(withBackdrop({ scene: whole, blur: 0, tint: 80 }))).toEqual([])
    expect(sceneCss(whole)).toContain('%F0%9F%8C%8A')
  })

  test('words in a scene’s text are only words: one that reads like an address is not refused', () => {
    const words =
      '<svg><title>src="cover.png"</title><text>see image(1), or url(https://x.test)</text><desc>@import</desc></svg>'
    expect(problemsOf(withBackdrop({ scene: words, blur: 0, tint: 80 }))).toEqual([])
  })

  test('a scene with a script, an event handler or a foreignObject is refused, saying what to take out', () => {
    for (const [scene, says] of [
      ['<svg><script>alert(1)</script></svg>', '<script>'],
      ['<svg><h:script xmlns:h="http://www.w3.org/1999/xhtml"/></svg>', '<script>'],
      ['<svg onload="alert(1)"></svg>', 'onload='],
      ["<svg><rect ONCLICK='alert(1)'/></svg>", 'ONCLICK='],
      ['<svg><foreignObject><p>hello</p></foreignObject></svg>', '<foreignObject>'],
    ] as const) {
      const problems = problemsOf(withBackdrop({ scene, blur: 0, tint: 80 }))
      expect({ scene, keys: problems.map((problem) => problem.key) }).toEqual({
        scene,
        keys: ['light.backdrop.scene'],
      })
      expect(problems[0]!.message).toContain(says)
    }
    const named = '<svg><rect class="onset" data-x="onclick=1" opacity="0.5"/></svg>'
    expect(problemsOf(withBackdrop({ scene: named, blur: 0, tint: 80 }))).toEqual([])
  })

  test('a scene that moves with SMIL is refused, since nothing stops it for reduced motion', () => {
    for (const element of ['animate', 'animateTransform', 'animateMotion', 'set']) {
      const scene = `<svg><rect><${element} attributeName="x" to="5" dur="2s"/></rect></svg>`
      const problems = problemsOf(withBackdrop({ scene, blur: 0, tint: 80 }))
      expect({ element, keys: problems.map((problem) => problem.key) }).toEqual({
        element,
        keys: ['light.backdrop.scene'],
      })
      expect(problems[0]!.message).toContain('reduced motion')
      expect(problems[0]!.message).toContain('@keyframes')
    }
  })

  test('a scene that moves with CSS must stand still under prefers-reduced-motion, and the message says what to add', () => {
    const still = '@media (prefers-reduced-motion: reduce){*{animation:none!important}}'
    for (const moving of [
      '<style>@keyframes drift{to{transform:translateX(4px)}}rect{animation:drift 9s infinite}</style><rect/>',
      '<rect style="animation:drift 9s infinite"/>',
      `<style>/* ${still} */ .a{animation-name:drift}</style>`,
    ]) {
      const scene = `<svg>${moving}</svg>`
      const problems = problemsOf(withBackdrop({ scene, blur: 0, tint: 80 }))
      expect({ moving, keys: problems.map((problem) => problem.key) }).toEqual({
        moving,
        keys: ['light.backdrop.scene'],
      })
      expect(problems[0]!.message).toContain('@media (prefers-reduced-motion: reduce)')
      const stopped = `<svg><style>${still}</style>${moving}</svg>`
      expect(problemsOf(withBackdrop({ scene: stopped, blur: 0, tint: 80 }))).toEqual([])
    }
  })

  test('a tint below the floor is refused, and the message names the floor', () => {
    const problems = problemsOf(withBackdrop({ ...GRADIENT, tint: TINT_FLOOR - 1 }))
    expect(problems.map((problem) => problem.key)).toEqual(['light.backdrop.tint'])
    expect(problems[0]!.message).toContain(String(TINT_FLOOR))
    expect(problemsOf(withBackdrop({ ...GRADIENT, tint: TINT_FLOOR }))).toEqual([])
    expect(problemsOf(withBackdrop({ ...GRADIENT, tint: 101 })).map((problem) => problem.key)).toEqual([
      'light.backdrop.tint',
    ])
  })

  test('a blur outside its range is refused', () => {
    const keys = problemsOf(withBackdrop({ ...GRADIENT, blur: BLUR_RANGE.max + 1 })).map(
      (problem) => problem.key,
    )
    expect(keys).toEqual(['light.backdrop.blur'])
  })

  test('an unknown key in a backdrop is refused by name', () => {
    const keys = problemsOf(withBackdrop({ ...GRADIENT, opacity: 0.5 })).map((problem) => problem.key)
    expect(keys).toEqual(['light.backdrop.opacity'])
  })
})

const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...Array.from({ length: 60 }, () => 0)])
const PNG = Uint8Array.from([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  ...Array.from({ length: 60 }, () => 0),
])
const WEBP = Uint8Array.from([
  0x52,
  0x49,
  0x46,
  0x46,
  0x40,
  0,
  0,
  0,
  0x57,
  0x45,
  0x42,
  0x50,
  ...Array.from({ length: 52 }, () => 0),
])
const GIF = new TextEncoder().encode('GIF89a and the rest of a picture')
const SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://x"/></svg>',
)

describe('a backdrop image, taken by its content', () => {
  test('its type is read from its bytes, not its name', () => {
    expect(backdropImageType(JPEG)).toBe('jpeg')
    expect(backdropImageType(PNG)).toBe('png')
    expect(backdropImageType(WEBP)).toBe('webp')
    expect(backdropImageType(GIF)).toBeUndefined()
    expect(backdropImageType(SVG)).toBeUndefined()
  })

  test('a JPEG, PNG or WebP within the limit, named for its type, is taken', () => {
    expect(backdropImageProblem('backdrop-light.jpg', JPEG)).toBeUndefined()
    expect(backdropImageProblem('photo.JPEG', JPEG)).toBeUndefined()
    expect(backdropImageProblem('backdrop-dark.png', PNG)).toBeUndefined()
    expect(backdropImageProblem('backdrop-dark.webp', WEBP)).toBeUndefined()
  })

  test('a picture of another kind, one whose name says another type, and one over the limit are refused', () => {
    expect(backdropImageProblem('backdrop-light.png', GIF)).toContain('JPEG, PNG or WebP')
    expect(backdropImageProblem('backdrop-light.png', SVG)).toContain('JPEG, PNG or WebP')
    expect(backdropImageProblem('backdrop-light.png', JPEG)).toContain('backdrop-light.jpg')
    const huge = new Uint8Array(BACKDROP_IMAGE_LIMIT + 1)
    huge.set(PNG)
    expect(backdropImageProblem('backdrop-light.png', huge)).toContain('MB')
  })

  test('a name that is a path is refused whatever the bytes', () => {
    expect(backdropImageProblem('../backdrop.png', PNG)).toBeDefined()
  })

  test('the name the app gives an image says its variant and type', () => {
    expect(backdropImageName('light', 'jpeg')).toBe('backdrop-light.jpg')
    expect(backdropImageName('dark', 'webp')).toBe('backdrop-dark.webp')
  })
})

describe('a gradient as the page draws it', () => {
  test('is written from its data, each value a number or a color the package read', () => {
    expect(gradientCss(GRADIENT.gradient!)).toBe(
      'linear-gradient(135deg, #1d3557 0%, oklch(0.7 0.15 30) 100%)',
    )
  })
})

describe('a scene as the page draws it', () => {
  test('is a data: URL that holds its markup as written, the same for the same scene', () => {
    const css = sceneCss(SCENE)
    const [, encoded] = /^url\("data:image\/svg\+xml,([^"]*)"\)$/.exec(css)!
    expect(encoded).not.toMatch(/[()'"\s]/)
    expect(decodeURIComponent(encoded!)).toBe(SCENE)
    expect(sceneCss(`${SCENE} `)).not.toBe(css)
    expect(sceneCss(SCENE)).toBe(css)
  })
})

function channels(hex: string): { rgb: Rgb; alpha: number } {
  return { rgb: hexChannels(hex), alpha: hex.length === 9 ? Number.parseInt(hex.slice(7, 9), 16) / 255 : 1 }
}

function over(hex: string, under: Rgb): Rgb {
  const { rgb, alpha } = channels(hex)
  return rgb.map((channel, index) =>
    Math.round(channel * alpha + under[index]! * (1 - alpha)),
  ) as unknown as Rgb
}

const contrast = wcagContrastRatio

const BLACK: Rgb = [0, 0, 0]
const WHITE: Rgb = [255, 255, 255]
const MIDDLE_GRAY = 'oklch(0.6 0 0)'

function glassTheme(
  appearance: ThemeAppearance,
  background: string,
  accent: string,
  tint: number,
  contrastSeed = 50,
): Theme {
  return {
    version: 1,
    workingOut: 1,
    id: 'glass',
    name: 'Glass',
    seeds: { accent, contrast: contrastSeed },
    [appearance]: { seeds: { background }, colors: {}, backdrop: { ...GRADIENT, tint } },
  }
}

describe('the glass over a backdrop', () => {
  test('the page, the sidebar and a card are glass: their color at the tint, or more opaque', () => {
    const resolved = resolveTheme(glassTheme('light', '#fbf7f1', '#c2603a', 70), 'light')
    expect(resolved.backdrop?.gradient).toEqual(GRADIENT.gradient)
    for (const role of GLASS_ROLES) {
      const glass = channels(resolved.backdrop!.glass[role])
      expect(glass.rgb).toEqual(channels(resolved.colors[role]).rgb)
      expect(glass.alpha).toBeGreaterThanOrEqual(0.7 - 0.5 / 255)
    }
  })

  test('a theme without a backdrop draws none, and its colors are what they were', () => {
    const plain = glassTheme('light', '#fbf7f1', '#c2603a', 70)
    delete plain.light!.backdrop
    expect(resolveTheme(plain, 'light').backdrop).toBeUndefined()
  })

  test('a surface whose color can’t carry readable text at the tint is drawn more opaque', () => {
    const resolved = resolveTheme(glassTheme('light', MIDDLE_GRAY, '#c2603a', TINT_FLOOR), 'light')
    expect(channels(resolved.backdrop!.glass.background).alpha).toBeGreaterThan(0.8)
  })

  const backgrounds: Record<ThemeAppearance, string[]> = {
    light: [
      '#ffffff',
      'oklch(0.98 0 20)',
      'oklch(0.9 0.05 150)',
      'oklch(0.8 0.12 280)',
      'oklch(0.62 0.12 20)',
    ],
    dark: [
      '#000000',
      'oklch(0.12 0 20)',
      'oklch(0.22 0.05 150)',
      'oklch(0.32 0.12 280)',
      'oklch(0.5 0.12 20)',
    ],
  }
  const accents = ['#c2603a', 'oklch(0.75 0.2 140)', 'oklch(0.3 0.1 260)', '#ffe08a']
  const tints = [TINT_FLOOR, 85, 100]

  test('across a spread of seeds and tints at and above the floor, text on glass reaches its target over black and over white', () => {
    const short: string[] = []
    let themes = 0
    for (const appearance of ['light', 'dark'] as const) {
      for (const [index, background] of backgrounds[appearance].entries()) {
        for (const tint of tints) {
          for (const contrastSeed of [50, 100]) {
            themes++
            const accent = accents[(index + tint) % accents.length]!
            const resolved = resolveTheme(
              glassTheme(appearance, background, accent, tint, contrastSeed),
              appearance,
            )
            const glass = resolved.backdrop!.glass
            for (const role of COLOR_ROLES) {
              if (role.kind === 'surface') continue
              const target = contrastTarget(role.contrast, contrastSeed)
              for (const surface of role.on) {
                if (!(GLASS_ROLES as readonly string[]).includes(surface)) continue
                const drawn = resolved.colors[role.name as ColorRoleName]
                for (const [end, under] of [
                  ['black', BLACK],
                  ['white', WHITE],
                ] as const) {
                  const behind = over(glass[surface as (typeof GLASS_ROLES)[number]], under)
                  const reached = contrast(over(drawn, behind), behind)
                  const opaque = channels(resolved.colors[surface as ColorRoleName]).rgb
                  const onOpaque = contrast(over(drawn, opaque), opaque)
                  const wanted = contrastSeed === 50 ? target : Math.min(target, onOpaque)
                  if (reached < wanted - 0.005) {
                    short.push(
                      `${role.name} on ${surface} over ${end}: ${reached.toFixed(2)} of ${target.toFixed(2)}, ${background} at ${tint}% with ${accent}, contrast ${contrastSeed}`,
                    )
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(themes).toBe(60)
    expect(short).toEqual([])
  })
})
