import type { Knex } from 'knex'
import { ROOT_ORG_ID } from '../migrations/014_seed_root_platform_organization'
import { logger } from '../lib/logger'

/**
 * Root platform organization — owner bootstrap.
 *
 * WHY THIS EXISTS
 * ---------------
 * Migrations 014 / 020 run exactly once, BEFORE any human exists on a new
 * deployment. 014 has to seed the root org with SOME `owner_id` (the column is
 * NOT NULL) and the only user at that moment is the token-only
 * `platform-registrar` service principal — so the root org ended up owned by a
 * principal nobody can log in as, and nothing ever corrected it once the real
 * owner first signed in (knex does not re-run migrations).
 *
 * This is the self-correcting half: an idempotent step that runs on every boot
 * AND at the moment the configured owner's `users` row is first created
 * (services/oidc.ts). Once the configured owner exists it
 *   1. repairs `organizations.owner_id` when it is still the registrar
 *      placeholder (a HUMAN owner is never displaced),
 *   2. guarantees an active `owner` membership on the root org,
 *   3. grants the `admin` role (the trigger the host backend's
 *      `ensureRootOrgAdmins` turns into the Permit root `org-admin` ReBAC
 *      grant — that Permit write stays in the host, which holds the Permit
 *      client; it picks the user up on boot and on its 5-minute interval).
 *
 * The registrar is NEVER made owner here and is never matched as the owner.
 *
 * TRUST ANCHOR: matching is by VERIFIED e-mail (`users.email_verified = true`;
 * an unverified account with the configured address is never matched). Same caveat as
 * backend/src/services/rootOrgAdmin.ts — the configured e-mail must belong to
 * an account pre-created in Authentik (authentik/blueprints), otherwise whoever
 * registers it first becomes root.
 *
 * Mirrored (host side) by backend/src/services/rootOrgAdmin.ts, which treats
 * ROOT_OWNER_EMAIL as the first configured root admin.
 */

export const PLATFORM_REGISTRAR_ID = '00000000-0000-0000-0000-000000000001'
/** Not a secret — it is the repo's CODEOWNER. Overridden by ROOT_OWNER_EMAIL. */
export const DEFAULT_ROOT_OWNER_EMAIL = 'izzy.weinberg@gmail.com'

/**
 * Unset/blank -> the default owner. A value that IS set but is not an e-mail
 * (typo, unexpanded variable) fails CLOSED: '' (nobody is the owner) plus an
 * error log, never a silent fallback to an address the operator did not set.
 */
export function resolveRootOwnerEmail(
  raw: string | undefined = process.env.ROOT_OWNER_EMAIL
): string {
  const v = (raw ?? '').trim().toLowerCase()
  if (v === '') return DEFAULT_ROOT_OWNER_EMAIL
  if (v.includes('@')) return v
  logger.error('rootOwner: ROOT_OWNER_EMAIL is set but is not an e-mail address — no root owner will be bootstrapped')
  return ''
}

export interface RootOwnerResult {
  /** Id of the configured owner's user row, or null when it does not exist yet. */
  ownerId: string | null
  /** True when any row was changed by this run. */
  changed: boolean
}

function rolesOf(user: { roles: unknown }): string[] {
  const r = typeof user.roles === 'string' ? JSON.parse(user.roles) : user.roles
  return Array.isArray(r) ? r : []
}

/**
 * True when `userId` completed (consumed) an e-mail challenge for `email`.
 * Only confirmEmailVerification consumes a row, so this is proof of mailbox
 * control, unlike the `email_verified` bit which degrade mode sets freely.
 */
export async function hasMailboxProof(db: Knex, userId: string, email: string): Promise<boolean> {
  if (!(await db.schema.hasTable('email_verifications'))) return false
  const row = await db('email_verifications')
    .where({ user_id: userId, consumed: true })
    .whereRaw('lower(email) = lower(?)', [email])
    .first('id')
  return !!row
}

/** Mirrors AuthentikIdentityProvider.emailVerificationEnabled (kept local to avoid an import cycle). */
export function mailboxProofEnforced(): boolean {
  return (
    process.env.REQUIRE_EMAIL_VERIFICATION === 'true' &&
    !!(process.env.EMAIL_SERVICE_URL && process.env.EMAIL_SERVICE_URL.trim())
  )
}

/**
 * Idempotent. Never throws for an absent root org / absent owner (logged skip).
 * `email` defaults to ROOT_OWNER_EMAIL. Accepts a transaction.
 */
export async function ensureRootOwner(
  db: Knex,
  email: string = resolveRootOwnerEmail()
): Promise<RootOwnerResult> {
  if (!email) return { ownerId: null, changed: false }
  // `email_verified` is only mailbox PROOF when verification is enforced. In
  // degrade mode signup auto-verifies, so anyone could register a custom
  // configured address and inherit root. The default owner is pre-reserved in
  // the IdP and cannot be self-registered, so only it is adoptable there.
  if (!mailboxProofEnforced() && email !== DEFAULT_ROOT_OWNER_EMAIL) {
    logger.warn(
      'rootOwner: custom ROOT_OWNER_EMAIL is not adopted while e-mail verification is degraded; set REQUIRE_EMAIL_VERIFICATION=true + EMAIL_SERVICE_URL'
    )
    return { ownerId: null, changed: false }
  }
  const root = await db('organizations').where({ id: ROOT_ORG_ID }).first()
  if (!root) {
    logger.info({ rootOrgId: ROOT_ORG_ID }, 'rootOwner: root org absent — nothing to own')
    return { ownerId: null, changed: false }
  }

  const owner = await db('users')
    .whereRaw('lower(email) = lower(?)', [email])
    .whereNot({ id: PLATFORM_REGISTRAR_ID })
    // Only a VERIFIED e-mail may claim root. An unverified self-signup that
    // happens to use the configured address must never inherit ownership/admin.
    .where({ email_verified: true })
    .first()
  if (!owner) {
    logger.info('rootOwner: configured owner has no verified user row yet — will adopt on first sign-in')
    return { ownerId: null, changed: false }
  }
  // A custom owner also needs a COMPLETED mailbox challenge on record:
  // `email_verified` may have been set by an earlier degrade-mode signup and
  // would otherwise be trusted once verification is switched on.
  if (email !== DEFAULT_ROOT_OWNER_EMAIL && !(await hasMailboxProof(db, owner.id, email))) {
    logger.warn(
      { ownerId: owner.id },
      'rootOwner: custom owner has no completed e-mail challenge on record — not adopting'
    )
    return { ownerId: null, changed: false }
  }

  let changed = false

  // (1) Repair the placeholder owner only. Never displace a human.
  const adopted = await db('organizations')
    .where({ id: ROOT_ORG_ID, owner_id: PLATFORM_REGISTRAR_ID })
    .update({ owner_id: owner.id, updated_at: new Date() })
  if (adopted > 0) {
    changed = true
    logger.info({ ownerId: owner.id }, 'rootOwner: root ownership moved off registrar')
  } else if (root.owner_id !== owner.id) {
    logger.info(
      { currentOwnerId: root.owner_id, configuredOwnerId: owner.id },
      'rootOwner: root already owned by another user — not displacing'
    )
  }

  // (2) Active `owner` membership (upsert; no-op when already correct).
  const membership = await db.raw(
    `INSERT INTO organization_memberships
       (id, user_id, organization_id, role, status, joined_at, permissions, metadata)
     VALUES (gen_random_uuid(), ?, ?, 'owner', 'active', NOW(), '{}'::jsonb, '{}'::jsonb)
     ON CONFLICT (user_id, organization_id)
       DO UPDATE SET role = 'owner', status = 'active'
       WHERE organization_memberships.role <> 'owner'
          OR organization_memberships.status <> 'active'`,
    [owner.id, ROOT_ORG_ID]
  )
  if (((membership as { rowCount?: number }).rowCount ?? 0) > 0) changed = true

  // (3) Root-admin authority: the `admin` role (additive; no role is removed).
  const roles = rolesOf(owner)
  if (!roles.includes('admin')) {
    await db('users')
      .where({ id: owner.id })
      .update({ roles: JSON.stringify([...roles, 'admin']), updated_at: new Date() })
    changed = true
  }

  if (changed) logger.info({ ownerId: owner.id }, 'rootOwner: root owner bootstrap applied')
  return { ownerId: owner.id, changed }
}

/**
 * Called right after a user row is created. Cheap no-op for everyone but the
 * configured owner; never throws (a sign-in must not fail on this) — the boot
 * step and the host's interval re-run it.
 */
export async function ensureRootOwnerIfConfigured(
  db: Knex,
  userEmail: string
): Promise<void> {
  try {
    const owner = resolveRootOwnerEmail()
    if (!owner || userEmail.trim().toLowerCase() !== owner) return
    await ensureRootOwner(db)
  } catch (err) {
    logger.error(
      { err: (err as Error).message },
      'rootOwner: bootstrap on user creation failed (non-fatal)'
    )
  }
}

/**
 * Same as ensureRootOwnerIfConfigured, keyed by user id. Call it wherever a
 * user's `email_verified` flips to true: the bootstrap matches VERIFIED e-mails
 * only, so the owner's first (unverified) sign-up is a no-op and the adoption
 * has to happen at verification time. Never throws.
 */
export async function ensureRootOwnerForUserId(db: Knex, userId: string): Promise<void> {
  try {
    const row = await db('users').where({ id: userId }).first('email')
    if (row?.email) await ensureRootOwnerIfConfigured(db, String(row.email))
  } catch (err) {
    logger.error(
      { err: (err as Error).message },
      'rootOwner: bootstrap on email verification failed (non-fatal)'
    )
  }
}
