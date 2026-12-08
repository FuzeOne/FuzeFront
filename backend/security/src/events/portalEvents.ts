import type { Knex } from 'knex'
import { enqueueEvent } from '@fuzefront/core'
import { TOPICS } from '@fuzefront/shared/kafka'
import { v4 as uuidv4 } from 'uuid'

/**
 * Org-tree portal lifecycle events (slice 1 of
 * `docs/planning/multi-tenant-portal-architecture.md` §11, flag
 * `fuzefront.portal.lifecycle-events`).
 *
 * A portal is an organization (child of the platform root) carrying a
 * `organization_portal_attributes` row, so its lifecycle maps onto events that
 * already have frozen schemas and live consumers — no new topic:
 *   - `portal.created`        (`shared/src/kafka/schemas/portal.created.ts`)
 *                             projected by `ref_index` (packages/identity).
 *   - `identity.org.updated`  (`shared/src/kafka/schemas/identity.org.updated.ts`)
 *                             projected by every org-state consumer, e.g.
 *                             selection-list-service's org projection.
 *
 * Both are written through the transactional outbox: every function here MUST
 * be called with the same transaction that performs the state change, so the
 * event commits or rolls back with it (data-consistency standard §3). Never a
 * direct producer call.
 *
 * Ids are the bare storage-form UUIDs every `identity.*` / `portal.*` schema
 * declares (`z.string().uuid()`); `ref_index` keys on that form. The field
 * names carry the referent type, so no id here is a polymorphic reference.
 * A portal's identity IS its organization's UUID, so `portalId === organizationId`
 * in storage form for org-tree portals (FF-EPIC-17: no separate portal entity).
 * On the wire the two keep distinct types — `prt_<uuid>` for the portal,
 * `org_<uuid>` for the org — and `ref_index` keys both on the storage UUID, so
 * `assertRefExists('portal', 'prt_<uuid>')` resolves once this event is
 * projected (docs/planning/multi-tenant-portal-architecture.md §1).
 */

export interface PortalCreatedInput {
  organizationId: string
  slug: string
  ownerEmail: string
  status: 'provisioning' | 'provisioned-pending-invite' | 'active' | 'suspended'
}

/** Enqueue `portal.created` for an org-tree portal. Same-transaction only. */
export async function emitPortalCreated(
  trx: Knex.Transaction,
  input: PortalCreatedInput
): Promise<void> {
  await enqueueEvent(
    trx,
    TOPICS.PORTAL_CREATED,
    {
      portalId: input.organizationId,
      slug: input.slug,
      organizationId: input.organizationId,
      ownerEmail: input.ownerEmail,
      status: input.status,
    },
    `portal-created-${input.organizationId}`
  )
}

/** The subset of an `organizations` row the org snapshot is built from. */
export interface OrganizationRowSnapshotSource {
  id: string
  slug: string
  name: string
  type: string
  parent_id: string | null
  owner_id: string | null
  is_active: boolean
}

/**
 * Enqueue `identity.org.updated` carrying the POST-update snapshot of a portal
 * org whose `is_active` was just flipped by suspend/resume. Same shape as the
 * org PATCH route's event (`routes/organizations.ts`), so consumers need no
 * portal-specific handling. Same-transaction only; pass the row re-read
 * inside that transaction.
 */
export async function emitPortalOrgUpdated(
  trx: Knex.Transaction,
  org: OrganizationRowSnapshotSource
): Promise<void> {
  await enqueueEvent(
    trx,
    TOPICS.IDENTITY_ORG_UPDATED,
    {
      organizationId: org.id,
      slug: org.slug,
      name: org.name,
      type: org.type,
      parentId: org.parent_id ?? null,
      ownerId: org.owner_id ?? null,
      isActive: !!org.is_active,
    },
    `identity-org-updated-${uuidv4()}`
  )
}
