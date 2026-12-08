/**
 * `fuzefront.portal.lifecycle-events` reader — release-flag contract:
 * default OFF, never throws, evaluated without a per-user context.
 */
const getBooleanValue = jest.fn()

// virtual: the reader resolves the package lazily via require(), and the
// workspace package's dist is not built for this suite.
jest.mock(
  '@fuzefront/feature-flags',
  () => ({ getClient: () => ({ getBooleanValue }) }),
  { virtual: true }
)

import {
  PORTAL_LIFECYCLE_EVENTS_FLAG,
  isPortalLifecycleEventsEnabled,
} from '../src/utils/portalLifecycleEventsFlag'

beforeEach(() => {
  getBooleanValue.mockReset()
})

describe('isPortalLifecycleEventsEnabled', () => {
  it('reads the registered key with a default of OFF', async () => {
    getBooleanValue.mockResolvedValue(true)

    await expect(isPortalLifecycleEventsEnabled()).resolves.toBe(true)

    expect(PORTAL_LIFECYCLE_EVENTS_FLAG).toBe('fuzefront.portal.lifecycle-events')
    const [key, def, ctx] = getBooleanValue.mock.calls[0]
    expect(key).toBe('fuzefront.portal.lifecycle-events')
    expect(def).toBe(false)
    expect(ctx).toEqual(expect.objectContaining({ app: 'fuzefront-security' }))
    // Environment-level decision: no per-user targeting key in the context.
    expect(ctx).not.toHaveProperty('userId')
  })

  it('returns false when the flag evaluates OFF', async () => {
    getBooleanValue.mockResolvedValue(false)
    await expect(isPortalLifecycleEventsEnabled()).resolves.toBe(false)
  })

  it('degrades to OFF when evaluation throws', async () => {
    getBooleanValue.mockRejectedValue(new Error('provider unreachable'))
    await expect(isPortalLifecycleEventsEnabled()).resolves.toBe(false)
  })
})
