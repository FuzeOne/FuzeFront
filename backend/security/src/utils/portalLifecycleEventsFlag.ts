/**
 * `fuzefront.portal.lifecycle-events` — slice 1 of
 * `docs/planning/multi-tenant-portal-architecture.md` §11.
 *
 * Gates whether the org-tree portal routes (`routes/portals.ts`) put the
 * portal's lifecycle on the transactional outbox:
 *   - create          -> `portal.created` (beside the existing `identity.org.created`)
 *   - suspend/resume  -> `identity.org.updated` (post-update snapshot, `isActive` flipped)
 *
 * OFF (default) is byte-identical to the pre-slice behavior: no extra outbox
 * rows. The flag gates event emission only — it never gates or grants access;
 * the routes' authorization stays the Permit-derived platform-admin check.
 *
 * Evaluated WITHOUT a userId on purpose: whether an event stream exists is a
 * property of the environment, not of the admin who happened to click
 * suspend. Per-user targeting would emit the event for one actor and drop it
 * for another, leaving consumers' projections inconsistent.
 *
 * Type: release. Owner: platform team (backend-engineer). Default: OFF.
 * Removal criterion: ON in every environment for 30 days with consumers
 * (ref_index, selection-list-service org projection) projecting org-tree
 * portals — then delete this module and the OFF branch in routes/portals.ts.
 *
 * Read via @fuzefront/feature-flags (OpenFeature), loaded lazily so a
 * missing/unbuilt package degrades to the fail-safe default (OFF), mirroring
 * the other *Flag.ts readers in this service.
 */

export const PORTAL_LIFECYCLE_EVENTS_FLAG = 'fuzefront.portal.lifecycle-events'

interface FlagsClient {
  getBooleanValue(key: string, def: boolean, ctx?: Record<string, unknown>): Promise<boolean>
}

function loadFlagsClient(): FlagsClient | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require('@fuzefront/feature-flags')
    return typeof mod.getClient === 'function' ? mod.getClient() : null
  } catch {
    return null
  }
}

/** Never throws; any failure degrades to OFF. */
export async function isPortalLifecycleEventsEnabled(): Promise<boolean> {
  const client = loadFlagsClient()
  if (!client) return false

  const context = {
    environment:
      process.env.NODE_ENV === 'production' ? 'prod' : process.env.FLAG_ENV || 'local',
    app: 'fuzefront-security',
  }

  try {
    return await client.getBooleanValue(PORTAL_LIFECYCLE_EVENTS_FLAG, false, context)
  } catch {
    return false
  }
}
