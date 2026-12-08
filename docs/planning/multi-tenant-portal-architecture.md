# Multi-tenant portal architecture

> **Status:** architecture of record for the Multi-Tenant Portal initiative
> (FF-EPIC-09 … 13, reconciled by FF-EPIC-17) and for FuzeFront#434 (multi-tenant IdP broker).
> **Owner:** `@izzywdev`. **Measured against:** `master` @ `086ce6637` (2026-12-08).
> Every "current state" claim below cites `file:line` on that commit. Re-measure before acting on a
> number; the code moves faster than this page.

The epics describe what each slice was meant to build. They do not describe what the system is now.
By December 2026 most of EPIC-09 … 13 has shipped, but it shipped as **two competing tenancy models**,
**three independent host resolvers** and **two portal write paths**, and the session issuer that is
live in production does not carry the portal binding the rest of the chain depends on. This page
states the target, measures the gap, and orders the work to close it.

---

## 1. Vocabulary — four things that are not the same thing

| Term | What it is | Owner (writer) | Key |
|---|---|---|---|
| **Organization** | A node in the org tree (`organizations`, `parent_id`). Membership, roles and Permit tenancy hang off it. | security-service | `organizations.id` (wire `org_…`) |
| **Portal** (a.k.a. tenant portal) | An organization whose `parent_id` is the platform root (`ROOT_ORG_ID`, `backend/src/migrations/015_seed_root_platform_organization.ts`) **and** that carries a portal-attributes row: domains, branding, catalog mode, billing mode, identity binding. A portal is an org; it is not a second entity. (FF-EPIC-17 owner decision, `docs/planning/epics/EPIC-17-personal-identity-portal-employee-reconciliation.md` "Portal = org-tree node".) | security-service | `organizations.id` |
| **Root portal** | The platform root org itself, served at the platform hosts (`app.fuzefront.com`, `fuzefront.dev.local`). It has no parent and is never listed as a child of itself. | security-service (seeded) | `ROOT_ORG_ID` |
| **Host domain** | A routing binding `host → portal`. A portal has one or more: a platform subdomain (`<slug>.fuzefront.com`, auto-verified), a custom domain (customer DNS, must be verified), or a path prefix (`/p/<slug>` on a platform host). A domain is data about a portal, not an identity. | security-service (target) | `domain` (unique) |
| **Identity tenant** | An Authentik directory: one instance, one user pool. Many portals share the root tenant (*soft*); a portal that must not share accounts gets its own instance (*hard*, e.g. MendysRobotics). | chart config today (`SECURITY_TENANTS`), portal attribute in the target | tenant `id` (embedded in sessions as `tid`) |

Two corollaries:

- **"Tenant" is ambiguous in this codebase** — it means *Permit tenant* (one per org), *identity tenant*
  (one per Authentik directory) and colloquially *portal*. In this doc *tenant* alone means the portal;
  the other two are always qualified.
- **A portal reference is typed `prt_…`, over the organization's UUID.** The portal and its org share
  one storage UUID, but the identifier registry gives them distinct wire prefixes (`portal: 'prt'`,
  `organization: 'org'`, `packages/identity/src/registry.ts:16-19`), and L1 validation runs the L0 prefix
  check first (`assertRefExists` → `assertRef`, `packages/identity/src/ref-index.ts:116-125`). So
  `assertRefExists('portal', 'org_…')` throws `PREFIX_MISMATCH`. Until the owner decides otherwise
  (§12 decision 1), a field that references *the portal* carries `prt_<uuid>`, and a field that references
  *the organization* carries `org_<uuid>` — the same UUID, different declared types. `ref_index` keys
  both on the storage UUID (`ref-index.ts:158-176`), so a `portal.created` keyed by the org UUID answers
  `assertRefExists('portal', 'prt_<uuid>')`.
- **Sub-orgs of a portal are not portals.** A portal's customer orgs are ordinary orgs whose nearest
  portal-root ancestor is the portal. "Which portal does this org/user belong to" is an ancestry walk,
  not a column (EPIC-17 S7 retargets `users.home_portal_id` the same way).

---

## 2. Request → portal resolution

### Target

```
Host header ──► domain binding (verified only) ──► portal ──► organization (= portal id)
                    │ miss, platform host                     │
                    ▼                                          ▼
              /p/<slug> path prefix ──► portal          identity tenant (soft: root Authentik,
                    │ miss                                          hard: dedicated Authentik)
                    ▼
              root portal
                    │ miss on a NON-platform host
                    ▼
              fail closed (no fallback to root)
```

Rules:

1. **Host is the raw `Host` header**, never `X-Forwarded-Host` (`backend/security/src/middleware/tenant-context.ts:42-61`
   documents why and has the regression test). Port stripped, lowercased.
2. **Only verified bindings resolve.** A custom domain whose verification is `pending`/`failed` must not
   route traffic to the portal, or an admin can point an unverified hostname at their portal.
3. **Root fallback applies only to platform hosts.** An unknown host that is not a platform host fails
   closed. This is the same rule #434 established for identity (`tenant-context.ts:1-17`): a misrouted
   request must never be silently served as the root platform.
4. **Suspended portals fail closed** with `403 PORTAL_SUSPENDED`, and a transient lookup error never
   falls through to root (`backend/src/middleware/portalContext.ts:123-142` already gets this right).
5. **One resolution, carried forward.** The host is resolved once, at the edge of the session issuer
   (security-service, which already resolves Host → identity tenant per request), and the result is
   carried in the session as the existing `portalId` claim (§3). Downstream services read the claim; they do not re-resolve
   the host. The only pre-auth consumer is the shell boot (`GET /api/v1/portal/context`), which the host
   BFF answers from its own read model (§6).

### Why one resolver

There are three today, with three different failure semantics:

| Resolver | Reads | Unknown host | Evidence |
|---|---|---|---|
| host backend `resolvePortalContext` | `portals` / `portal_domains` (monolith tables) | falls back to the root portal | `backend/src/middleware/portalContext.ts:265-277` |
| security-service `tenantContext` | `SECURITY_TENANTS` env (chart values) | **400 `unknown_host`** in multi mode | `backend/security/src/middleware/tenant-context.ts:63-80` |
| applications-service `resolvePortalCatalogContext` | the JWT `portalId` claim | no claim → treated as root | `backend/applications/src/app-registry/portalContext.ts:110-133` |

The first and second answer different questions (portal vs identity tenant) from different stores
that nothing keeps in step; the third depends on a claim the live issuer never mints (§3). The target
collapses them: security-service resolves both portal and identity tenant from one portal record and
stamps both on the session.

---

## 3. Tenant-scoped identity (EPIC-11, #434)

### Target

- **Soft by default.** A portal shares the root Authentik directory; its login look comes from a
  per-portal Authentik *brand* keyed by the portal's domains (`backend/src/authentik/portalBrand.ts:1-30`).
  One account can belong to several portals; *which* portals is membership in the org tree, enforced
  by Permit — not by the directory.
- **Hard on request.** A portal that must not share an account pool with FuzeFront (regulated, or
  white-label-invisible) gets a dedicated Authentik instance. The portal record names its identity
  tenant (`identityTenantId`); the chart's `securityService.tenants` list supplies only that tenant's
  connection config and secrets. Today the two facts live apart and can drift: `portals.identity_mode`
  (`backend/src/migrations/023_portals_identity_mode.ts`) says *hard* for Mendys while
  `securityService.tenants` is still `[]` (`deploy/helm/fuzefront/values-prod.yaml:184-227`, commented out).
- **Sessions are portal-scoped and tenant-scoped.** security-service mints `tid` (identity tenant) on
  every session today (`backend/security/src/routes/auth.ts:189`, `:751`) and rejects a session on the
  wrong tenant (`assertTenantMatches`, `auth.ts:353`). The target adds the portal binding by minting the claim the
  existing readers already consume — `portalId` — from the request's resolved portal, checked the same
  way. Not a new claim name: the host backend (`backend/src/middleware/auth.ts:191-216`, compared against
  `req.portal.id`) and applications-service (`backend/applications/src/app-registry/portalContext.ts:60-64`)
  read only `decoded.portalId`, so a differently-named claim would be invisible to both and every session
  would keep taking the claimless path. Switching
  portal is a new session, never a header.
- **A portal claim is issued only to someone entitled to it — and is never authority on its own.** Host
  match is not membership: on a soft (shared-directory) portal every FuzeFront account can authenticate at
  that portal's host. So the issuer mints `portalId` only for an **active member of the portal org or a
  descendant org**, or a principal with explicit **platform-admin** authority (Permit); anyone else gets
  `403` (no claim, no fallback to root on a tenant host). And readers do not treat the claim as an
  entitlement: today `GET /api/users` (`backend/src/routes/users.ts:84-120`) scopes by
  `resolvePortalScopeDecision` (`backend/src/utils/scopeToPortal.ts:103-127`), which returns `scoped` from
  `req.user.portalId` alone with no membership or Permit check — so a claim issued to a non-member would
  list that portal's users. Portal-scoped reads keep a Permit check on the portal org; the claim narrows
  the query, it does not grant it.
- **Authentik is an implementation detail.** No Authentik hostname or path reaches the browser on a
  hard tenant's hosts; the server-side flow executor drives login (#434 scope item 5).

### #434 status

Scope items 1–4 and 6 are implemented: registry and fail-closed host resolution (#441), mounted
tenant context and tenant-scoped sessions (#496), the last per-tenant config gap plus ingress and a prod
scaffold (#835) — see `backend/security/src/providers/authentik/tenants.ts:1-31` and
`backend/security/src/index.ts:91-96`. What remains is **operational, not code**: the Mendys tenant
entry in `values-prod.yaml` is commented out pending FuzeInfra#421's instance, sealed secrets and the
confirmed flow slugs (`values-prod.yaml:193-227`), and the per-tenant Google client decision. The
portal-level link (portal → identity tenant) is not in #434's scope and is slice 8 below.

---

## 4. Per-portal app catalog (EPIC-12)

- A portal's catalog is the set of apps entitled to it (`portal_apps`, applications-service). Catalog
  mode `inherit` shows the root catalog; `custom` shows only the portal's entitlements. **Target, not
  current:** no reader implements `inherit` today (only security-service stores the mode), so every non-root
  portal is effectively `custom`; the reader branch is slice 5, ahead of portal-scoped sessions (slice 7).
- The catalog is filtered by the session's portal claim (`resolvePortalCatalogContext`). Visibility is
  not authorization: install/launch stays a Permit decision.
- `portal_apps.portal_id` must become a **typed reference** to the portal (a `prt_` id over the portal
  org's UUID, §1), declared in
  applications-service's `data-contract.json` with L1 (`ref_index`) existence checking — not a foreign
  key into another service's table (`backend/applications/src/migrations/007_create_portal_apps_table.ts:40-45`
  FKs `portals.id`, and `backend/applications/src/index.ts:253` blocks boot until the monolith has
  created that table).

## 5. White-label branding (EPIC-13)

- Branding (name, logo, favicon, accent, tagline) is a portal attribute, written by its owner.
- The shell reads it pre-auth from `GET /api/v1/portal/context` (`backend/src/routes/portal.ts:71-89`),
  through `@fuzefront/portal-branding-ui` (`PortalBrandingProvider`, `PortalThemeScope`), which maps
  `accent` onto design-system tokens — never raw colours in feature code.
- The same branding is pushed to Authentik as a per-portal brand at provisioning so the login pages
  match (`backend/src/authentik/portalBrand.ts`).
- The boot payload is a deliberately narrow, public projection (`rowToPortalContext`,
  `backend/src/repositories/portalRepository.ts:264-300`): no owner email, no billing, no admin-only
  identity-policy fields. That stays.

The white-label frames (`design/frames/white-label-portal/`, flows `portal-shell` and `portal-login`)
are approved; the shell work is UI and follows the design-first gate.

---

## 6. Data ownership

Standard: FuzeSDLC `governance/data-consistency-standard.md`, applied in
`docs/planning/data-consistency-and-read-models.md`.

### Target

| Data | Single writer | Read by | How |
|---|---|---|---|
| Portal org row + portal attributes (domains, branding, catalog mode, billing mode, identity tenant, status) | **security-service** (`/api/v1/security/portals*`, the frozen contract in `packages/security/openapi.yaml` tag `portals`) | everyone | events |
| Portal resolution + boot read model (`host → portal`, public branding) | host backend (projection) | the shell (pre-auth) | consumes portal lifecycle events |
| `ref_index` (does portal X exist) | each consuming service (projection) | L1 `assertRefExists('portal', …)` | consumes `portal.created` (`packages/identity/src/ref-index.ts:219-224`) |
| Org projections (active / inactive) | each consuming service | e.g. selection-list-service's platform guard | consumes `identity.org.*` |
| Catalog entitlements (`portal_apps`) | applications-service | the shell, via the apps API | owns it; references the portal by typed id |

Lifecycle events go through the transactional outbox (`enqueueEvent`, `backend/core/src/events/outbox.ts:30`),
in the same transaction as the state change, never a direct producer call:

| Change | Event | Notes |
|---|---|---|
| portal created | `identity.org.created` **and** `portal.created` | the org is an org; `portal.created` is what makes it a *portal* to consumers. `portalId` is the organization id. |
| portal suspended / resumed | `identity.org.updated` (post-update snapshot, `isActive` flipped) | a suspension *is* an org deactivation; consumers that already project `identity.org.updated` (selection-list-service, `services/selection-list-service/src/events/consumer.ts:39`) react with no new code. A dedicated `portal.status.changed` (envelope v2) follows when a consumer needs the portal-level status vocabulary. |
| portal attributes set (on create) or changed (branding / domains / catalog mode / billing mode / identity tenant) | `portal.updated` (envelope v2, new): a **full attribute snapshot**, emitted in the create transaction as well as on every change | slice 3. `portal.created` (`shared/src/kafka/schemas/portal.created.ts:12-18`) carries only `portalId`, `slug`, `organizationId`, `ownerEmail`, `status` — no branding or domains — so without a snapshot on create, a projection could never initialise the boot payload of a portal whose attributes are never edited. Needs the Python mirror in `packages/events-py` (gate-event-envelope parity). |

Payload ids follow the convention every `identity.*` schema already uses: bare storage-form UUIDs
(`shared/src/kafka/schemas/identity.org.created.ts:13-21`), keyed by `ref_index` in storage form
(`packages/identity/src/ref-index.ts:158-176`). The field name carries the referent type, so no bare id is
polymorphic.

### Current: two writers, no single source

| Write path | Tables | Events | Used by |
|---|---|---|---|
| host backend `POST /api/v1/admin/portals` → `provisionPortal` | `organizations`, `portals`, `portal_domains`, `portal_provisioning` | `portal.created` by **direct producer call**, plus an outbox row inserted already `status: 'sent'` (`backend/src/services/portalProvisioning.ts:574-600`) | `/portals` Portals Directory, `frontend/src/services/adminPortalsService.ts:91-92` |
| security-service `POST /api/v1/security/portals` | `organizations`, `organization_portal_attributes`, `organization_memberships` | `identity.org.created` + `identity.membership.added` via outbox; **no `portal.created`** (`backend/security/src/routes/portals.ts:318-371`) | master-admin console, `packages/portal-admin-ui` |
| security-service suspend / resume | `organizations.is_active`, `organization_portal_attributes.status` | **none** (`portals.ts:462-471`, `:495-503`) | master-admin console |

Consequences, each observable today:

- A portal created through the frozen security contract has no `portals`/`portal_domains` row, so the
  host backend's resolver can never resolve it, and no `portal.created`, so `ref_index` never learns it.
- A portal suspended through the security contract flips `organizations.is_active = false` with no
  `identity.org.updated`, so every service projecting org state (selection-list-service's platform guard
  and org projection) still believes it is active.
- The two consoles show two different fleets.

---

## 7. Authorization — Permit, never flags

- **Platform admin** (manage every portal) = Employee = ReBAC `org-admin` on the root org, derived
  through Permit's parent→child relation (`backend/src/permit/schema.ts`). security-service checks it via
  `resolveEmployeeStatus` (`backend/security/src/routes/portals.ts:73-84`).
- **Portal admin** (manage one portal) = `org-admin` on the portal org; derives to its sub-orgs.
- **Portal member** = a membership in the portal org or a descendant.
- A flag never grants anything. Every flag in §8 gates *whether a surface exists*; the decision on a
  surface that exists is the token plus Permit. A flag OFF may hide a surface; a flag ON never widens an
  authorization.
- **Defect:** the host backend's `/api/v1/admin/portals` gate, with `fuzefront.platform.portals-directory`
  OFF, is `requireRole(['admin'])` (`backend/src/routes/adminPortals.ts:205`) — a JWT role-claim check, not
  Permit. It goes away with the legacy write path (slice 6), not by patching the role check.

---

## 8. Flags

| Flag | Type | Gates | State |
|---|---|---|---|
| `fuzefront.platform.multi-tenant-portals` | release | master switch: portal resolution, boot endpoint, session binding, and the **security-service** portal CRUD (`backend/security/src/routes/portals.ts:73-84`, 404 when OFF). It does **not** gate the legacy host-backend writer: `/api/v1/admin/portals` is mounted unconditionally (`backend/src/index.ts:378`) and its create/patch/suspend/resume handlers (`backend/src/routes/adminPortals.ts:323-433`) check only authentication + authorization, so portals can be created through it with the master switch OFF. Retired with that writer in slice 6. | default OFF; enabled 100% in prod (`.github/workflows/prod-unleash-ops.yml:193`, owner decision 2026-09-20) |
| `fuzefront.platform.portal-domains` | release | custom-domain attach / status / detach | default OFF |
| `fuzefront.platform.portals-directory` | release | `/portals` directory + its response fields (not the legacy writes) | default OFF; enabled in prod |
| `fuzefront.apps.portal-catalog` | release | per-portal catalog filter + catalog admin | default OFF; enabled in prod |
| `fuzefront.identity.portal-scoped-users` | release | portal-scoped user listing / invitations | default OFF; enabled in prod |
| **`fuzefront.portal.lifecycle-events`** | release | slice 1: org-tree portal lifecycle events through the outbox | **new**, default OFF |

"Enabled in prod" is what `prod-unleash-ops.yml` applies (`apply_portals_directory`, `apply_portal_console`,
`all-flags`); the live Unleash state is the source of truth and should be re-read before relying on it.

All registered in `packages/feature-flags/flag-registry.yaml`. Every new slice below adds its own
`fuzefront.portal.<capability>` release flag, default OFF, removed once the slice is GA, and tests both
states. A slice that needs the master switch checks it too; it never re-uses the master switch as its
only gate, because the master switch is already ON in environments where the new slice is not ready.

---

## 9. Library and architecture review

| Capability | Options | Recommendation |
|---|---|---|
| Identity per tenant | (a) one Authentik, brands per portal (soft); (b) Authentik instance per tenant (hard); (c) a hosted multi-tenant IdP (Auth0 Organizations, Keycloak realms) | **(a) by default, (b) by exception.** Both run on the Authentik already operated in-cluster; (c) adds a vendor and a migration for no capability the two modes lack. Switch to Keycloak realms only if hard tenants become the norm, since an Authentik instance per tenant scales operationally linearly. |
| Authorization per tenant | Permit tenants + ReBAC (adopted) vs per-service role tables | **Permit**, already the family standard; tenant = Permit tenant per org, derivation parent→child. |
| Host → portal resolution | a library (e.g. generic Express multitenancy middleware) vs ~100 lines in security-service | **Build, small.** The logic is a table lookup plus three rules (verified-only, platform-host-only fallback, suspension); every generic package encodes a fallback policy we would have to override. The non-trivial parts (caching, degraded-mode semantics) already exist in `portalContext.ts` and move with it. |
| Event transport | transactional outbox + Kafka (adopted) | keep; the outbox relay in `@fuzefront/core` validates against `shared/src/kafka/registry.ts`. |
| Feature flags | Unleash via OpenFeature (adopted) | keep. |

Packaging: no new service. Portal ownership consolidates into security-service (which already owns
organizations); the resolution read model stays in the host backend as its BFF projection; branding UI
stays in `@fuzefront/portal-branding-ui`. If a second service ever needs pre-auth host resolution, extract
the resolver into a package then, not before.

---

## 10. Current state vs target

Legend — **Built**: on master and wired. **Missing**: not on master. **Wrong**: on master and contradicts
the target or a family standard.

| Area | Built | Missing | Wrong |
|---|---|---|---|
| Portal entity (EPIC-09-S1, EPIC-17-S7) | org-tree model: `organization_portal_attributes` (`backend/security/src/migrations/016_create_organization_portal_attributes.ts:1-36`); legacy `portals`/`portal_domains` (`backend/src/migrations/012_create_portals_table.ts:61-149`) | retirement of `portals` (016's own header defers it, `:14-21`) | **two tenancy models coexist** and are written independently (§6) |
| Provisioning (EPIC-09-S2) | resumable, advisory-locked pipeline (`backend/src/services/portalProvisioning.ts:80-92`, steps incl. Authentik redirect + brand); org-tree create reusing `reconcileOrganizationProvisioning` (`backend/security/src/routes/portals.ts:380-395`) | org-tree path has no domain, Authentik brand or owner-invite steps | legacy pipeline publishes `portal.created` by direct producer call and writes an advisory outbox row already `sent` (`portalProvisioning.ts:574-600`) — a dual write the outbox exists to prevent |
| Portal CRUD (EPIC-09-S3) | `/api/v1/admin/portals` (`backend/src/routes/adminPortals.ts:247-413`); `/api/v1/security/portals*` (`backend/security/src/routes/portals.ts:188-507`) | — | two APIs, two consoles; only the security-service CRUD is behind the master switch — the legacy writer is mounted unconditionally (`backend/src/index.ts:378`) and stays live with the switch OFF; security routes return and accept **bare UUIDs** (`portals.ts:106`, `:425`) while the contract declares typed `org_…` ids (`packages/security/openapi.yaml` `PortalOrgId`, `:3015-3024`) |
| Lifecycle events | `identity.org.created` on org-tree create (`portals.ts:356-368`) | `portal.created` on org-tree create; any event on suspend/resume (`portals.ts:462-471`, `:495-503`) — **slice 1** | legacy direct publish (above) |
| Context resolution (EPIC-10-S1) | `resolvePortalContext` with TTL cache, suspension fail-closed, degraded-mode semantics (`backend/src/middleware/portalContext.ts:182-366`) | resolution of org-tree portals | unknown host falls back to root on **any** host (`:275-277`); `findPortalByDomain` ignores `verification_status` (`backend/src/repositories/portalRepository.ts:349-359`) |
| Boot endpoint (EPIC-10-S2) | `GET /api/v1/portal/context`, public narrow projection, 503 on degraded (`backend/src/routes/portal.ts:71-89`) | — | — |
| Session binding (EPIC-10-S3) | host backend mints/verifies a `portal_id` claim (`backend/src/middleware/auth.ts:154-200`, `backend/src/routes/auth.ts:486`) | the **live** issuer minting it: `/api/auth` routes to security-service (`deploy/helm/fuzefront/templates/ingress.yaml:30-36`), whose tokens carry only `{ userId, sessionId, tid }` (`backend/security/src/routes/auth.ts:189`, `:751`) | consequently, with the flag ON, every live (claimless) session is treated by the host backend as a legacy token (`backend/src/middleware/auth.ts:217-253`): on a host that resolves to the **root** portal it is bound to the root portal and `GET /api/v1/portal/current` answers with root; on a host that resolves to a **tenant** portal it is rejected with 401 before any handler runs (`auth.ts:231-238`). So no live session can ever be bound to a tenant portal — tenant hosts are unusable for authenticated host-backend routes — and the catalog's tenant scoping never engages (`backend/applications/src/app-registry/portalContext.ts:115-133`) |
| Tenant-scoped identity (EPIC-11) | `users.home_portal_id` (`backend/src/migrations/019_users_home_portal_id.ts`); portal-scoped invitations (`020`); Authentik per-portal brand + redirect URIs; security-service identity-tenant registry + tenant-scoped sessions (#441, #496, #835) | portal → identity-tenant link; Mendys tenant enablement (ops, §3) | `home_portal_id` FKs the legacy `portals.id` (EPIC-17 retargets it to org ancestry); cross-portal login rejection lives in the host backend's `/api/auth`, which production does not route to; `identity_mode` and `SECURITY_TENANTS` are unlinked |
| Catalog (EPIC-12) | `portal_apps` + catalog service + admin API + list filter (`backend/applications/src/routes/portal-catalog.ts:101-215`) | typed-reference declaration in a `data-contract.json` | **cross-service FK** into the monolith's `portals` (`007_create_portal_apps_table.ts:40-45`) and a boot-time wait on that table (`backend/applications/src/index.ts:253`) |
| Branding (EPIC-13) | `@fuzefront/portal-branding-ui` (provider, theme scope, login card, shell), shell wiring behind the master flag (`frontend/src/App.tsx:66`, `:403-415`); approved frames | branding for org-tree portals (boot reads legacy `portals.branding`) | — |
| Custom domains (EPIC-16) | Cloudflare custom-hostname service (`backend/src/custom-domains/customHostnameService.ts`) | persistence of status onto a domain binding | the module states `portal_domains` "does not exist in this repo" (`customHostnameService.ts:25-34`) — it does (`012`); stale comment hiding the persistence gap |
| Identifiers | service-minted ids on both create paths (`portalProvisioning.ts:365`, `:399`; `backend/security/src/routes/portals.ts:314`) | — | legacy `portals.id` is `varchar(44)` holding the literal non-UUID root id `prt_fuzefront` (`portalRepository.ts:15`, written at `:446`), and the boot sentinel `prt_bootstrap` (`:314`) is emitted on the wire — storage is meant to be native UUID (identifier standard §2) |
| Authz | Permit-derived platform admin on the security routes; flag-ON per-portal Permit check on `/api/v1/admin/portals` (`adminPortals.ts:273-300`) | — | flag-OFF `/api/v1/admin/portals` gate is a JWT role claim (`adminPortals.ts:205`) |
| Planning docs | EPIC-09 … 13 story tables | — | every story still reads `Open` although most shipped; this page is the current-state record |


### 10a. Inventory: everything that reads the legacy `portals` model or holds a legacy portal id

Measured by searching `backend/`, `services/` and `packages/` sources (tests and migrations excluded) for
`db('portals')`, `portal_domains`, `home_portal_id`, `portal_apps` and `ROOT_PORTAL_ID`. Every row must be
migrated (slice 5) before the legacy tables or writer are retired (slice 6); an org-tree portal is invisible
to all of them today.

| Reader | What it reads / holds | Effect on an org-tree portal today | Slice |
|---|---|---|---|
| host resolver + boot + `/current` (`backend/src/repositories/portalRepository.ts:328-363`, `middleware/portalContext.ts`, `routes/portal.ts`) | `portals`, `portal_domains` | never resolves; no branding | 3 |
| host auth binding (`backend/src/middleware/auth.ts:154-253`) | compares the `portalId` claim with `req.portal.id` (legacy id) | claimless sessions only; tenant hosts 401 | 3, 7 |
| host login / cross-portal rejection (`backend/src/routes/auth.ts:112-201`) | `users.home_portal_id`, legacy portal row | not routed in prod (`/api/auth` → security-service) | 7 |
| host scoping (`backend/src/utils/scopeToPortal.ts`, `routes/organizations.ts:727-733`, `routes/users.ts:75-80`) | `users.home_portal_id` → `portals.id` | org-tree members unscoped | 5 |
| invitation portal binding (`backend/src/routes/invitations.ts:78-87`, `:220-221`; `routes/organizations.ts:1041-1094`) | `organization_invitations.portal_id` → `portals.id` (migration 020) | binds to no portal | 4, 5 |
| legacy writers (`routes/adminPortals.ts`, `services/portalProvisioning.ts`, `services/ensureMendysPortal.ts`) | write `portals`, `portal_domains`, `portal_provisioning` | separate fleet; Mendys exists only here | 4, 6 |
| teardown consumer (`backend/src/services/portalTeardown.ts:69-105`) | `portals`, `portal_domains` by `organization_id` | deleting an org-tree portal tears down nothing | 5 |
| applications catalog admin (`backend/applications/src/routes/portal-catalog.ts:71-85`) | `db('portals')` by id; Permit on `portal.organization_id` | **404** on every catalog route | 5 |
| applications catalog context (`backend/applications/src/app-registry/portalContext.ts:80-91`) | `db('portals').where('is_root')` | root id is the legacy `prt_fuzefront` | 5, 7 |
| applications list filter (`backend/applications/src/app-registry/service.ts:537-543`, `catalog.ts`) | `portal_apps.portal_id` = the claim | no entitlements can exist for it | 4, 5 |
| `portal_apps` schema (`007_create_portal_apps_table.ts:40-45`, `backend/applications/src/index.ts:253`) | FK → `portals.id`; boot waits for the table | cannot be referenced | 5 |
| portal-admin console client (`packages/portal-admin-ui/src/api/portalConsoleClient.ts:31`, `:232-234`) | passes a portal id to the catalog API | follows the session's (legacy) id | 5, 7 |

---

## 11. Slice plan

Ordered. Each slice is one PR (slice 5 is one PR per owning service), behind its own default-OFF
`fuzefront.portal.*` flag, tests both flag states, and is independently valuable. UI slices need approved
frames first. The **prerequisites table** after the list is the ordering contract: every schema, table,
event or reader a slice depends on must be provided by an earlier slice or by code already on `master`.
A new slice is not added to this plan without a row there.

1. **Org-tree portal lifecycle events** *(backend, security-service)* — flag
   `fuzefront.portal.lifecycle-events`. In the same transaction as the state change, through the outbox:
   `portal.created` on create (beside the existing `identity.org.created`), `identity.org.updated` on
   suspend and resume. No new topic, no schema change, no migration. `portal.created` carries the
   portal org's storage UUID (as every lifecycle schema does), so `ref_index` answers
   `assertRefExists('portal', 'prt_<uuid>')` for org-tree portals under the current portal wire type (§1);
   it does not pre-empt §12 decision 1.
   *Why first:* it is the smallest change that makes the contract-of-record writer event-complete, and it
   is valuable end-to-end on day one because both events already have live consumers — `ref_index` projects
   `portal.created`, and selection-list-service's org projection and platform guard consume
   `identity.org.updated.isActive`. Every later slice (the host backend's projection, retiring the legacy
   writer) consumes these events, so they come first.
2. **Security-owned domain bindings + identity policy** *(backend, security-service)* — (a) a
   security-service domains table
   (many per portal; verification status and TLS status per binding; EPIC-16 custom-domain status
   persisted), with `organization_portal_attributes.custom_domain`
   (`016_create_organization_portal_attributes.ts:70`, a single nullable string with no verification or TLS
   state) migrated into it. It comes **before** the snapshot and the legacy adoption because both need
   somewhere to put a domain's verification and TLS state: without it, adopting the legacy `portal_domains`
   rows (slice 4) would silently drop that state, and the verified-only resolution rule (§2) would have
   nothing to read. (b) An `identity_policy` attribute on the portal (JSON, same shape as the legacy
   `portals.identity_policy`, `012_create_portals_table.ts:90`). Migration 016 has no column for it, yet the
   boot payload derives the signup and forgot-password URLs from it
   (`rowToPortalContext`, `backend/src/repositories/portalRepository.ts:264-296`, `allowSelfSignup` / `allowPasswordLogin`), so
   without a destination, adoption would silently drop each legacy portal's signup / password-reset
   policy.
3. **`portal.updated` snapshot + host-backend resolution read model** *(backend, two services)* — (a)
   security-service adds `portal.updated` (envelope v2, Python mirror) carrying the full attribute snapshot
   (branding, the slice 2 domain bindings and identity policy, catalog mode, billing mode, status), emitted in the create
   transaction and on every attribute change — `portal.created` alone cannot initialise the boot payload, it
   has no branding or domains. (b) The host backend consumes `portal.created` / `portal.updated` /
   `identity.org.updated` (it already runs a consumer for `ref_index`), upserting by snapshot with a version
   guard, so an org-tree portal resolves at its platform subdomain with its own branding and its suspension
   blocks it. (c) Bootstrap for portals that existed before (a): a one-shot owner-mediated backfill —
   security-service re-emits a `portal.updated` snapshot for every existing portal through the outbox (an
   internal, Permit-gated admin operation), so the projection is never seeded by reading another service's
   tables. (d) **`ref_index` backfill:** `ref_index` projects portal existence only from `portal.created`
   (`packages/identity/src/ref-index.ts:206-225`), and the snapshot is a different topic, so (c) alone
   leaves every portal created before slice 1 unknown to L1 checks — and the legacy writer's direct
   `portal.created` publishes carried the legacy portal UUID, not the org UUID. The same backfill operation
   re-emits an idempotent `portal.created` under the canonical id (the portal org's storage UUID) for every
   existing org-tree portal; slice 4 does the same for each adopted legacy portal. No consumer may enforce
   L1 `assertRefExists('portal', …)` on these ids until the backfill has run. Adds the verified-only and
   platform-host-only-fallback rules (§2).
4. **Adopt legacy portal records into security-service** *(backend, security-service, one-shot + map)* —
   legacy portals are not org-tree portals: `provisionPortal` mints a portal UUID **separate** from the org
   UUID (`backend/src/services/portalProvisioning.ts:365` vs `:399`) and writes no
   `organization_portal_attributes` row, which the security routes inner-join
   (`backend/security/src/routes/portals.ts:149-152`) — so today a legacy portal is invisible to the
   contract-of-record API, and `ensureMendysPortal` does the same
   (`backend/src/services/ensureMendysPortal.ts:146-161`). For every non-root `portals` row, executed by the
   owner through its own write path and outbox (never by another service writing its tables): (a) create the
   `organization_portal_attributes` row for `portals.organization_id` from the legacy branding / billing mode
   / owner email / status / `identity_mode` / `identity_policy` (into the slice 2 attribute), with
   **`app_catalog_mode = 'custom'`** — the legacy model has no
   catalog mode and its readers already show a non-root portal only its `portal_apps` rows, so `custom` is
   the mode that preserves today's behaviour (the security API's own default is `inherit`,
   `portals.ts:267`); (b) adopt its `portal_domains` into the slice 2 table with verification and TLS status
   preserved; (c) emit the slice 3 snapshot and an idempotent `portal.created` under the org UUID (the
   slice 3 `ref_index` backfill); (d) publish a durable **legacy-id map**
   `legacy_portal_id → organization_id` (the root's `prt_fuzefront` maps to `ROOT_ORG_ID`). This slice
   rewrites **no** consumer's stored ids — those still have foreign keys into `portals.id` and move in
   slice 5. Idempotent and resumable; a dry-run report lists every unmappable row before anything moves.
   (e) **Write window.** From the adoption run until slice 6 retires it, the legacy writer is still live
   (`/api/v1/admin/portals` → its in-file repository `update`, `backend/src/routes/adminPortals.ts:162-179`,
   which writes name / status / billing mode /
   branding / identity policy to `portals`), so an edit made there after adoption would never reach
   security-service and readers switched in slice 5 would serve stale data. Adoption therefore ends with
   the legacy writer **frozen or forwarded**: either its mutating handlers return `409 PORTAL_ADOPTED` for
   an adopted portal (preferred: smallest, and the security console already covers those edits), or they
   forward the change to security-service's write path instead of writing `portals`. Creation through the
   legacy API is frozen the same way, so no un-adopted portal can appear. Before any service's slice 5
   cutover switches a reader, a **final catch-up** re-runs the idempotent adoption diff (legacy row vs
   security record, field by field) and must report zero differences.
5. **Per-service cutover off the legacy `portals` table** *(backend, one coordinated PR per owning
   service)* — each service, in **one** migration + release, in this order: drop its foreign keys into
   `portals.id`, rewrite its stored legacy portal ids with the slice 4 map, and switch its readers to its own
   projection of the slice 3 snapshot, keyed by the portal org UUID; legacy `portalId` claims keep working
   through a dual-accept window until they expire. A cutover starts only after slice 4's freeze is on
   and its final catch-up reports zero differences. The order inside the migration is forced: rewriting a
   referencing column to an org UUID while the FK into `portals.id` still exists violates the constraint,
   and dropping the FK in a separate earlier release leaves the column unchecked with nothing reading the
   new value. The complete reader inventory is §10a; per service:
   - **applications-service:** drop `portal_apps.portal_id → portals.id`
     (`007_create_portal_apps_table.ts:40-45`) and the boot-time `waitForTable('portals')`
     (`backend/applications/src/index.ts:253`); rewrite `portal_apps.portal_id`; declare the reference in
     `data-contract.json` with L1 checking. Replace `loadPortalAndAuthorize`'s `db('portals')` lookup
     (`backend/applications/src/routes/portal-catalog.ts:71-85` — every org-tree portal 404s on
     `/portals/:portalId/catalog` today) with the projection, keeping the Permit portal-admin check on the
     portal **org UUID**; replace `getRootPortalId` (`app-registry/portalContext.ts:80-91`). **Add the
     catalog-mode branch:** today nothing outside security-service reads `app_catalog_mode` —
     `resolvePortalCatalogContext` marks every non-root claim `scoped`
     (`app-registry/portalContext.ts:141-145`) and the list query then requires a matching enabled
     `portal_apps` row (`app-registry/service.ts:534-543`). So a portal created with the default `inherit`
     would see **no** apps once sessions carry its claim. The reader returns the root catalog for an
     `inherit` portal and the entitlement-filtered catalog for `custom`, read from the projection.
   - **host backend:** drop `users.home_portal_id → portals.id` (`019_users_home_portal_id.ts:124-125`) and
     `organization_invitations.portal_id → portals.id` (`020_organization_invitations_portal_id.ts:32-33`);
     retarget `home_portal_id` to org ancestry (EPIC-17-S7, not merely remapped) and rewrite
     `organization_invitations.portal_id`; switch `scopeToPortal` (`backend/src/utils/scopeToPortal.ts`,
     `routes/organizations.ts:727-733`, `routes/users.ts:75-80`), invitation binding
     (`routes/invitations.ts:220-221`, `organizations.ts:1041-1094`), the resolver and `portalTeardown`
     (`backend/src/services/portalTeardown.ts:69-105`) to the slice 3 projection.
6. **Retire the legacy write path** *(backend + UI)* — `/api/v1/admin/portals` writes move behind the
   security contract; `provisionPortal`'s domain / Authentik brand / redirect / owner-invite steps become saga
   steps triggered by `portal.created`; the direct `portal.created` publish and `ensureMendysPortal`'s direct
   inserts go (Mendys is adopted in 4). Consoles converge (needs frames for the merged console). The `portals`
   / `portal_domains` tables are dropped once §10a has no reader left.
7. **Portal-scoped sessions at the live issuer** *(backend)* — security-service resolves Host → portal next
   to Host → identity tenant and mints the **existing** `portalId` claim — the one claim both downstream
   readers consume (`backend/src/middleware/auth.ts:191-238`,
   `backend/applications/src/app-registry/portalContext.ts:60-64`) — then rejects a session on the wrong
   portal. The claim value must equal what those readers compare it with: the host backend compares it to
   `req.portal.id` (its read model's stored id) and applications-service to its root-portal id, both
   storage form. So either mint the storage-form UUID, or mint the typed `prt_…` form and, in the same
   slice, normalise it with `toUuid` in both readers (plus the legacy `prt_fuzefront` root id, §12
   decision 7) — never one without the other, or every session fails the comparison and gets a 401.
   applications-service drops its "no claim ⇒ root" fallback only once every live session carries the
   claim. Must not ship before slice 5's catalog-mode branch, or every `inherit` portal's users see an empty
   catalog the moment they get a claim.
   **Issuance requires entitlement, not just a host match (security).** Before minting `portalId` the
   issuer checks that the principal is an **active member of the portal org or a descendant org** (the
   security-service membership the org tree already holds), or holds explicit platform-admin authority in
   Permit; otherwise it returns `403` and mints nothing. On a soft portal the shared directory means any
   account can authenticate at the host, so without this check any account could obtain any soft portal's
   claim. In the same slice, every portal-scoped reader stops trusting the claim alone: `scopeToPortal`'s
   `scoped` decision (`backend/src/utils/scopeToPortal.ts:103-127`, used by `GET /api/users`,
   `backend/src/routes/users.ts:84-120`) and the applications catalog context add a Permit check that the
   caller may read in that portal org. Required tests: a **non-member** authenticating on a soft portal's
   host gets no claim (`403`); a member of a descendant org gets the claim; a platform admin gets it; and a
   token carrying a portal claim for a portal the caller is not a member of is refused by
   `GET /api/users` (Permit deny), not served a scoped list.
8. **Portal → identity-tenant link** *(backend + ops)* — `identityTenantId` as a portal attribute,
   validated against `securityService.tenants` at boot and carried in the slice 3 snapshot; Mendys
   enablement is the values change in §3.
9. **Wire-id conformance on `/api/v1/security/portals*`** *(backend + client)* — emit and accept `org_…`
   for the `orgId`/`portalOrgId` fields the frozen contract declares as organization ids, with a dual-accept
   window for the console client. Any field that names the *portal* as the referent uses `prt_…` (§1), so
   `ref_index`/`assertRefExists('portal', …)` keeps working; if the owner instead picks `org_` as the single
   portal wire type (§12 decision 1), this slice must also change every `assertRef('portal', …)` /
   `assertRefExists('portal', …)` call site to `'organization'` and stop projecting `portal.created` under
   entity type `portal` — an explicit identifier migration, not a rename.

### Prerequisites — what each slice needs, and who provides it

`master` = already present today. Every entry in the right-hand column is `master`, an owner decision, or a
slice with a lower number; a dependency on a later slice is an ordering bug.

| Slice | Requires | Provided by |
|---|---|---|
| 1 lifecycle events | `organization_portal_attributes` (016); outbox `enqueueEvent`; frozen `portal.created` + `identity.org.updated` schemas | `master` |
| 2 domain bindings + identity policy | `organization_portal_attributes.custom_domain` to migrate (016); legacy `identity_policy` shape to mirror (012) | `master` |
| 3 snapshot + host read model + `ref_index` backfill | lifecycle events on create/suspend/resume; domains table and identity-policy attribute to snapshot; host `ref_index` consumer; `portal.created` projection in `ref_index` | 1; 2; `master`; `master` |
| 4 adopt legacy records + freeze legacy writes | attributes table + owner write path; domains table and identity-policy attribute to adopt into; `portal.updated` + `portal.created` backfill to announce adopted portals; security write path to forward to (if forwarding) | `master`; 2; 3; `master` |
| 5 per-service cutover | snapshot to project from (incl. catalog mode, identity policy); every portal present in security-service with a catalog mode; legacy-id map; legacy writer frozen/forwarded + zero-diff catch-up; `ref_index` knows every canonical portal id (before L1 on `portal_apps`) | 3; 4; 4; 4; 3 + 4 |
| 6 retire legacy writer | no reader left on `portals` / `portal_domains` (§10a empty); legacy records adopted (incl. Mendys) | 5; 4 |
| 7 portal-scoped sessions | host read model keyed by org UUID; every reader on org UUID with dual-accept; catalog-mode (`inherit`) branch; org membership (incl. descendants) at the issuer for the entitlement check; Permit portal-org read permission for claim-scoped readers | 3; 5; 5; `master` (security-service memberships); `master` (Permit) + 7 |
| 8 identity-tenant link | attribute carried by the snapshot; host projection to consume it; Host → portal at the issuer | 3; 3; 7 |
| 9 wire-id conformance | no legacy portal ids stored or minted anywhere; §12 decision 1 | 5 + 6; owner |

### Per-slice detailed design required

This document is the roadmap: slice order, ownership, and the dependencies above. It is deliberately **not**
the data-migration design of any slice, and it cannot be made complete enough to be one. Every slice PR
must carry its own design, reviewed against the code at the time it is built, covering at least:

- **Field-by-field mapping** for anything it moves or adopts: every source column, its destination, and
  an explicit "dropped because…" for any field with no destination (the `identity_policy` gap was this
  class of finding).
- **Write-window consistency:** which writers are live during the change, how they are frozen or forwarded,
  and the catch-up / zero-diff check that runs before readers switch.
- **Constraint order:** foreign keys, uniqueness and NOT NULL constraints that the migration's steps must
  respect, in the order they run.
- **Event and projection seeding:** which projections (`ref_index`, the host read model, per-service
  projections) must be backfilled, under which canonical ids, before any reader or L1 check depends on them.
- **Rollback:** how the flag-OFF state behaves after the data has moved, and what is reversible.

Findings of those kinds belong in the slice PR's review, not in further rounds on this roadmap. A slice
whose design reveals a new prerequisite adds a row to the table above in the same PR.

---

## 12. Open decisions for the owner

1. **Portal wire type.** A portal is an org, and `portal.created.portalId` equals the organization's UUID.
   This doc keeps `prt_` as the portal's wire type over that same UUID, because the identifier registry and
   `assertRefExists` validate the prefix before existence (§1). The alternative — one wire type (`org_`),
   retiring `prt_` — is cleaner but is a migration of every `'portal'` ref check and of `ref_index`'s
   entity type (slice 9). Which?
2. **Single writer.** This doc assigns portals to security-service and makes the host backend a projection.
   Confirm, since slice 6 deletes the host backend's write path and one of the two consoles.
3. **Unknown-host policy for the shell.** Root fallback only on platform hosts, fail closed elsewhere (this
   doc), or keep today's root fallback everywhere?
4. **Where the identity-tenant binding lives.** On the portal record (this doc, validated against chart
   config) or chart-only?
5. **Per-tenant Google client** for hard tenants (open in #434): shared platform client or one per tenant.
6. **#434 closure.** Its code scope is delivered; close it and track the Mendys enablement as an ops item,
   or keep it open until Mendys logins work end to end?
7. **Legacy `prt_fuzefront` root id.** Migrate the root portal's stored id to a UUID as part of slices 4–5 (it maps to `ROOT_ORG_ID`), or
   leave it until `portals` is retired?

---

## References

- Epics: `docs/planning/epics/EPIC-09-portal-core.md`, `EPIC-10-portal-context-resolution.md`,
  `EPIC-11-tenant-scoped-identity.md`, `EPIC-12-per-portal-app-catalog.md`,
  `EPIC-13-white-label-shell-branding.md`, `EPIC-17-personal-identity-portal-employee-reconciliation.md`.
- Issue: FuzeFront#434 (multi-tenant IdP broker).
- Standards: `governance/identifier-standard.md`, `docs/planning/data-consistency-and-read-models.md`,
  `packages/feature-flags/flag-registry.yaml`.
