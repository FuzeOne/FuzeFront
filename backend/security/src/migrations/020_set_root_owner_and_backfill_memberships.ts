import type { Knex } from 'knex'
import { ROOT_ORG_ID } from './014_seed_root_platform_organization'

/**
 * FF-EPIC-17 — security-service copy of
 * `backend/src/migrations/029_set_root_owner_and_backfill_memberships.ts`
 * (mirror per the epic's "mirror into the non-live backend copy" DoD). See that
 * file's header for the full #750 write-up.
 *
 * The two remaining halves of #750 that the additive root seed left open:
 *   (1) an EXPLICIT platform owner on the root org (the additive seed set the
 *       registrar/oldest user, not a person), and
 *   (2) universal root membership (migration 015's step (a) skipped while …010
 *       was absent and knex will not re-run it, so every human is still a GUEST
 *       of root).
 *
 * Idempotent; NEVER throws — an absent root is a logged skip (its creation is
 * owned by the additive seed / 014), not an error.
 */

const PLATFORM_REGISTRAR_ID = '00000000-0000-0000-0000-000000000001'
// The platform owner. Overridable via env for non-prod / future handoff; the
// default names the current owner so prod resolves deterministically even
// before that env is wired. Not a secret (it is the repo's CODEOWNER).
const DEFAULT_ROOT_OWNER_EMAIL = 'izzy.weinberg@gmail.com'

interface UserRow {
  id: string
}

/**
 * The configured owner ONLY (ROOT_OWNER_EMAIL, else the documented default).
 *
 * There is deliberately NO fallback to "the oldest user" or to the
 * `platform-registrar` service principal. The registrar is a token-only
 * identity: making it root owner is a privilege problem, and "oldest user" on a
 * fresh deployment IS the registrar. When the owner does not exist yet (a new
 * deployment: migrations run before any human signs in) this returns undefined
 * and the owner step is skipped; the idempotent boot / first-sign-in bootstrap
 * (services/rootOwnerBootstrap.ts) assigns ownership once their user row exists.
 * A migration runs once and cannot self-correct.
 */
async function resolveOwner(knex: Knex): Promise<UserRow | undefined> {
  const email = process.env.ROOT_OWNER_EMAIL || DEFAULT_ROOT_OWNER_EMAIL
  // Only a VERIFIED e-mail may be adopted as owner. `email_verified` is created
  // by the security service's migration 012; when it does not exist yet nobody
  // can be verified, so fail closed (the boot bootstrap adopts the owner later).
  if (!(await knex.schema.hasColumn('users', 'email_verified'))) return undefined
  const owner: UserRow | undefined = await knex('users')
    .whereRaw('lower(email) = lower(?)', [email])
    .whereNot({ id: PLATFORM_REGISTRAR_ID })
    .where({ email_verified: true })
    .first()
  if (!owner || email.toLowerCase() === DEFAULT_ROOT_OWNER_EMAIL) return owner
  // A CUSTOM owner also needs a completed (consumed) mailbox challenge:
  // degrade-mode signup sets `email_verified` without proof. Without one, the
  // boot bootstrap adopts the owner later, once they verify.
  if (!(await knex.schema.hasTable('email_verifications'))) return undefined
  const proof = await knex('email_verifications')
    .where({ user_id: owner.id, consumed: true })
    .whereRaw('lower(email) = lower(?)', [email])
    .first('id')
  return proof ? owner : undefined
}

export async function up(knex: Knex): Promise<void> {
  const owner = await resolveOwner(knex)
  if (!owner) {
    console.log(
      '[020] configured root owner has no user row yet — skipping the owner step ' +
        '(the boot / first-sign-in bootstrap assigns it); backfilling members only'
    )
  }

  const root = await knex('organizations').where({ id: ROOT_ORG_ID }).first()
  if (!root) {
    console.log(
      `[020] root organization ${ROOT_ORG_ID} is absent — skipping owner/backfill. ` +
        'Its creation is owned by the additive root seed / 014; this migration runs the ' +
        'owner + membership backfill once that row exists. No changes made.'
    )
    return
  }

  if (owner) {
    if (root.owner_id !== owner.id) {
      await knex('organizations').where({ id: ROOT_ORG_ID }).update({ owner_id: owner.id })
      console.log(`[020] set root ${ROOT_ORG_ID} owner_id ${root.owner_id ?? '<null>'} -> ${owner.id}`)
    }

    await knex.raw(
      `INSERT INTO organization_memberships
         (id, user_id, organization_id, role, status, joined_at, permissions, metadata)
       VALUES (gen_random_uuid(), ?, ?, 'owner', 'active', NOW(), '{}'::jsonb, '{}'::jsonb)
       ON CONFLICT (user_id, organization_id)
         DO UPDATE SET role = 'owner', status = 'active'`,
      [owner.id, ROOT_ORG_ID]
    )
  }

  const backfill = await knex.raw(
    `INSERT INTO organization_memberships
       (id, user_id, organization_id, role, status, joined_at, permissions, metadata)
     SELECT gen_random_uuid(), u.id, ?, 'member', 'active', NOW(), '{}'::jsonb, '{}'::jsonb
       FROM users u
      WHERE NOT EXISTS (
        SELECT 1 FROM organization_memberships om
         WHERE om.user_id = u.id AND om.organization_id = ?
      )
     ON CONFLICT (user_id, organization_id) DO NOTHING`,
    [ROOT_ORG_ID, ROOT_ORG_ID]
  )
  const inserted = (backfill as { rowCount?: number }).rowCount ?? 0
  console.log(`[020] root owner=${owner?.id ?? '<not yet created>'}; backfilled ${inserted} member row(s)`)
}

export async function down(_knex: Knex): Promise<void> {
  // Intentionally irreversible — same rationale as migration 014's down().
}
