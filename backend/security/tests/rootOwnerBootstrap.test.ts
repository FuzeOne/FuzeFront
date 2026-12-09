/**
 * Root owner bootstrap — real-DB test (own scratch DB; skips when no Postgres,
 * same pattern as migrations.setRootOwnerAndBackfill.test.ts). Each scenario is
 * rolled back. Scenarios: fresh deployment, existing deployment (idempotent),
 * owner absent (registrar never owns), registrar-owned root repaired.
 */
import path from 'path'
import { v4 as uuidv4 } from 'uuid'
import { Client } from 'pg'

const HOST = process.env.DB_HOST || 'localhost'
const PORT = parseInt(process.env.DB_PORT || '5432')
const USER = process.env.DB_USER || 'fuzeinfra'
const PASSWORD = process.env.DB_PASSWORD || 'fuzeinfra_secure_password'
const TEST_DB = 'fuzefront_security_root_owner_bootstrap_test'
const REGISTRAR = '00000000-0000-0000-0000-000000000001'

class IntentionalTestRollback extends Error {}

async function pgReachable(): Promise<boolean> {
  const c = new Client({ host: HOST, port: PORT, user: USER, password: PASSWORD, database: 'postgres' })
  try {
    await c.connect()
    await c.end()
    return true
  } catch {
    return false
  }
}

describe('root owner bootstrap (security-service)', () => {
  let reachable = false
  let db: any
  let ROOT_ORG_ID: string
  let svc: typeof import('../src/services/rootOwnerBootstrap')

  beforeAll(async () => {
    reachable = await pgReachable()
    if (!reachable) return
    process.env.USE_POSTGRES = 'true'
    process.env.NODE_ENV = 'production'
    process.env.DB_HOST = HOST
    process.env.DB_PORT = String(PORT)
    process.env.DB_USER = USER
    process.env.DB_PASSWORD = PASSWORD
    process.env.DB_NAME = TEST_DB

    const admin = new Client({ host: HOST, port: PORT, user: USER, password: PASSWORD, database: 'postgres' })
    await admin.connect()
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`)
    await admin.query(`CREATE DATABASE ${TEST_DB}`)
    await admin.end()

    const core = require('@fuzefront/core')
    const migDir = path.join(__dirname, '..', 'dist', 'migrations')
    await core.runMigrations({ migrationsTableName: 'knex_migrations', migrationsDir: migDir })
    core.initializeDatabaseConnection({ migrationsTableName: 'knex_migrations', migrationsDir: migDir })
    db = core.db
    ROOT_ORG_ID = require('../src/migrations/014_seed_root_platform_organization').ROOT_ORG_ID
    svc = require('../src/services/rootOwnerBootstrap')
  }, 90000)

  afterAll(async () => {
    if (db) await db.destroy()
  })

  beforeEach(() => {
    // Custom owners are only adoptable when mailbox proof is enforced.
    process.env.REQUIRE_EMAIL_VERIFICATION = 'true'
    process.env.EMAIL_SERVICE_URL = 'http://email-service.test'
  })

  afterEach(() => {
    delete process.env.REQUIRE_EMAIL_VERIFICATION
    delete process.env.EMAIL_SERVICE_URL
    delete process.env.ROOT_OWNER_EMAIL
  })

  async function inRollback(body: (trx: any) => Promise<void>) {
    await expect(
      db.transaction(async (trx: any) => {
        await body(trx)
        throw new IntentionalTestRollback('discard')
      })
    ).rejects.toThrow(IntentionalTestRollback)
  }

  async function ensureRegistrar(trx: any) {
    if (!(await trx('users').where({ id: REGISTRAR }).first())) {
      await trx('users').insert({
        id: REGISTRAR, email: 'platform-registrar@fuzefront.local', first_name: 'Platform',
        last_name: 'Registrar', roles: JSON.stringify(['admin', 'user']),
        created_at: new Date(), updated_at: new Date(),
      })
    }
  }

  /** Fresh-deployment state: registrar-owned root, no human yet. */
  async function freshRoot(trx: any) {
    await ensureRegistrar(trx)
    await trx('organization_memberships').where({ organization_id: ROOT_ORG_ID }).del()
    await trx('organizations').where({ id: ROOT_ORG_ID }).del()
    await trx('organizations').insert({
      id: ROOT_ORG_ID, name: 'FuzeFront', slug: `root-${uuidv4().slice(0, 8)}`,
      owner_id: REGISTRAR, type: 'platform', settings: JSON.stringify({}),
      metadata: JSON.stringify({ root: true }), is_active: true, provisioning_state: 'pending',
    })
    await trx('organization_memberships').insert({
      id: uuidv4(), user_id: REGISTRAR, organization_id: ROOT_ORG_ID, role: 'owner',
      status: 'active', joined_at: new Date(), permissions: JSON.stringify({}), metadata: JSON.stringify({}),
    })
  }

  async function insertUser(trx: any, email: string, roles = ['user'], verified = true) {
    const id = uuidv4()
    await trx('users').insert({
      id, email, first_name: 'T', last_name: 'T', roles: JSON.stringify(roles), email_verified: verified,
      created_at: new Date(), updated_at: new Date(),
    })
    if (verified) await addProof(trx, id, email)
    return id
  }

  // A completed (consumed) mailbox challenge — what confirmEmailVerification leaves.
  async function addProof(trx: any, userId: string, email: string) {
    await trx('email_verifications').insert({
      user_id: userId, email, token_hash: 't'.repeat(64), code_hash: 'c'.repeat(64),
      expires_at: new Date(Date.now() + 60_000), consumed: true,
    })
  }

  const skip = () => !reachable

  it('fresh deployment: owner signs in after migrations -> becomes root owner + admin', async () => {
    if (skip()) return
    const email = `owner-${uuidv4().slice(0, 8)}@test.local`
    process.env.ROOT_OWNER_EMAIL = email
    await inRollback(async trx => {
      await freshRoot(trx)
      expect((await svc.ensureRootOwner(trx)).ownerId).toBeNull() // before sign-in
      const ownerId = await insertUser(trx, email.toUpperCase())
      await svc.ensureRootOwnerIfConfigured(trx, email)

      const root = await trx('organizations').where({ id: ROOT_ORG_ID }).first()
      expect(root.owner_id).toBe(ownerId)
      const m = await trx('organization_memberships').where({ user_id: ownerId, organization_id: ROOT_ORG_ID }).first()
      expect(m).toMatchObject({ role: 'owner', status: 'active' })
      const u = await trx('users').where({ id: ownerId }).first()
      expect(u.roles).toEqual(expect.arrayContaining(['user', 'admin']))
    })
  })

  it('SECURITY: an UNVERIFIED user with the configured owner e-mail gets no ownership, membership or admin', async () => {
    if (skip()) return
    const email = `owner-${uuidv4().slice(0, 8)}@test.local`
    process.env.ROOT_OWNER_EMAIL = email
    await inRollback(async trx => {
      await freshRoot(trx)
      const squatterId = await insertUser(trx, email, ['user'], false)
      expect((await svc.ensureRootOwner(trx)).ownerId).toBeNull()
      await svc.ensureRootOwnerIfConfigured(trx, email)

      const root = await trx('organizations').where({ id: ROOT_ORG_ID }).first()
      expect(root.owner_id).toBe(REGISTRAR)
      expect(await trx('organization_memberships').where({ user_id: squatterId, organization_id: ROOT_ORG_ID }).first()).toBeUndefined()
      const u = await trx('users').where({ id: squatterId }).first()
      expect(u.roles).not.toContain('admin')

      // Once verified, the very same row is adopted.
      await trx('users').where({ id: squatterId }).update({ email_verified: true })
      await addProof(trx, squatterId, email) // confirmEmailVerification consumed the challenge
      expect((await svc.ensureRootOwner(trx)).ownerId).toBe(squatterId)
    })
  })

  it('existing deployment: already correct -> no change, idempotent', async () => {
    if (skip()) return
    const email = `owner-${uuidv4().slice(0, 8)}@test.local`
    process.env.ROOT_OWNER_EMAIL = email
    await inRollback(async trx => {
      await freshRoot(trx)
      const ownerId = await insertUser(trx, email)
      expect((await svc.ensureRootOwner(trx)).changed).toBe(true)
      expect((await svc.ensureRootOwner(trx)).changed).toBe(false)
      expect((await svc.ensureRootOwner(trx)).changed).toBe(false)
      const rows = await trx('organization_memberships').where({ user_id: ownerId, organization_id: ROOT_ORG_ID })
      expect(rows).toHaveLength(1)
      const u = await trx('users').where({ id: ownerId }).first()
      expect(u.roles.filter((r: string) => r === 'admin')).toHaveLength(1)
    })
  })

  it('owner absent: nothing changes, registrar is never promoted to owner (even with other users)', async () => {
    if (skip()) return
    process.env.ROOT_OWNER_EMAIL = `nobody-${uuidv4().slice(0, 8)}@test.local`
    await inRollback(async trx => {
      await freshRoot(trx)
      await insertUser(trx, `other-${uuidv4().slice(0, 8)}@test.local`)
      const res = await svc.ensureRootOwner(trx)
      expect(res).toEqual({ ownerId: null, changed: false })
      // pointing the owner e-mail at the registrar's own address must not match it either
      process.env.ROOT_OWNER_EMAIL = 'platform-registrar@fuzefront.local'
      expect((await svc.ensureRootOwner(trx)).ownerId).toBeNull()
    })
  })

  it('registrar-owned root is repaired to the real owner once they exist; a human owner is never displaced', async () => {
    if (skip()) return
    const email = `owner-${uuidv4().slice(0, 8)}@test.local`
    process.env.ROOT_OWNER_EMAIL = email
    await inRollback(async trx => {
      await freshRoot(trx)
      const humanId = await insertUser(trx, `human-${uuidv4().slice(0, 8)}@test.local`)
      const ownerId = await insertUser(trx, email)
      await svc.ensureRootOwner(trx)
      expect((await trx('organizations').where({ id: ROOT_ORG_ID }).first()).owner_id).toBe(ownerId)

      // a different human owns root: the configured owner must not displace them
      await trx('organizations').where({ id: ROOT_ORG_ID }).update({ owner_id: humanId })
      await svc.ensureRootOwner(trx)
      expect((await trx('organizations').where({ id: ROOT_ORG_ID }).first()).owner_id).toBe(humanId)
      // ...but the configured owner still keeps an active owner membership
      expect(
        (await trx('organization_memberships').where({ user_id: ownerId, organization_id: ROOT_ORG_ID }).first()).role
      ).toBe('owner')
    })
  })

  it('absent root org: no throw, nothing created', async () => {
    if (skip()) return
    const email = `owner-${uuidv4().slice(0, 8)}@test.local`
    process.env.ROOT_OWNER_EMAIL = email
    await inRollback(async trx => {
      await insertUser(trx, email)
      await trx('organization_memberships').where({ organization_id: ROOT_ORG_ID }).del()
      await trx('organizations').where({ id: ROOT_ORG_ID }).del()
      expect(await svc.ensureRootOwner(trx)).toEqual({ ownerId: null, changed: false })
      expect(await trx('organizations').where({ id: ROOT_ORG_ID }).first()).toBeUndefined()
    })
  })

  it('ensureRootOwnerIfConfigured ignores other users and never throws', async () => {
    if (skip()) return
    process.env.ROOT_OWNER_EMAIL = `owner-${uuidv4().slice(0, 8)}@test.local`
    await inRollback(async trx => {
      await freshRoot(trx)
      await insertUser(trx, 'someone@test.local')
      await svc.ensureRootOwnerIfConfigured(trx, 'someone@test.local')
      expect((await trx('organizations').where({ id: ROOT_ORG_ID }).first()).owner_id).toBe(REGISTRAR)
    })
    await expect(svc.ensureRootOwnerIfConfigured({} as any, process.env.ROOT_OWNER_EMAIL!)).resolves.toBeUndefined()
  })
  it('owner signs up unverified, then verifies -> ensureRootOwnerForUserId adopts at verification time', async () => {
    if (skip()) return
    const email = `owner-${uuidv4().slice(0, 8)}@test.local`
    process.env.ROOT_OWNER_EMAIL = email
    await inRollback(async trx => {
      await freshRoot(trx)
      const ownerId = await insertUser(trx, email, ['user'], false)
      await svc.ensureRootOwnerIfConfigured(trx, email) // sign-up: unverified -> no-op
      expect((await trx('organizations').where({ id: ROOT_ORG_ID }).first()).owner_id).toBe(REGISTRAR)

      await trx('users').where({ id: ownerId }).update({ email_verified: true })
      await addProof(trx, ownerId, email) // confirmEmailVerification consumed the challenge
      await svc.ensureRootOwnerForUserId(trx, ownerId) // verification hook
      expect((await trx('organizations').where({ id: ROOT_ORG_ID }).first()).owner_id).toBe(ownerId)
    })
  })

  it('ROOT_OWNER_EMAIL set but not an e-mail fails CLOSED (no default owner)', async () => {
    // Pure assertions: load the module directly so they run without Postgres
    // (beforeAll leaves `svc` unset when the DB is unreachable).
    const pure: typeof import('../src/services/rootOwnerBootstrap') = require('../src/services/rootOwnerBootstrap')
    expect(pure.resolveRootOwnerEmail(undefined)).toBe(pure.DEFAULT_ROOT_OWNER_EMAIL)
    expect(pure.resolveRootOwnerEmail('  ')).toBe(pure.DEFAULT_ROOT_OWNER_EMAIL)
    expect(pure.resolveRootOwnerEmail('ops-team')).toBe('')
    expect(pure.resolveRootOwnerEmail(' O@X.io ')).toBe('o@x.io')
    if (skip()) return
    process.env.ROOT_OWNER_EMAIL = 'ops-team'
    await inRollback(async trx => {
      await freshRoot(trx)
      await insertUser(trx, svc.DEFAULT_ROOT_OWNER_EMAIL)
      expect((await svc.ensureRootOwner(trx)).ownerId).toBeNull()
      await svc.ensureRootOwnerIfConfigured(trx, svc.DEFAULT_ROOT_OWNER_EMAIL)
      expect((await trx('organizations').where({ id: ROOT_ORG_ID }).first()).owner_id).toBe(REGISTRAR)
    })
  })

  it('verification degraded: a custom configured owner is NOT adopted even when email_verified', async () => {
    if (skip()) return
    delete process.env.REQUIRE_EMAIL_VERIFICATION
    const email = `owner-${uuidv4().slice(0, 8)}@test.local`
    process.env.ROOT_OWNER_EMAIL = email
    await inRollback(async trx => {
      await freshRoot(trx)
      const id = await insertUser(trx, email) // auto-verified, as degrade-mode signup does
      await svc.ensureRootOwnerForUserId(trx, id)
      expect((await trx('organizations').where({ id: ROOT_ORG_ID }).first()).owner_id).toBe(REGISTRAR)
      const u = await trx('users').where({ id }).first()
      expect(JSON.stringify(u.roles)).not.toContain('admin')
    })
  })

  it('custom owner verified WITHOUT a completed challenge (stale degrade-mode bit) is NOT adopted', async () => {
    if (skip()) return
    const email = `owner-${uuidv4().slice(0, 8)}@test.local`
    process.env.ROOT_OWNER_EMAIL = email
    await inRollback(async trx => {
      await freshRoot(trx)
      const id = uuidv4()
      await trx('users').insert({
        id, email, first_name: 'T', last_name: 'T', roles: JSON.stringify(['user']), email_verified: true,
        created_at: new Date(), updated_at: new Date(),
      })
      await svc.ensureRootOwnerForUserId(trx, id)
      expect((await trx('organizations').where({ id: ROOT_ORG_ID }).first()).owner_id).toBe(REGISTRAR)
      await addProof(trx, id, email)
      await svc.ensureRootOwnerForUserId(trx, id)
      expect((await trx('organizations').where({ id: ROOT_ORG_ID }).first()).owner_id).toBe(id)
    })
  })
})
