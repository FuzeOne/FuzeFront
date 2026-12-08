import { Knex } from 'knex'

/**
 * Brings the legacy `is_active` flag back in line with `status` for every
 * SUSPENDED app row. This is the data half of the "FuzeService appears twice"
 * fix.
 *
 * WHAT WENT WRONG. An app row carries two lifecycle fields: the v1 registry's
 * `status` (registered | activated | suspended) and the older `is_active`
 * boolean. `AppRegistryService.setStatus()` keeps them in step ("keep legacy
 * is_active in sync so the old /api/apps surface agrees"), but migrations 011
 * (phantom `fuzequality` built-in) and 013 (stranded `fuzesales` and
 * `fuzeservice` rows) wrote `status: 'suspended'` directly and left
 * `is_active` true. The two read surfaces then disagree:
 *
 *   - GET /api/v1/app-registry/apps (sidebar, dashboard) hides suspended rows,
 *     so the menu shows one Service tile, from the `service` row.
 *   - GET /api/apps (the Applications page's "Install applications" list and
 *     the admin page) filtered on `is_active` only, so it still listed the
 *     suspended `fuzeservice` row ("FuzeService") next to `service`
 *     ("Service"). FuzeService appears twice, and so does FuzeSales.
 *
 * `is_active` is also what default-installs.ts reads, so a suspended row could
 * still be auto-installed for a new user or org.
 *
 * WHAT THIS DOES. For every row with `status = 'suspended'` and
 * `is_active = true`, set `is_active = false`. Nothing else changes:
 *
 *   - No slug is touched, in either direction (CLAUDE.md: slugs are immutable).
 *   - `status` is not touched: this migration does not decide what is
 *     suspended, it only makes the legacy flag agree with the decision already
 *     made.
 *   - Activated and registered rows are not touched. A legacy-created row with
 *     `is_active = true` and `status = 'registered'` keeps appearing on
 *     /api/apps exactly as before.
 *
 * Idempotent: a second run finds no matching rows.
 *
 * `down` is deliberately a no-op. The prior value is the bug, so restoring it
 * would bring the duplicate back. Reversing a suspension goes through
 * setStatus('activated'), which sets `is_active` itself.
 */

const TAG = '[023]'

export async function up(knex: Knex): Promise<void> {
  const rows: Array<{ id: string; slug: string | null }> = await knex('apps')
    .where('status', 'suspended')
    .where('is_active', true)
    .select('id', 'slug')

  if (rows.length === 0) {
    console.log(`${TAG} no suspended row still has is_active=true; nothing to do`)
    return
  }

  await knex('apps')
    .whereIn(
      'id',
      rows.map(r => r.id)
    )
    .update({ is_active: false, updated_at: new Date() })

  console.log(
    `${TAG} is_active true -> false for ${rows.length} suspended row(s): ` +
      rows.map(r => r.slug ?? r.id).join(', ')
  )
}

export async function down(): Promise<void> {
  // Intentionally a no-op: see header.
}
