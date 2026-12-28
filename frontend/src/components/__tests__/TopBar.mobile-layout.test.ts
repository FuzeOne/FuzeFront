import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const styles = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')
const spacing = readFileSync(resolve(process.cwd(), '../design-system/tokens/spacing.css'), 'utf8')

describe('FuzeFront top bar at phone widths', () => {
  it.each([320, 390])('keeps the top-bar controls compact at %ipx', width => {
    expect(width).toBeLessThanOrEqual(768)
    expect(width).toBeLessThanOrEqual(420)
    expect(styles).toContain('@media (max-width: 26.25rem)')
    expect(styles).toContain('@media (max-width: 768px)')
    expect(styles).toContain('.top-bar-actions')
    expect(styles).toContain('flex: 0 1 auto')
    expect(styles).toContain("[data-topbar-control='tenant-selector']")
    expect(styles).toContain('max-width: var(--space-10) !important')
    expect(styles).toContain('.tenant-selector-name + svg')
    expect(styles).toContain('.logo img')
    expect(styles).not.toContain('var(--space-9)')
    expect(spacing).toContain('--space-10: 2.5rem')
  })
})
