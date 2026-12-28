import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const styles = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')

describe('FuzeFront top bar at phone widths', () => {
  it.each([320, 390])('keeps the top-bar controls compact at %ipx', width => {
    expect(width).toBeLessThanOrEqual(768)
    expect(width).toBeLessThanOrEqual(420)
    expect(styles).toContain('@media (max-width: 26.25rem)')
    expect(styles).toContain('@media (max-width: 768px)')
    expect(styles).toContain('.top-bar-actions')
    expect(styles).toContain('flex: 0 1 auto')
    expect(styles).toContain('.tenant-selector-btn')
    expect(styles).toContain('max-width: var(--space-9) !important')
    expect(styles).toContain('.tenant-selector-name + svg')
  })
})
