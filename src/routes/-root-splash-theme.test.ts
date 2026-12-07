// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// #463: runs the splash screen's inline script, as written in __root.tsx, for a
// stored theme and inspects the DOM it builds.
const source = readFileSync(resolve(__dirname, '__root.tsx'), 'utf8')
const splashScript = source
  .split('wrapInlineScript(`')
  .find((chunk) => chunk.includes("d.id = 'splash-screen'"))!
  .split('`),')[0]
  .replace('${THEME_STORAGE_KEY}', 'claude-theme')
  .replace('${DEFAULT_THEME}', 'matrix')

function renderSplash(theme: string) {
  localStorage.setItem('claude-theme', theme)
  new Function(splashScript)()
  const splash = document.getElementById('splash-screen')!
  return {
    background: splash.style.background,
    html: splash.innerHTML,
    banner: splash
      .querySelector('img[alt="Hermes Switch UI"]')!
      .getAttribute('src'),
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  document.body.innerHTML = ''
  localStorage.clear()
})

describe('splash screen Matrix themes', () => {
  it('uses Matrix green on the dark banner for matrix', () => {
    const splash = renderSplash('matrix')

    expect(splash.background).toBe('rgb(2, 8, 4)')
    expect(splash.html).toContain('#00ff41')
    expect(splash.banner).toBe('/claude-banner.png')
  })

  it('uses a light background and the light banner for matrix-light', () => {
    const splash = renderSplash('matrix-light')

    expect(splash.background).toBe('rgb(244, 255, 246)')
    expect(splash.html).toContain('#00832a')
    expect(splash.banner).toBe('/claude-banner-light.png')
  })
})
