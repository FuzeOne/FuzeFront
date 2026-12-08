/**
 * Regression test for "FuzeService appears twice in the portal".
 *
 * Migration 013 suspended the stranded `fuzeservice` row by writing `status`
 * only, so its legacy `is_active` stayed true and GET /api/apps kept listing it
 * beside the live `service` row. 023 makes `is_active` agree with `status` for
 * suspended rows and touches nothing else.
 *
 * Runs the real migration against in-memory sqlite, so the WHERE clauses are
 * actually evaluated.
 */
import knexFactory, { Knex } from 'knex'
import { up, down } from '../src/migrations/023_sync_is_active_for_suspended_apps'

let knex: Knex

type Row = { id: string; slug: string; status: string; is_active: boolean }

async function seed(rows: Row[]) {
  await knex('apps').insert(rows.map(r => ({ ...r, updated_at: new Date(0) })))
}

async function row(slug: string) {
  const r = await knex('apps').where('slug', slug).first()
  return { ...r, is_active: Boolean(r.is_active) }
}

beforeEach(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined)
  knex = knexFactory({
    client: 'sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
  })
  await knex.schema.createTable('apps', t => {
    t.string('id').primary()
    t.string('slug')
    t.string('status')
    t.boolean('is_active')
    t.dateTime('updated_at')
  })
})

afterEach(async () => {
  await knex.destroy()
  jest.restoreAllMocks()
})

/** The live shape after 013 ran: two products, each with a suspended twin. */
const liveShape: Row[] = [
  { id: 'a1', slug: 'sales', status: 'activated', is_active: true },
  { id: 'a2', slug: 'fuzesales', status: 'suspended', is_active: true },
  { id: 'a3', slug: 'service', status: 'activated', is_active: true },
  { id: 'a4', slug: 'fuzeservice', status: 'suspended', is_active: true },
]

describe('023 sync is_active for suspended apps', () => {
  it('clears is_active on the suspended twins so /api/apps lists each product once', async () => {
    await seed(liveShape)

    await up(knex)

    expect((await row('fuzeservice')).is_active).toBe(false)
    expect((await row('fuzesales')).is_active).toBe(false)
    const listed = await knex('apps').where('is_active', true).pluck('slug')
    expect(listed.sort()).toEqual(['sales', 'service'])
  })

  it('never changes status or slug, and never touches activated rows', async () => {
    await seed(liveShape)
    const before = (await row('service')).updated_at

    await up(knex)

    expect(await row('service')).toMatchObject({ status: 'activated', is_active: true })
    expect(await row('sales')).toMatchObject({ status: 'activated', is_active: true })
    expect((await row('fuzeservice')).status).toBe('suspended')
    expect((await knex('apps').pluck('slug')).sort()).toEqual(
      ['fuzesales', 'fuzeservice', 'sales', 'service']
    )
    expect((await row('service')).updated_at).toEqual(before)
  })

  it('leaves a legacy-created registered row with is_active=true alone', async () => {
    await seed([{ id: 'l1', slug: 'legacy', status: 'registered', is_active: true }])

    await up(knex)

    expect((await row('legacy')).is_active).toBe(true)
  })

  it('is idempotent: a second run writes nothing', async () => {
    await seed(liveShape)
    await up(knex)
    const stamp = (await row('fuzeservice')).updated_at

    await up(knex)

    expect((await row('fuzeservice')).updated_at).toEqual(stamp)
  })

  it('down() does not restore the duplicate', async () => {
    await seed(liveShape)
    await up(knex)

    await down()

    expect((await row('fuzeservice')).is_active).toBe(false)
  })
})
