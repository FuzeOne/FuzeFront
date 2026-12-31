import { v4 as uuidv4 } from 'uuid'

jest.mock('../src/config/permit', () => ({
  __esModule: true,
  default: { api: {} },
}))

import { db, initializeDatabaseConnection } from '../src/config/database'
import {
  ensureConfiguredRootAdmins,
  ensureRootOrgAdmins,
  parseRootAdminEmails,
  promoteConfiguredRootAdmins,
  resolveRootAdminEmails,
  DEFAULT_ROOT_OWNER_EMAIL,
} from '../src/services/rootOrgAdmin'
import { ROOT_ORG_ID } from '../src/migrations/015_seed_root_platform_organization'

const PLATFORM_REGISTRAR_ID = '00000000-0000-0000-0000-000000000001'

beforeAll(async () => {
  initializeDatabaseConnection()
  // email_verified is owned by the security service's migration 012; a
  // backend-only test DB lacks it. Idempotent, same definition as 012.
  await db.raw('ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified boolean NOT NULL DEFAULT false')
  // email_verifications is also security-owned (012); same shape, idempotent.
  await db.raw(`CREATE TABLE IF NOT EXISTS email_verifications (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid REFERENCES users(id) ON DELETE CASCADE,
    email varchar(255) NOT NULL,
    token_hash varchar(64) NOT NULL,
    code_hash varchar(64) NOT NULL,
    expires_at timestamptz NOT NULL,
    consumed boolean NOT NULL DEFAULT false,
    created_at timestamptz DEFAULT now()
  )`)
})

function recorder() {
  const calls: Array<{ userId: string; orgId: string }> = []
  return {
    calls,
    assignOrgAdmin: async (userId: string, orgId: string) => {
      calls.push({ userId, orgId })
      return true
    },
  }
}

async function createUser(roles: string[], verified = true): Promise<string> {
  const id = uuidv4()
  await db('users').insert({
    id,
    email_verified: verified,
    email: `roa-${id.slice(0, 8)}@test.local`,
    first_name: 'Root',
    last_name: 'Admin',
    roles: JSON.stringify(roles),
    created_at: new Date(),
    updated_at: new Date(),
  })
  if (verified) await addProof(id)
  return id
}

// A completed (consumed) mailbox challenge — what confirmEmailVerification leaves.
async function addProof(userId: string): Promise<void> {
  const { email } = await db('users').where({ id: userId }).first('email')
  await db('email_verifications').insert({
    user_id: userId, email, token_hash: 't'.repeat(64), code_hash: 'c'.repeat(64),
    expires_at: new Date(Date.now() + 60_000), consumed: true,
  })
}

describe('ensureRootOrgAdmins', () => {
  it('grants root org-admin to admin users', async () => {
    const adminId = await createUser(['admin', 'user'])
    const rec = recorder()

    const granted = await ensureRootOrgAdmins({
      db,
      assignOrgAdmin: rec.assignOrgAdmin,
    })

    expect(granted).toContain(adminId)
    expect(rec.calls).toContainEqual({ userId: adminId, orgId: ROOT_ORG_ID })
  })

  // REGRESSION: migration 015 seeds the root org in Postgres only; nothing ever
  // created its Permit resource INSTANCE, so assignOrgAdminRebac targeted a
  // nonexistent `Organization:<root>` and platform admins never derived `manage`
  // (read-only on the portals directory). The bootstrap must seed the instance
  // BEFORE granting any role on it.
  it('seeds the root Organization Permit instance before granting org-admin', async () => {
    const adminId = await createUser(['admin'])
    const order: string[] = []

    const granted = await ensureRootOrgAdmins({
      db,
      ensureOrgInstance: async (orgId: string) => {
        order.push(`instance:${orgId}`)
        return true
      },
      assignOrgAdmin: async (userId: string, orgId: string) => {
        order.push(`grant:${userId}:${orgId}`)
        return true
      },
    })

    expect(granted).toContain(adminId)
    expect(order).toContain(`instance:${ROOT_ORG_ID}`)
    expect(order).toContain(`grant:${adminId}:${ROOT_ORG_ID}`)
    // The instance must exist before the role is assigned on it.
    expect(order.indexOf(`instance:${ROOT_ORG_ID}`)).toBeLessThan(
      order.indexOf(`grant:${adminId}:${ROOT_ORG_ID}`)
    )
  })

  it('does not grant to non-admin users', async () => {
    const plainId = await createUser(['user'])
    const rec = recorder()

    await ensureRootOrgAdmins({ db, assignOrgAdmin: rec.assignOrgAdmin })

    expect(rec.calls.map(c => c.userId)).not.toContain(plainId)
  })

  // SECURITY: platform-registrar is a token-only service principal created by
  // migration 014 with roles ['admin','user'] and no password_hash. Granting it
  // tree-wide org-admin would give every holder of a sealed registration token
  // administrative authority over every tenant.
  it('never grants to the platform-registrar service principal', async () => {
    const registrar = await db('users')
      .where({ id: PLATFORM_REGISTRAR_ID })
      .first()
    expect(registrar).toBeTruthy() // seeded by migration 014
    expect(String(registrar.roles)).toContain('admin')

    const rec = recorder()
    const granted = await ensureRootOrgAdmins({
      db,
      assignOrgAdmin: rec.assignOrgAdmin,
    })

    expect(granted).not.toContain(PLATFORM_REGISTRAR_ID)
    expect(rec.calls.map(c => c.userId)).not.toContain(PLATFORM_REGISTRAR_ID)
  })

  // One Permit hiccup must not leave the remaining administrators ungranted.
  it('keeps going when one grant throws', async () => {
    const a = await createUser(['admin'])
    const b = await createUser(['admin'])
    const seen: string[] = []

    const granted = await ensureRootOrgAdmins({
      db,
      assignOrgAdmin: async (userId: string) => {
        seen.push(userId)
        if (userId === a) throw new Error('permit down')
        return true
      },
    })

    expect(seen).toEqual(expect.arrayContaining([a, b]))
    expect(granted).toContain(b)
    expect(granted).not.toContain(a)
  })

  // FF-EPIC-17-S8 — the explicit `employee` marker is an ADDITIONAL grant
  // trigger, gated behind `fuzefront.identity.employee-console` (default
  // OFF). Both flag states are exercised, per the `feature-flags` skill.
  describe('FF-EPIC-17-S8 — explicit `employee` marker trigger', () => {
    it('flag OFF (default): a user with roles=[employee] is NOT granted (today unchanged)', async () => {
      const employeeOnlyId = await createUser(['employee'])
      const rec = recorder()

      const granted = await ensureRootOrgAdmins({
        db,
        assignOrgAdmin: rec.assignOrgAdmin,
        isEmployeeTriggerEnabled: async () => false,
      })

      expect(granted).not.toContain(employeeOnlyId)
      expect(rec.calls.map(c => c.userId)).not.toContain(employeeOnlyId)
    })

    it('flag ON: a user with roles=[employee] IS granted root org-admin', async () => {
      const employeeOnlyId = await createUser(['employee'])
      const rec = recorder()

      const granted = await ensureRootOrgAdmins({
        db,
        assignOrgAdmin: rec.assignOrgAdmin,
        isEmployeeTriggerEnabled: async () => true,
      })

      expect(granted).toContain(employeeOnlyId)
      expect(rec.calls).toContainEqual({ userId: employeeOnlyId, orgId: ROOT_ORG_ID })
    })

    it('flag ON: legacy admin-role users are still granted (back-compat unaffected)', async () => {
      const adminId = await createUser(['admin'])
      const rec = recorder()

      const granted = await ensureRootOrgAdmins({
        db,
        assignOrgAdmin: rec.assignOrgAdmin,
        isEmployeeTriggerEnabled: async () => true,
      })

      expect(granted).toContain(adminId)
    })

    it('flag ON: a plain user (roles=[user]) is still NOT granted', async () => {
      const plainId = await createUser(['user'])
      const rec = recorder()

      const granted = await ensureRootOrgAdmins({
        db,
        assignOrgAdmin: rec.assignOrgAdmin,
        isEmployeeTriggerEnabled: async () => true,
      })

      expect(granted).not.toContain(plainId)
    })

    it('defaults isEmployeeTriggerEnabled to the real flag reader when not overridden (no override ⇒ OFF fail-safe)', async () => {
      // No `@fuzefront/feature-flags` package resolvable in the unit-test
      // environment ⇒ isEmployeeConsoleEnabled() resolves its documented
      // fail-safe default: OFF. This proves the wiring falls back safely
      // WITHOUT the caller having to inject anything.
      const employeeOnlyId = await createUser(['employee'])
      const rec = recorder()

      const granted = await ensureRootOrgAdmins({
        db,
        assignOrgAdmin: rec.assignOrgAdmin,
      })

      expect(granted).not.toContain(employeeOnlyId)
    })
  })
})

async function userRoles(id: string): Promise<string[]> {
  const row = await db('users').where({ id }).first()
  return typeof row.roles === 'string' ? JSON.parse(row.roles) : row.roles
}

async function rootMembership(userId: string) {
  return db('organization_memberships')
    .where({ user_id: userId, organization_id: ROOT_ORG_ID })
    .first()
}

async function emailOf(id: string): Promise<string> {
  return (await db('users').where({ id }).first()).email
}

describe('configured root admins (PLATFORM_ROOT_ADMIN_EMAILS)', () => {
  // Every test that adopts ownership must hand it back, or later tests (and the
  // dev-seed exemption keyed on the root owner) see a leaked owner.
  afterEach(async () => {
    await db('organizations')
      .where({ id: ROOT_ORG_ID })
      .update({ owner_id: PLATFORM_REGISTRAR_ID })
  })

  it('parses a comma list: trims, lowercases, dedupes, drops non-emails', () => {
    expect(
      parseRootAdminEmails(' A@x.io, a@x.io ,,nope, b@y.io ')
    ).toEqual(['a@x.io', 'b@y.io'])
    expect(parseRootAdminEmails('')).toEqual([])
    expect(parseRootAdminEmails(undefined)).toEqual([])
  })

  it('promotes a listed user: admin role, root owner membership, root ownership', async () => {
    const id = await createUser(['user'])
    const email = await emailOf(id)

    // Match is case-insensitive on the stored email.
    const ids = await promoteConfiguredRootAdmins(db, [email.toLowerCase()], email.toLowerCase())

    expect(ids).toEqual([id])
    expect(await userRoles(id)).toEqual(['user', 'admin'])
    expect(await rootMembership(id)).toMatchObject({ role: 'owner', status: 'active' })
    const root = await db('organizations').where({ id: ROOT_ORG_ID }).first()
    expect(root.owner_id).toBe(id)
  })

  it('SECURITY: an UNVERIFIED account with a listed (or owner) e-mail gets no admin, membership or ownership', async () => {
    const id = await createUser(['user'], false)
    const email = await emailOf(id)

    const ids = await promoteConfiguredRootAdmins(db, [email], email)

    expect(ids).toEqual([])
    expect(await userRoles(id)).toEqual(['user'])
    expect(await rootMembership(id)).toBeUndefined()
    const root = await db('organizations').where({ id: ROOT_ORG_ID }).first()
    expect(root.owner_id).toBe(PLATFORM_REGISTRAR_ID)

    // Verified bit alone (e.g. a stale degrade-mode signup) is not enough for a
    // custom owner: it needs a completed challenge on record.
    await db('users').where({ id }).update({ email_verified: true })
    expect(await promoteConfiguredRootAdmins(db, [email], email)).toEqual([])
    await addProof(id)
    expect(await promoteConfiguredRootAdmins(db, [email], email)).toEqual([id])
  })

  it('upgrades an existing root `member` membership to owner and is idempotent', async () => {
    const id = await createUser(['user'])
    await db('organization_memberships').insert({
      id: uuidv4(),
      user_id: id,
      organization_id: ROOT_ORG_ID,
      role: 'member',
      status: 'active',
    })
    const email = await emailOf(id)

    await promoteConfiguredRootAdmins(db, [email])
    await promoteConfiguredRootAdmins(db, [email])

    expect(await userRoles(id)).toEqual(['user', 'admin'])
    const rows = await db('organization_memberships').where({
      user_id: id,
      organization_id: ROOT_ORG_ID,
    })
    expect(rows).toHaveLength(1)
    expect(rows[0].role).toBe('owner')
  })

  it('does not promote unlisted users', async () => {
    const listed = await createUser(['user'])
    const other = await createUser(['user'])

    await promoteConfiguredRootAdmins(db, [await emailOf(listed)])

    expect(await userRoles(other)).toEqual(['user'])
    expect(await rootMembership(other)).toBeUndefined()
  })

  it('never takes root ownership from a human who already holds it', async () => {
    const humanOwner = await createUser(['admin'])
    await db('organizations')
      .where({ id: ROOT_ORG_ID })
      .update({ owner_id: humanOwner })
    const listed = await createUser(['user'])

    await promoteConfiguredRootAdmins(db, [await emailOf(listed)])

    const root = await db('organizations').where({ id: ROOT_ORG_ID }).first()
    expect(root.owner_id).toBe(humanOwner)
  })

  // SECURITY: listing the registrar's email must not make the token-only
  // principal a root admin by the back door.
  it('ignores the platform-registrar even if its email is listed', async () => {
    const ids = await promoteConfiguredRootAdmins(db, [
      'platform-registrar@fuzefront.internal',
    ])
    expect(ids).toEqual([])
  })

  it('is a no-op for a listed email with no account yet', async () => {
    expect(await promoteConfiguredRootAdmins(db, ['nobody-yet@test.local'])).toEqual([])
  })

  it('ensureRootOrgAdmins grants a listed user org-admin in the same pass', async () => {
    const id = await createUser(['user'])
    const rec = recorder()

    const granted = await ensureRootOrgAdmins({
      db,
      assignOrgAdmin: rec.assignOrgAdmin,
      isEmployeeTriggerEnabled: async () => false,
      rootAdminEmails: [await emailOf(id)],
    })

    expect(granted).toContain(id)
    expect(rec.calls).toContainEqual({ userId: id, orgId: ROOT_ORG_ID })
  })

  it('ensureConfiguredRootAdmins grants only the listed users', async () => {
    const listed = await createUser(['user'])
    const otherAdmin = await createUser(['admin'])
    const rec = recorder()

    const granted = await ensureConfiguredRootAdmins({
      db,
      assignOrgAdmin: rec.assignOrgAdmin,
      rootAdminEmails: [await emailOf(listed)],
    })

    expect(granted).toEqual([listed])
    expect(rec.calls.map(c => c.userId)).not.toContain(otherAdmin)
  })

  it('ensureConfiguredRootAdmins seeds the root Permit instance before granting', async () => {
    const listed = await createUser(['user'])
    const order: string[] = []

    await ensureConfiguredRootAdmins({
      db,
      rootAdminEmails: [await emailOf(listed)],
      ensureOrgInstance: async (orgId: string) => {
        order.push(`instance:${orgId}`)
        return true
      },
      assignOrgAdmin: async (userId: string, orgId: string) => {
        order.push(`grant:${userId}:${orgId}`)
        return true
      },
    })

    expect(order.indexOf(`instance:${ROOT_ORG_ID}`)).toBeGreaterThanOrEqual(0)
    expect(order.indexOf(`instance:${ROOT_ORG_ID}`)).toBeLessThan(
      order.indexOf(`grant:${listed}:${ROOT_ORG_ID}`)
    )
  })
})

describe('root owner is part of the deployment bootstrap (ROOT_OWNER_EMAIL)', () => {
  const OLD = process.env.ROOT_OWNER_EMAIL
  const OLD_ADMINS = process.env.PLATFORM_ROOT_ADMIN_EMAILS

  // Custom (test) owners are only trusted when mailbox proof is enforced.
  beforeEach(() => {
    process.env.REQUIRE_EMAIL_VERIFICATION = 'true'
    process.env.EMAIL_SERVICE_URL = 'http://email-service.test'
  })

  afterEach(async () => {
    delete process.env.REQUIRE_EMAIL_VERIFICATION
    delete process.env.EMAIL_SERVICE_URL
    if (OLD === undefined) delete process.env.ROOT_OWNER_EMAIL
    else process.env.ROOT_OWNER_EMAIL = OLD
    if (OLD_ADMINS === undefined) delete process.env.PLATFORM_ROOT_ADMIN_EMAILS
    else process.env.PLATFORM_ROOT_ADMIN_EMAILS = OLD_ADMINS
    await db('organizations')
      .where({ id: ROOT_ORG_ID })
      .update({ owner_id: PLATFORM_REGISTRAR_ID })
  })

  it('resolveRootAdminEmails: owner first, default when unset, fail-closed when invalid, deduped with the admin list', () => {
    expect(resolveRootAdminEmails(undefined, undefined)).toEqual([DEFAULT_ROOT_OWNER_EMAIL])
    // Set but not an e-mail fails CLOSED: no owner, never the default.
    expect(resolveRootAdminEmails('', 'not-an-email')).toEqual([])
    expect(resolveRootAdminEmails('b@y.io', 'not-an-email')).toEqual(['b@y.io'])
    // Trusted while mailbox proof is enforced (beforeEach)…
    expect(resolveRootAdminEmails('b@y.io, O@x.io', ' O@x.io ')).toEqual(['o@x.io', 'b@y.io'])
    // …ignored while verification is degraded; the default owner still counts.
    delete process.env.REQUIRE_EMAIL_VERIFICATION
    expect(resolveRootAdminEmails('b@y.io', ' O@x.io ')).toEqual(['b@y.io'])
    expect(resolveRootAdminEmails('b@y.io', undefined)).toEqual([DEFAULT_ROOT_OWNER_EMAIL, 'b@y.io'])
  })

  it('fresh deployment: owner signs in after migrations -> boot step makes them root owner + admin + org-admin, no override injected', async () => {
    const id = await createUser(['user'])
    process.env.ROOT_OWNER_EMAIL = await emailOf(id)
    delete process.env.PLATFORM_ROOT_ADMIN_EMAILS
    const rec = recorder()

    expect((await db('organizations').where({ id: ROOT_ORG_ID }).first()).owner_id).toBe(
      PLATFORM_REGISTRAR_ID
    )
    const granted = await ensureConfiguredRootAdmins({
      db,
      assignOrgAdmin: rec.assignOrgAdmin,
      ensureOrgInstance: async () => true,
    })

    expect(granted).toContain(id)
    expect((await db('organizations').where({ id: ROOT_ORG_ID }).first()).owner_id).toBe(id)
    expect(await rootMembership(id)).toMatchObject({ role: 'owner', status: 'active' })
    expect(await userRoles(id)).toEqual(['user', 'admin'])
    expect(rec.calls).toContainEqual({ userId: id, orgId: ROOT_ORG_ID })
  })

  it('existing deployment: second run changes nothing (idempotent)', async () => {
    const id = await createUser(['user'])
    process.env.ROOT_OWNER_EMAIL = await emailOf(id)
    const rec = recorder()
    const deps = { db, assignOrgAdmin: rec.assignOrgAdmin, ensureOrgInstance: async () => true }

    await ensureConfiguredRootAdmins(deps)
    await ensureConfiguredRootAdmins(deps)

    expect(await userRoles(id)).toEqual(['user', 'admin'])
    expect(
      await db('organization_memberships').where({ user_id: id, organization_id: ROOT_ORG_ID })
    ).toHaveLength(1)
    expect((await db('organizations').where({ id: ROOT_ORG_ID }).first()).owner_id).toBe(id)
  })

  it('owner absent: the registrar is never granted anything and keeps no new authority', async () => {
    process.env.ROOT_OWNER_EMAIL = `nobody-${uuidv4().slice(0, 8)}@test.local`
    const rec = recorder()

    const granted = await ensureConfiguredRootAdmins({
      db,
      assignOrgAdmin: rec.assignOrgAdmin,
      ensureOrgInstance: async () => true,
    })

    expect(granted).toEqual([])
    expect(rec.calls.map(c => c.userId)).not.toContain(PLATFORM_REGISTRAR_ID)
  })

  it('registrar already recorded as owner is repaired to the real owner once they exist', async () => {
    const early = await createUser(['user']) // an older, unrelated user
    const id = await createUser(['user'])
    process.env.ROOT_OWNER_EMAIL = await emailOf(id)
    await db('organizations').where({ id: ROOT_ORG_ID }).update({ owner_id: PLATFORM_REGISTRAR_ID })

    await ensureConfiguredRootAdmins({
      db,
      assignOrgAdmin: recorder().assignOrgAdmin,
      ensureOrgInstance: async () => true,
    })

    const root = await db('organizations').where({ id: ROOT_ORG_ID }).first()
    expect(root.owner_id).toBe(id)
    expect(root.owner_id).not.toBe(early)
  })

  it('a configured admin who signs in FIRST does not take root ownership; the owner adopts it later', async () => {
    const admin = await createUser(['user'])
    const owner = await createUser(['user'])
    const adminEmail = await emailOf(admin)
    const ownerEmail = await emailOf(owner)
    process.env.ROOT_OWNER_EMAIL = ownerEmail
    process.env.PLATFORM_ROOT_ADMIN_EMAILS = adminEmail
    await db('organizations').where({ id: ROOT_ORG_ID }).update({ owner_id: PLATFORM_REGISTRAR_ID })
    const deps = { db, assignOrgAdmin: recorder().assignOrgAdmin, ensureOrgInstance: async () => true }

    // Owner's row not present yet: simulate by listing only the admin as existing
    await promoteConfiguredRootAdmins(db, [adminEmail], ownerEmail)
    let root = await db('organizations').where({ id: ROOT_ORG_ID }).first()
    expect(root.owner_id).toBe(PLATFORM_REGISTRAR_ID) // admin promoted, NOT owner
    expect(await userRoles(admin)).toContain('admin')

    await ensureConfiguredRootAdmins(deps)
    root = await db('organizations').where({ id: ROOT_ORG_ID }).first()
    expect(root.owner_id).toBe(owner)
  })
})
