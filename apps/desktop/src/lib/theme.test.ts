import { expect, test } from 'bun:test'
import { STOCK_THEME, resolveTheme, type Theme } from '@etlo/theme'
import { backdropDrawing } from '~/lib/theme'
import { beyondColors } from '~/lib/trust-screens'

const PHOTO: Theme = {
  ...STOCK_THEME,
  id: 'photo',
  light: {
    seeds: { background: '#fbf7f1' },
    colors: {},
    backdrop: { image: 'backdrop-light.jpg', blur: 16, tint: 70 },
  },
}
const BACKDROP = resolveTheme(PHOTO, 'light').backdrop

test('a backdrop image is drawn only as a JPEG, PNG or WebP data: URL, the images the content policy allows', () => {
  const drawn = (image: string) => backdropDrawing(BACKDROP, image, beyondColors(false))?.picture

  for (const type of ['jpeg', 'png', 'webp']) {
    expect(drawn(`data:image/${type};base64,iVBORw0KGgo=`)).toBe(
      `url("data:image/${type};base64,iVBORw0KGgo=")`,
    )
  }
  for (const image of [
    'https://x.test/backdrop.jpg',
    'file:///Users/someone/backdrop.jpg',
    'blob:http://127.0.0.1:4317/0b5c',
    'data:image/svg+xml;base64,PHN2Zz4=',
    'data:image/png,not-base64',
    'data:image/png;base64,iVBO") url("https://x.test/a.png',
  ]) {
    expect(drawn(image)).toBeUndefined()
  }
})

test('a scene is drawn as its SVG in one data: URL, and not at all while a trust screen is shown', () => {
  const scene =
    '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(#paper)" width="10" height="10"/></svg>'
  const pictured: Theme = {
    ...PHOTO,
    light: { ...PHOTO.light!, backdrop: { scene, blur: 0, tint: 80 } },
  }
  const backdrop = resolveTheme(pictured, 'light').backdrop

  const picture = backdropDrawing(backdrop, undefined, beyondColors(false))?.picture
  const url = picture!.slice('url("'.length, -'")'.length)
  expect(decodeURIComponent(url.slice('data:image/svg+xml,'.length))).toBe(scene)
  expect(url).not.toMatch(/["'()\\\s]/)
  expect(backdropDrawing(backdrop, undefined, beyondColors(true))).toBeUndefined()
})
