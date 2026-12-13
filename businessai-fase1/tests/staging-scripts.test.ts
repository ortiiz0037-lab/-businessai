import { fileURLToPath } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { desiredVariables, pickLatestPreview, planChanges, redeployBody } from '../scripts/staging/vercel-env.mjs'
import { WEBHOOK_EVENTS, webhookUrl } from '../scripts/staging/stripe-webhook.mjs'

// Placeholders only — not credentials.
const ENV = {
  STAGING_URL: 'https://businessai-git-staging-team.vercel.app/',
  STAGING_PROJECT_REF: 'stagingref',
  STAGING_SUPABASE_URL: 'https://stagingref.supabase.co',
  STAGING_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_placeholder',
  STAGING_SUPABASE_SERVICE_ROLE_KEY: 'service_placeholder',
  STRIPE_SECRET_KEY: 'sk_test_placeholder',
  STRIPE_WEBHOOK_SECRET: 'whsec_placeholder',
}

type Op = { op: string; key: string; target: string[]; type?: string; value?: string }

describe('vercel-env: Preview variables only', () => {
  it('builds the 7 staging variables, secrets as sensitive', () => {
    const vars = desiredVariables(ENV) as { key: string; value: string; type: string }[]
    expect(vars.map((v) => v.key)).toEqual([
      'APP_ENV', 'NEXT_PUBLIC_APP_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
      'SUPABASE_SERVICE_ROLE_KEY', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET',
    ])
    expect(vars.find((v) => v.key === 'APP_ENV')?.value).toBe('staging')
    expect(vars.find((v) => v.key === 'NEXT_PUBLIC_APP_URL')?.value).toBe('https://businessai-git-staging-team.vercel.app')
    for (const k of ['SUPABASE_SERVICE_ROLE_KEY', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']) {
      expect(vars.find((v) => v.key === k)?.type).toBe('sensitive')
    }
  })

  it('refuses live keys, http URLs, non-Supabase URLs and the production project', () => {
    expect(() => desiredVariables({ ...ENV, STRIPE_SECRET_KEY: 'sk_live_x' })).toThrow(/TEST/)
    expect(() => desiredVariables({ ...ENV, STRIPE_WEBHOOK_SECRET: 'x' })).toThrow(/whsec_/)
    expect(() => desiredVariables({ ...ENV, STAGING_URL: 'http://x.vercel.app' })).toThrow(/https/)
    expect(() => desiredVariables({ ...ENV, STAGING_SUPABASE_URL: 'https://evil.example.com' })).toThrow(/supabase/)
    expect(() => desiredVariables({ ...ENV, STAGING_PROJECT_REF: 'otherref' })).toThrow(/does not match/)
    expect(() => desiredVariables({ ...ENV, PRODUCTION_PROJECT_REF: 'stagingref' })).toThrow(/PRODUCTION/)
    expect(() => desiredVariables({ ...ENV, STAGING_SUPABASE_SERVICE_ROLE_KEY: '' })).toThrow(/required/)
  })

  const desired = desiredVariables(ENV)

  it('creates missing variables for Preview only', () => {
    const { ops, blocked } = planChanges([], desired)
    expect(blocked).toBe(false)
    expect((ops as Op[]).every((o) => o.op === 'create' && o.target.join() === 'preview')).toBe(true)
  })

  it('updates existing Preview-only entries and ignores Production-only ones', () => {
    const existing = [
      { id: 'e1', key: 'APP_ENV', target: ['preview'], gitBranch: null },
      { id: 'e2', key: 'STRIPE_SECRET_KEY', target: ['production'], gitBranch: null },
    ]
    const { ops } = planChanges(existing, desired) as { ops: Op[] }
    expect(ops.find((o) => o.key === 'APP_ENV')).toMatchObject({ op: 'update', id: 'e1', target: ['preview'] })
    expect(ops.find((o) => o.key === 'STRIPE_SECRET_KEY')).toMatchObject({ op: 'create', target: ['preview'] })
    expect(ops.some((o) => (o as { id?: string }).id === 'e2')).toBe(false)
  })

  it('STOPS when a variable is shared by Production and Preview', () => {
    const existing = [{ id: 's1', key: 'NEXT_PUBLIC_SUPABASE_URL', target: ['production', 'preview'], gitBranch: null }]
    const plan = planChanges(existing, desired)
    expect(plan.blocked).toBe(true)
    expect(plan.shared).toEqual([{ key: 'NEXT_PUBLIC_SUPABASE_URL', target: ['production', 'preview'] }])
  })

  it('with --split-shared only removes "preview" from the shared entry', () => {
    const existing = [{ id: 's1', key: 'NEXT_PUBLIC_SUPABASE_URL', target: ['production', 'preview', 'development'], gitBranch: null }]
    const { ops, blocked } = planChanges(existing, desired, { splitShared: true }) as { ops: Op[]; blocked: boolean }
    expect(blocked).toBe(false)
    const split = ops.find((o) => o.op === 'split')
    expect(split).toEqual({ op: 'split', id: 's1', key: 'NEXT_PUBLIC_SUPABASE_URL', target: ['production', 'development'] })
    expect(split).not.toHaveProperty('value')
    expect(ops.find((o) => o.op === 'create' && o.key === 'NEXT_PUBLIC_SUPABASE_URL')?.target).toEqual(['preview'])
  })

  it('leaves branch-specific entries alone', () => {
    const existing = [{ id: 'b1', key: 'APP_ENV', target: ['preview'], gitBranch: 'feature-x' }]
    const { ops } = planChanges(existing, desired) as { ops: Op[] }
    expect(ops.find((o) => o.key === 'APP_ENV')).toMatchObject({ op: 'create' })
  })
})

describe('stripe-webhook', () => {
  it('points at the staging webhook route, https only, with optional Vercel bypass', () => {
    expect(webhookUrl('https://s.vercel.app/some/path')).toBe('https://s.vercel.app/api/stripe/webhook')
    expect(webhookUrl('https://s.vercel.app', 'byp')).toBe('https://s.vercel.app/api/stripe/webhook?x-vercel-protection-bypass=byp')
    expect(() => webhookUrl('http://s.vercel.app')).toThrow(/https/)
  })

  it('subscribes exactly the events the app handles', () => {
    expect(WEBHOOK_EVENTS).toEqual(expect.arrayContaining([
      'checkout.session.completed', 'customer.subscription.updated', 'customer.subscription.deleted',
      'invoice.paid', 'invoice.payment_failed', 'invoice.payment_action_required',
    ]))
    expect(WEBHOOK_EVENTS).toHaveLength(10)
  })
})

describe('vercel-env: rebuilding the staging preview', () => {
  const branch = 'claude/businessai-platform-audit-vjjcoc'
  const d = (uid: string, over: Record<string, unknown> = {}) =>
    ({ uid, name: 'businessai', state: 'READY', target: null, createdAt: 1, meta: { githubCommitRef: branch }, ...over })

  it('picks the newest READY preview of the branch', () => {
    const picked = pickLatestPreview([
      d('old', { createdAt: 1 }), d('new', { createdAt: 3 }), d('building', { createdAt: 4, state: 'BUILDING' }),
      d('other-branch', { createdAt: 5, meta: { githubCommitRef: 'feature' } }),
    ], branch)
    expect(picked.uid).toBe('new')
  })

  it('never picks or redeploys a production deployment', () => {
    expect(pickLatestPreview([d('prod', { target: 'production', createdAt: 9 })], branch)).toBeNull()
    expect(() => redeployBody(d('prod', { target: 'production' }))).toThrow(/production/)
    expect(() => redeployBody(null)).toThrow()
    const body = redeployBody(d('p1'))
    expect(body).toEqual({ name: 'businessai', deploymentId: 'p1' })
    expect(body).not.toHaveProperty('target')
  })
})

describe('auth-check (read-only Preview sign-in check)', () => {
  it('finds Supabase project refs and Next.js scripts', async () => {
    const { supabaseRefs, nextScripts } = await import('../scripts/staging/auth-check.mjs')
    const js = 'a="https://wbfpvxptoujgvflljasc.supabase.co";b="https://wbfpvxptoujgvflljasc.supabase.co/auth";c="https://example.com"'
    expect(supabaseRefs(js)).toEqual(['wbfpvxptoujgvflljasc'])
    expect(supabaseRefs(js + ' https://rugqcumiuqrjbfwpuslm.supabase.co')).toEqual(['rugqcumiuqrjbfwpuslm', 'wbfpvxptoujgvflljasc'])
    const html = '<script src="/_next/static/chunks/app.js" async></script><script src="https://cdn.example/x.js"></script>'
    expect(nextScripts(html)).toEqual(['/_next/static/chunks/app.js'])
  })
})

describe('staging.yml: what each label runs', () => {
  const yml = readFileSync(new URL('../../.github/workflows/staging.yml', import.meta.url), 'utf8')
  const expr = (key: string) => {
    const m = new RegExp(`\\n      ${key}: \\$\\{\\{ (.+) \\}\\}`).exec(yml)
    if (!m) throw new Error(`no ${key}`)
    return m[1]
  }
  /** Evaluates a GitHub expression for a label event (inputs are undefined on label events). */
  const evalFor = (key: string, label: string) => {
    const js = expr(key)
      .replace(/github\.event\.label\.name/g, JSON.stringify(label))
      .replace(/github\.event_name/g, '"pull_request"')
      .replace(/inputs\.\w+/g, 'undefined')
      .replace(/vars\.\w+/g, '"x"')
    return new Function(`return (${js})`)()
  }
  const flags = (label: string) => Object.fromEntries(
    ['MODE', 'DO_MIGRATIONS', 'DO_STRIPE', 'DO_VERCEL', 'DO_TESTS', 'DO_PREVIEW_SUPABASE'].map((k) => [k, evalFor(k, label)]))

  it('staging:migrate runs ONLY the migrations', () => {
    expect(flags('staging:migrate')).toEqual({
      MODE: 'migrate', DO_MIGRATIONS: true, DO_STRIPE: false, DO_VERCEL: false, DO_TESTS: false, DO_PREVIEW_SUPABASE: false,
    })
  })

  it('staging:migrate-modules: same migrate mode and guards, ONLY the migrations, pinned module list', () => {
    expect(flags('staging:migrate-modules')).toEqual({
      MODE: 'migrate', DO_MIGRATIONS: true, DO_STRIPE: false, DO_VERCEL: false, DO_TESTS: false, DO_PREVIEW_SUPABASE: false,
    })
    // the approved list is pinned in the file: ORDER from 0015 to 0035 (applied to staging with the owner's approval).
    // Later drafts (0036 …) are NOT in it: each needs its own approval, and until then the label stops at
    // "MODULE_DRAFTS does not match ORDER" before touching anything (fail-closed).
    const pinned = /\n      MODULE_DRAFTS: ([0-9a-z_,]+)\n/.exec(yml)?.[1] ?? ''
    const order = /ORDER=\(([\s\S]*?)\)/.exec(readFileSync(new URL('../scripts/staging/apply-migrations.sh', import.meta.url), 'utf8'))![1].match(/\d{4}[a-z]?_[a-z0-9_]+/g)!
    const after14a = order.slice(order.indexOf('0014a_permissions') + 1)
    expect(pinned.split(',')).toEqual(after14a.slice(0, after14a.indexOf('0035_crm') + 1))
    for (const m of after14a.slice(after14a.indexOf('0035_crm') + 1)) {
      expect(pinned.split(',')).not.toContain(m)
      expect(readFileSync(new URL(`../supabase/migrations/${m}.sql`, import.meta.url), 'utf8')).toMatch(/^-- STAGING-GATE: approval required/m)
    }
    expect(pinned.split(',')[0]).toBe('0015_documents_lifecycle')
    expect(pinned.split(',').at(-1)).toBe('0035_crm')
    // APPROVED_DRAFTS comes from the pinned list only for that exact label; never from label text
    const ad = yml.match(/APPROVED_DRAFTS: \$\{\{ (.+) \}\}/g)!
    expect(ad).toHaveLength(2)
    for (const e of ad) expect(e).toContain("github.event.label.name == 'staging:migrate-modules' && env.MODULE_DRAFTS")
    expect(yml).not.toMatch(/APPROVED_DRAFTS:.*github\.event\.label\.name[^=]*\}\}/)
    // the apply only runs when the dry run lists exactly the approved list; then each migration is checked read-only
    expect(yml).toContain('STOP: the dry run does not list exactly 0015…0035; nothing applied')
    expect(yml).toContain("PGOPTIONS='-c default_transaction_read_only=on'")
    expect(yml).toContain('supabase/inspect/inspect_migration_state_staging.sql')
    // the migrate guard (pinned staging ref, production refused) applies to it too: it runs for MODE == migrate
    expect(yml).toMatch(/name: "M\. Migrate guard[^\n]*\n\s+if: env\.MODE == 'migrate'/)
    expect(yml).toContain('MODULE_DRAFTS does not match ORDER after 0014a_permissions')
  })

  it('staging:migrate-0036: migrate mode only, approves ONLY the pinned 0036 draft, rolled-back checks', () => {
    expect(flags('staging:migrate-0036')).toEqual({
      MODE: 'migrate', DO_MIGRATIONS: true, DO_STRIPE: false, DO_VERCEL: false, DO_TESTS: false, DO_PREVIEW_SUPABASE: false,
    })
    // the single approved draft is pinned in the file (never from the label, a variable or an input)
    expect(evalFor('SINGLE_DRAFT', 'staging:migrate-0036')).toBe('0036_workforce_access_check')
    expect(evalFor('SINGLE_RUN', 'staging:migrate-0036')).toBe(true)
    // the module list is unchanged and does not include 0036
    const pinned = /\n      MODULE_DRAFTS: ([0-9a-z_,]+)\n/.exec(yml)?.[1] ?? ''
    expect(pinned.split(',')).not.toContain('0036_workforce_access_check')
    // both APPROVED_DRAFTS expressions: 0036 only with that exact label
    const ad = yml.match(/APPROVED_DRAFTS: \$\{\{ (.+) \}\}/g)!
    expect(ad).toHaveLength(2)
    for (const e of ad) expect(e).toContain("env.SINGLE_RUN == 'true' && env.SINGLE_DRAFT")
    // dry run first: stops unless exactly 0036 is pending and nothing is held; then the rolled-back checks
    expect(yml).toContain('STOP: the dry run does not list exactly $SINGLE_DRAFT; nothing applied')
    expect(yml).toContain('ERROR: $SINGLE_DRAFT is not in ORDER')
    expect(yml).toContain('bash scripts/staging/verify-0036.sh')
    // the migrate guard (pinned staging ref, production refused) runs for it: MODE == migrate
    expect(yml).toMatch(/PINNED_STAGING_REF: wbfpvxptoujgvflljasc/)
    expect(yml).toMatch(/PINNED_PRODUCTION_REF: rugqcumiuqrjbfwpuslm/)
    const v = readFileSync(new URL('../scripts/staging/verify-0036.sh', import.meta.url), 'utf8')
    expect(v).toContain("printf 'begin;\\n\\\\i %s\\nrollback;\\n'")
    // project check: same strict criterion as apply-migrations.sh, Production required and refused (verify-lib.sh)
    expect(v).toContain('strict_staging_url "${STAGING_DB_URL:-}" "${EXPECT_STAGING_REF:-}" "${PRODUCTION_PROJECT_REF:-}" || exit 1')
    expect(readFileSync(new URL('../scripts/staging/verify-lib.sh', import.meta.url), 'utf8')).toContain('ERROR: STAGING_DB_URL points at the PRODUCTION project')
    expect(v).not.toMatch(/^\s*commit\b/im)
  })

  it('staging:migrate-0037 … 0053: one pinned draft per label, migrate mode only, later drafts must stay held', () => {
    // the Staging order, as the guard reads it: ORDER (also Production's plan) then STAGING_ONLY
    const src = readFileSync(new URL('../scripts/staging/apply-migrations.sh', import.meta.url), 'utf8')
    const order = [/\nORDER=\(([\s\S]*?)\n\)/, /\nSTAGING_ONLY=\(([\s\S]*?)\n\)/].flatMap((re) => re.exec(src)![1].match(/\d{4}[a-z]?_[a-z0-9_]+/g)!)
    expect(yml).toContain(`order=$(sed -n -e '/^ORDER=(/,/^)/p' -e '/^STAGING_ONLY=(/,/^)/p' scripts/staging/apply-migrations.sh | grep -oE '[0-9]{4}[a-z]?_[a-z0-9_]+')`)
    const drafts = order.slice(order.indexOf('0037_studio_branches'))
    // after 0045: the Staging-only 0054 first, then 0046–0053 in Production's phase-3 order (0053 first, 0052 last)
    expect(drafts.slice(drafts.indexOf('0045_platform_stabilization') + 1, drafts.indexOf('0045_platform_stabilization') + 3)).toEqual(['0054_ai_spend_guard', '0053_definer_helper_scope'])
    expect(drafts.at(-1)).toBe('0052_mfa')
    expect(drafts).toHaveLength(18)
    for (const d of drafts) {
      const label = `staging:migrate-${d.slice(0, 4)}`
      expect(flags(label), label).toEqual({ MODE: 'migrate', DO_MIGRATIONS: true, DO_STRIPE: false, DO_VERCEL: false, DO_TESTS: false, DO_PREVIEW_SUPABASE: false })
      expect(evalFor('SINGLE_RUN', label), label).toBe(true)
      expect(evalFor('SINGLE_DRAFT', label), label).toBe(d)
      expect(yml, label).toContain(`github.event.label.name == '${label}'`)
      expect(readFileSync(new URL(`../supabase/migrations/${d}.sql`, import.meta.url), 'utf8')).toMatch(/^-- STAGING-GATE: approval required/m)
      expect(existsSync(new URL(`../supabase/rollback/${d.slice(0, 4)}_rollback.sql`, import.meta.url)), d).toBe(true)
    }
    // anything else approves nothing and is not a single-draft run (the name never comes from the label text)
    for (const l of ['staging:migrate-0055', 'staging:migrate-0037_studio_branches', 'staging:migrate-0046_assistant_action_kinds', 'staging:migrate-0045,0046', 'staging:migrate-0046,0047', 'staging:run'])
      expect([evalFor('SINGLE_RUN', l), evalFor('SINGLE_DRAFT', l)], l).toEqual([false, ''])
    expect(yml).not.toContain("github.event.label.name == 'staging:migrate-0055'")
    // each label pins a different draft: no label can approve two
    expect(new Set(drafts.map((d) => evalFor('SINGLE_DRAFT', `staging:migrate-${d.slice(0, 4)}`))).size).toBe(drafts.length)
    // the shell of the guard: the drafts after the approved one, taken from ORDER
    const laterLine = /\n\s+(later=\$\(sed [^\n]+)\n/.exec(yml)![1]
    const later = (d: string) => execFileSync('bash', ['-c', `order="$(printf '%s\\n' ${order.join(' ')})"; SINGLE_DRAFT=${d}; ${laterLine}; printf '%s' "$later"`]).toString()
    expect(later('0037_studio_branches')).toBe(drafts.slice(1).join(' '))
    expect(later('0044_pos')).toBe(drafts.slice(drafts.indexOf('0045_platform_stabilization')).join(' '))
    expect(later('0045_platform_stabilization')).toBe('0054_ai_spend_guard 0053_definer_helper_scope 0046_assistant_action_kinds 0047_assistant_writes 0048_scheduler 0049_assistant_operations 0050_scheduler_controls 0051_inventory_ledger 0052_mfa')
    expect(later('0054_ai_spend_guard')).toBe('0053_definer_helper_scope 0046_assistant_action_kinds 0047_assistant_writes 0048_scheduler 0049_assistant_operations 0050_scheduler_controls 0051_inventory_ledger 0052_mfa')
    expect(later('0053_definer_helper_scope')).toBe('0046_assistant_action_kinds 0047_assistant_writes 0048_scheduler 0049_assistant_operations 0050_scheduler_controls 0051_inventory_ledger 0052_mfa')
    expect(later('0046_assistant_action_kinds')).toBe('0047_assistant_writes 0048_scheduler 0049_assistant_operations 0050_scheduler_controls 0051_inventory_ledger 0052_mfa')
    expect(later('0052_mfa')).toBe('')
    // the apply stops unless the dry run holds exactly those later drafts
    const heldLine = /\n\s+(held="\$\(grep '\^Held'[^\n]+)\n/.exec(yml)![1]
    const held = (plan: string) => execFileSync('bash', ['-c', `${heldLine}; printf '%s' "$held"`], { env: { ...process.env, plan } }).toString()
    expect(held('Pending: 0037_studio_branches\nHeld (draft not approved — pass APPROVED_DRAFTS to apply): 0038_studio_finance 0039_catalog')).toBe('0038_studio_finance 0039_catalog')
    expect(held('Pending: 0045_platform_stabilization')).toBe('')
    expect(yml).toContain(`[ "$held" = "$SINGLE_LATER" ] || { echo "STOP: held drafts are '$held', expected '$SINGLE_LATER'; nothing applied"; exit 1; }`)
    // after the apply: applied up to the draft, the later ones must still be "not applied"
    const badLine = /\n\s+(bad="\$\(grep -E '\^00'[^\n]+)\n/.exec(yml)![1]
    const bad = (state: string, laterList: string) => execFileSync('bash', ['-c', `${badLine}; printf '%s' "$bad"`], { env: { ...process.env, state, SINGLE_LATER: laterList } }).toString()
    const st = '0036_workforce_access_check|applied|x\n0037_studio_branches|applied|x\n0038_studio_finance|not applied|x\n0008_definer_function_grants|n/a|x'
    expect(bad(st, '0038_studio_finance')).toBe('')
    expect(bad(st, '')).toContain('0038_studio_finance')
    expect(bad(st.replace('0037_studio_branches|applied', '0037_studio_branches|not applied'), '0038_studio_finance')).toContain('0037_studio_branches')
    expect(bad(st.replace('0038_studio_finance|not applied', '0038_studio_finance|applied'), '0038_studio_finance')).toContain('0038_studio_finance')
    // each step's read-only checks
    expect(yml).toContain('bash scripts/staging/verify-step.sh "$SINGLE_DRAFT"')
    const vs = readFileSync(new URL('../scripts/staging/verify-step.sh', import.meta.url), 'utf8')
    expect(vs).toContain('strict_staging_url "${STAGING_DB_URL:-}" "${EXPECT_STAGING_REF:-}" "${PRODUCTION_PROJECT_REF:-}" || exit 1')
    expect(vs).toContain("PGOPTIONS='-c default_transaction_read_only=on'")
    for (const d of drafts) expect(vs, d).toContain(`  ${d})`)
  })

  it('the other labels keep their behaviour', () => {
    expect(flags('staging:check')).toEqual({ MODE: 'check', DO_MIGRATIONS: true, DO_STRIPE: true, DO_VERCEL: true, DO_TESTS: false, DO_PREVIEW_SUPABASE: true })
    expect(flags('staging:preview')).toEqual({ MODE: 'preview', DO_MIGRATIONS: false, DO_STRIPE: false, DO_VERCEL: false, DO_TESTS: false, DO_PREVIEW_SUPABASE: true })
    expect(flags('staging:run')).toEqual({ MODE: 'run', DO_MIGRATIONS: true, DO_STRIPE: true, DO_VERCEL: true, DO_TESTS: true, DO_PREVIEW_SUPABASE: false })
  })

  it('the job only starts for the five exact labels', () => {
    for (const l of ['staging:check', 'staging:preview', 'staging:migrate', 'staging:migrate-modules', 'staging:run']) expect(yml).toContain(`github.event.label.name == '${l}'`)
    expect(yml).toMatch(/github\.event\.pull_request\.head\.repo\.full_name == github\.repository/)
  })

  it('migrate mode pins the staging project and refuses production', () => {
    expect(yml).toMatch(/PINNED_STAGING_REF: wbfpvxptoujgvflljasc/)
    expect(yml).toMatch(/PINNED_PRODUCTION_REF: rugqcumiuqrjbfwpuslm/)
    expect(yml).toMatch(/EXPECT_STAGING_REF: \$\{\{ env\.MODE == 'migrate' && env\.PINNED_STAGING_REF/)
    expect(yml).toMatch(/DRY_RUN=1 EXPECT_NONE=1 STATUS=1 (VERIFY_0014A=1 )?bash scripts\/staging\/apply-migrations\.sh/)
    // Every step that writes to Stripe or Vercel is gated by a flag that is false in migrate mode.
    for (const step of ['2a. Stripe TEST', '2b. Stripe TEST', '3. Vercel', '4a. Smoke', '4b. Billing', '4c. RLS']) {
      const start = yml.indexOf(`      - name: ${step}`)
      expect(start, step).toBeGreaterThan(0)
      const block = yml.slice(start).split('\n      - name')[0]
      expect(block, step).toMatch(/if: env\.DO_(STRIPE|VERCEL|TESTS) == 'true'/)
    }
  })
})

describe('staging-test.yml (label staging:test): tests only, no configuration', () => {
  const yml = readFileSync(new URL('../../.github/workflows/staging-test.yml', import.meta.url), 'utf8')
  const step = (name: string) => {
    const start = yml.indexOf(`      - name: ${name}`)
    expect(start, name).toBeGreaterThan(0)
    return yml.slice(start).split('\n      - name')[0]
  }
  it('runs only on the exact label, never from forks', () => {
    expect(yml).toMatch(/github\.event\.label\.name == 'staging:test' &&/)
    expect(yml).toMatch(/github\.event\.pull_request\.head\.repo\.full_name == github\.repository/)
    expect(yml).toMatch(/types: \[labeled\]/)
    expect(yml).not.toMatch(/workflow_dispatch|push:/)
  })
  it('writes no Stripe, Vercel or database configuration', () => {
    for (const writer of ['stripe-setup-test', 'stripe-webhook', 'vercel-env', 'preview-supabase', 'apply-migrations', 'VERCEL_TOKEN', 'STAGING_DB_URL']) {
      expect(yml, writer).not.toContain(writer)
    }
  })
  it('staging only and Stripe TEST only, pinned in the file', () => {
    expect(yml).toMatch(/PINNED_STAGING_REF: wbfpvxptoujgvflljasc/)
    expect(yml).toMatch(/PINNED_PRODUCTION_REF: rugqcumiuqrjbfwpuslm/)
    const guard = step('Guard')
    expect(guard).toContain('[ "$STAGING_PROJECT_REF" = "$PINNED_STAGING_REF" ]')
    expect(guard).toMatch(/\^\(sk\|rk\)_test_/)
    expect(guard).toContain('"$PINNED_PRODUCTION_REF"')
  })
  it('billing and RLS run even if an earlier test fails, but never without the guard', () => {
    for (const s of ['2. Billing', '3. RLS']) {
      expect(step(s), s).toContain("if: ${{ !cancelled() && steps.guard.outcome == 'success' }}")
    }
    expect(step('2. Billing')).toContain('node scripts/staging/e2e-billing.mjs')
  })
  it('skipped RLS suites count as a failure', () => {
    const rls = step('3. RLS')
    expect(rls).toContain('tests/rls.test.ts tests/rls-business.test.ts')
    expect(rls).toContain('numPendingTests')
    expect(rls).toContain('RLS_TEST_PROJECT_REF: ${{ env.STAGING_PROJECT_REF }}')
  })
})

describe('staging.yml ignores the staging:test label', () => {
  const yml = readFileSync(new URL('../../.github/workflows/staging.yml', import.meta.url), 'utf8')
  it('its job condition lists only its own four labels', () => {
    const cond = yml.slice(yml.indexOf('    if: >-'), yml.indexOf('    runs-on:'))
    expect(cond).not.toContain('staging:test')
  })
})

describe('migrations: order, identifiers and transactions (apply-migrations.sh)', () => {
  const script = readFileSync(new URL('../scripts/staging/apply-migrations.sh', import.meta.url), 'utf8')
  const order = [/\nORDER=\(\n([\s\S]*?)\n\)/, /\nSTAGING_ONLY=\(\n([\s\S]*?)\n\)/].flatMap((re) => re.exec(script)![1].split('\n').map((l) => l.trim()).filter(Boolean))
  const dir = new URL('../supabase/migrations/', import.meta.url)
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).map((f) => f.replace(/\.sql$/, '')).sort()
  const sql = (name: string) => readFileSync(new URL(`${name}.sql`, dir), 'utf8')
  // Statement-level lines only (comments and dollar-quoted bodies keep
  // `begin` inside DO blocks and functions, which is not a transaction).
  const topLevel = (text: string) => text.replace(/\$([a-z]*)\$[\s\S]*?\$\1\$/g, '').split('\n')
    .map((l) => l.replace(/--.*$/, '').trim()).filter(Boolean)

  it('ORDER lists every migration file exactly once, and nothing else', () => {
    expect([...order].sort()).toEqual(files)
    expect(new Set(order).size).toBe(order.length)
  })
  it('the ORDER block (Production\'s plan, read by scripts/production/lib.sh) ends at 0045; 0046 … only in STAGING_ONLY, appended at run time', () => {
    const prodBlock = /\nORDER=\(\n([\s\S]*?)\n\)/.exec(script)![1].split('\n').map((l) => l.trim()).filter(Boolean)
    expect(prodBlock.at(-1)).toBe('0045_platform_stabilization')
    expect(prodBlock.some((n) => n >= '0046')).toBe(false)
    const only = /\nSTAGING_ONLY=\(\n([\s\S]*?)\n\)/.exec(script)![1].split('\n').map((l) => l.trim()).filter(Boolean)
    expect(only).toEqual(['0054_ai_spend_guard', '0053_definer_helper_scope', '0046_assistant_action_kinds', '0047_assistant_writes', '0048_scheduler', '0049_assistant_operations', '0050_scheduler_controls', '0051_inventory_ledger', '0052_mfa'])
    // first the Staging-only 0054 (Preview AI spend guard; never in Production's plan), then exactly Production's
    // phase 3 (scripts/production/lib.sh PHASE3, read by bash, not copied)
    const phase3 = execFileSync('bash', ['-c', 'source scripts/production/lib.sh; printf "%s\\n" $PHASE3']).toString().trim().split('\n')
    expect(only.slice(1)).toEqual(phase3)
    expect(only[0]).toBe('0054_ai_spend_guard')
    expect(phase3).not.toContain('0054_ai_spend_guard')
    // nothing of Production (plan, scripts, workflows, inspection) names 0054 or the guard
    const prodOrder = execFileSync('bash', ['-c', 'source scripts/production/lib.sh; prod_order']).toString()
    expect(prodOrder).not.toMatch(/0054|ai_spend/)
    const prodFiles = [...readdirSync(new URL('../scripts/production/', import.meta.url)).map((f) => `scripts/production/${f}`),
      ...readdirSync(new URL('../../.github/workflows/', import.meta.url)).filter((f) => f.startsWith('production-')).map((f) => `../.github/workflows/${f}`)]
    for (const f of prodFiles) expect(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), f).not.toMatch(/0054|ai_spend/)
    expect(sql('0054_ai_spend_guard')).toMatch(/^-- STAGING-GATE: approval required \(Staging only: never part of the Production plan\)/m)
    expect(sql('0054_ai_spend_guard')).toMatch(/BA0054: Staging only/)
    // "later" is the Staging order, never the name: verify-step.sh must not compare names (0053 runs first)
    const vs = readFileSync(new URL('../scripts/staging/verify-step.sh', import.meta.url), 'utf8')
    expect(vs).not.toContain("name > '$step'")
    expect(vs).toContain(`sed -n -e '/^ORDER=(/,/^)/p' -e '/^STAGING_ONLY=(/,/^)/p' "$here/apply-migrations.sh"`)
    for (const n of only) expect(sql(n), n).toMatch(/^-- STAGING-GATE: approval required/m)
    expect(script).toMatch(/\n\)\nORDER\+=\("\$\{STAGING_ONLY\[@\]\}"\)\n/)
    expect(script.indexOf('ORDER+=("${STAGING_ONLY[@]}")')).toBeLessThan(script.indexOf('for name in "${ORDER[@]}"'))
  })
  it('0014a_permissions is recognised and runs right after 0011', () => {
    expect(order).toContain('0014a_permissions')
    expect(order.indexOf('0014a_permissions')).toBe(order.indexOf('0011_usage_limits') + 1)
  })
  it('numbering (docs/MIGRATIONS.md): from 0010 to 0045, ORDER is the file-name order, strictly increasing; 0046 … in STAGING_ONLY (phase-3 order)', () => {
    const recent = order.slice(order.indexOf('0010_billing'), order.indexOf('0045_platform_stabilization') + 1)
    expect(recent).toEqual([...recent].sort())
    const nums = recent.map((n) => n.slice(0, 5))
    expect(new Set(nums).size).toBe(nums.length)
    // Retired reservations: never reuse a suffix letter after 0014a.
    for (const name of order.slice(order.indexOf('0014a_permissions') + 1)) expect(name, name).toMatch(/^\d{4}_[a-z0-9_]+$/)
    expect(order.some((n) => /^(0012|0013|0014b)_/.test(n))).toBe(false)
  })
  it('identifiers are safe to store in ba_meta.applied_migrations', () => {
    for (const name of order) expect(name, name).toMatch(/^\d{4}[a-z]?_[a-z0-9_]+$/)
    expect(script).toMatch(/name text primary key, sha256 text not null/)
    expect(script).toMatch(/on conflict \(name\) do update/)
  })
  it('the record is written only after the file succeeded (set -e + ON_ERROR_STOP)', () => {
    expect(script).toMatch(/set -euo pipefail/)
    expect(script).toMatch(/-v ON_ERROR_STOP=1/)
    const apply = script.slice(script.indexOf('for name in "${pending[@]}"'))
    expect(apply.indexOf('psqlx -f "$file"')).toBeLessThan(apply.indexOf('insert into ba_meta.applied_migrations'))
  })
  it('from 0014a on, each migration is one explicit transaction', () => {
    const recent = order.slice(order.indexOf('0014a_permissions'))
    expect(recent.length).toBeGreaterThan(0)
    for (const name of recent) {
      const lines = topLevel(sql(name))
      expect(lines[0], `${name}: first statement`).toMatch(/^begin;$/i)
      expect(lines.at(-1), `${name}: last statement`).toMatch(/^commit;$/i)
      expect(lines.filter((l) => /^(begin|start transaction|commit|end|rollback)\s*;/i.test(l)), name).toHaveLength(2)
      expect(sql(name), `${name}: statements that cannot run in a transaction`).not.toMatch(/\bconcurrently\b|^\s*vacuum\b|alter\s+system/im)
      expect(sql(name), `${name}: lock_timeout`).toMatch(/set local lock_timeout/)
    }
  })
  it('0014a: fixed search_path on every SECURITY DEFINER function, and a rollback script', () => {
    const text = sql('0014a_permissions')
    const fns = [...text.matchAll(/create or replace function[\s\S]*?\$\$;/g)].map((m) => m[0])
    expect(fns.length).toBe(3)
    for (const f of fns) expect(f).toMatch(/security definer set search_path = ''/)
    expect(existsSync(new URL('../supabase/rollback/0014a_rollback.sql', import.meta.url))).toBe(true)
  })
  it('from 0014a on: every SECURITY DEFINER function has a fixed search_path, and each migration has a rollback', () => {
    for (const name of order.slice(order.indexOf('0014a_permissions'))) {
      const text = sql(name)
      for (const m of text.matchAll(/create or replace function[\s\S]*?\$\$;/g)) {
        if (/security definer/.test(m[0])) expect(m[0], name).toMatch(/security definer set search_path = ''/)
      }
      const rb = new URL(`../supabase/rollback/${name.slice(0, name.indexOf('_'))}_rollback.sql`, import.meta.url)
      expect(existsSync(rb), `${name}: rollback`).toBe(true)
    }
  })
})

describe('draft gate (review finding I12): a draft in ORDER is never applied without explicit approval', () => {
  const gate = fileURLToPath(new URL('../scripts/staging/draft-gate.sh', import.meta.url))
  const mig = fileURLToPath(new URL('../supabase/migrations', import.meta.url))
  const runKnown = (approved: string, known: string, ...names: string[]) =>
    spawnSync('bash', ['-c', `source "$0"; draft_gate "$1" "$2" "$3" "\${@:4}"`, gate, mig, approved, known, ...names], { encoding: 'utf8' })
      .stdout.trim().split('\n')
  const run = (approved: string, ...names: string[]) => runKnown(approved, '', ...names)
  const script = readFileSync(new URL('../scripts/staging/apply-migrations.sh', import.meta.url), 'utf8')
  const yml = readFileSync(new URL('../../.github/workflows/staging.yml', import.meta.url), 'utf8')

  it('0015 and 0016 carry the gate marker; already-applied migrations do not', () => {
    for (const n of ['0015_documents_lifecycle', '0016_billing_hardening'])
      expect(readFileSync(`${mig}/${n}.sql`, 'utf8')).toMatch(/^-- STAGING-GATE: approval required/m)
    for (const n of ['0011_usage_limits', '0014a_permissions'])
      expect(readFileSync(`${mig}/${n}.sql`, 'utf8')).not.toMatch(/^-- STAGING-GATE/m)
  })
  it('without approval a draft and everything after it are held', () => {
    expect(run('', '0011_usage_limits', '0015_documents_lifecycle', '0016_billing_hardening'))
      .toEqual(['RUN 0011_usage_limits', 'HOLD 0015_documents_lifecycle', 'HOLD 0016_billing_hardening'])
  })
  it('approving one draft runs it and still holds the next draft', () => {
    expect(run('0015_documents_lifecycle', '0015_documents_lifecycle', '0016_billing_hardening'))
      .toEqual(['RUN 0015_documents_lifecycle', 'HOLD 0016_billing_hardening'])
    expect(run('0015_documents_lifecycle,0016_billing_hardening', '0015_documents_lifecycle', '0016_billing_hardening'))
      .toEqual(['RUN 0015_documents_lifecycle', 'RUN 0016_billing_hardening'])
  })
  it('a gated migration already applied with exactly this content re-runs in a cascade (lost record) without new approval', () => {
    expect(runKnown('', '0015_documents_lifecycle,0016_billing_hardening,', '0014a_permissions', '0015_documents_lifecycle', '0016_billing_hardening'))
      .toEqual(['RUN 0014a_permissions', 'RUN 0015_documents_lifecycle', 'RUN 0016_billing_hardening'])
    // 0015 known, 0016 never applied: 0016 still waits.
    expect(runKnown('', '0015_documents_lifecycle,', '0015_documents_lifecycle', '0016_billing_hardening'))
      .toEqual(['RUN 0015_documents_lifecycle', 'HOLD 0016_billing_hardening'])
  })
  it('a partial name or a missing file is never approved', () => {
    expect(run('0015', '0015_documents_lifecycle')).toEqual(['HOLD 0015_documents_lifecycle'])
    expect(run('9999_missing', '9999_missing')).toEqual(['HOLD 9999_missing'])
  })
  it('apply-migrations.sh applies only what the gate lets run; drafts come only from a manual run or the pinned list of staging:migrate-modules', () => {
    expect(script).toMatch(/source "\$HERE\/draft-gate.sh"/)
    expect(script).toMatch(/\[\[ -n "\$recorded" && "\$recorded" == "\$sum" \]\] && known\+="\$name,"/)
    expect(script.indexOf('draft_gate "$MIG"')).toBeLessThan(script.indexOf('for name in "${pending[@]}"; do\n  file='))
    expect(yml).toMatch(/APPROVED_DRAFTS: \$\{\{ github\.event\.label\.name == 'staging:migrate-modules' && env\.MODULE_DRAFTS \|\| env\.SINGLE_RUN == 'true' && env\.SINGLE_DRAFT \|\| github\.event_name == 'workflow_dispatch' && inputs\.approved_drafts \|\| '' \}\}/)
    // every other label passes nothing: the list exists only behind that exact label
    expect(yml).toMatch(/MODULES_RUN: \$\{\{ github\.event\.label\.name == 'staging:migrate-modules' \}\}/)
    expect(yml.match(/APPROVED_DRAFTS:/g)).toHaveLength(2)
  })
})

describe('staging suites: guarded and listed in staging:test', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/staging-test.yml', import.meta.url), 'utf8')
  const run = workflow.slice(workflow.indexOf('npx vitest run'), workflow.indexOf('--reporter=verbose'))
  const suites = readdirSync(new URL('./', import.meta.url))
    .filter((f) => f.endsWith('.test.ts') && f !== 'staging-helpers.test.ts')
    .filter((f) => /from '\.\/staging-helpers'/.test(readFileSync(new URL(f, import.meta.url), 'utf8')))
  it('every suite using the staging helpers runs in staging:test (and is never silently left out)', () => {
    expect(suites.length).toBeGreaterThan(0)
    for (const f of suites) expect(run, f).toContain(`tests/${f}`)
  })
  it('every staging suite gates on stagingEnv (ref = URL, never production)', () => {
    for (const f of suites) expect(readFileSync(new URL(f, import.meta.url), 'utf8'), f).toMatch(/stagingEnv\.enabled/)
  })
})

describe('verify_0014a.sql: strictly read-only 0014a verification', () => {
  const file = readFileSync(new URL('../supabase/inspect/verify_0014a.sql', import.meta.url), 'utf8')
  const code = file.replace(/--.*$/gm, '').replace(/'[^']*'/g, "''")
  const script = readFileSync(new URL('../scripts/staging/apply-migrations.sh', import.meta.url), 'utf8')
  const staging = readFileSync(new URL('../../.github/workflows/staging.yml', import.meta.url), 'utf8')
  it('is a single SELECT with no writes, DDL or transaction control', () => {
    expect(code.trim()).toMatch(/^with\b[\s\S]*\bselect\b[\s\S]*;$/i)
    expect(code.match(/;/g)).toHaveLength(1)
    expect(code).not.toMatch(/\b(insert|update|delete|merge|truncate|create|alter|drop|grant|revoke|comment|copy|vacuum|analyze|call|do|begin|commit|rollback|set|reset|lock|refresh|nextval|setval|pg_terminate_backend|pg_cancel_backend|lo_\w+|dblink\w*)\b/i)
  })
  it('apply-migrations.sh runs it only in DRY_RUN, read-only, and only when 0014a is recorded', () => {
    const dry = script.slice(script.indexOf('if [[ "${DRY_RUN:-0}" == "1" ]]; then\n  if [[ "${STATUS'), script.indexOf('DRY_RUN=1: nothing applied.'))
    expect(dry).toContain('-f "$VERIFY_E3"')
    expect(dry).toMatch(/PGOPTIONS="-c default_transaction_read_only=on" psqlx -tA \\\n\s+-c "begin transaction read only" -f "\$VERIFY_E3" -c "rollback"/)
    expect(dry).toMatch(/where name = '0014a_permissions'/)
    expect(dry).toMatch(/\[\[ "\$e3" == "OK" \]\] \|\| die/)
    expect(script.match(/VERIFY_E3"/g)).toHaveLength(1)
  })
  it('staging:check and the migrate confirmation run it; nothing else does', () => {
    expect(staging).toContain('if [ "$MODE" = check ]; then DRY_RUN=1 VERIFY_0014A=1 bash scripts/staging/apply-migrations.sh; exit; fi')
    expect(staging).toContain('\n          DRY_RUN=1 EXPECT_NONE=1 STATUS=1 VERIFY_0014A=1 bash scripts/staging/apply-migrations.sh\n')
    expect(staging.match(/VERIFY_0014A=1/g)).toHaveLength(2)
  })
})

describe('R3: storage.objects policies that could reach the company buckets', () => {
  const read = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8')
  const mig = read('../supabase/migrations/0014a_permissions.sql')
  const verify = read('../supabase/inspect/verify_0014a.sql')
  const inspect = read('../supabase/inspect/inspect_storage_policies.sql')
  const script = read('../scripts/staging/apply-migrations.sh')
  const classifier = (src: string) => [...src.matchAll(/-- BEGIN storage\.objects policy classifier \(R3\)[\s\S]*?-- END storage\.objects policy classifier \(R3\)/g)]
    .map((m) => m[0].split('\n').map((l) => l.trim()).join('\n'))
  it('the same classifier is used by 0014a (guard, warning, final check), verify_0014a and the inspection', () => {
    const all = [...classifier(mig), ...classifier(verify), ...classifier(inspect)]
    expect(classifier(mig)).toHaveLength(3)
    expect(all).toHaveLength(5)
    expect(new Set(all).size).toBe(1)
  })
  it('0014a stops (exception) on blocked policies, before any change and again before commit', () => {
    const guards = mig.slice(0, mig.indexOf('-- ------------------------------------------- 1. catalog'))
    expect(guards).toMatch(/where c\.verdict like 'block:%';\n\s+if unknown is not null then\n\s+raise exception E'BA0014a: storage\.objects policies that could reach the company buckets were found; nothing was changed/)
    expect(mig.slice(mig.indexOf('6. verification before commit'))).toMatch(/where c\.verdict like 'block:%';\n\s+if bad is not null then raise exception/)
  })
  it('0014a never drops or alters a storage policy other than its own 5 ba_ policies', () => {
    const stmts = [...mig.matchAll(/\b(drop|alter) policy (?:if exists )?(\w+) on storage\.objects/gi)].map((m) => m[2])
    expect(stmts.length).toBeGreaterThan(0)
    for (const n of stmts) expect(n).toMatch(/^ba_company_(assets_(select|insert)|signatures_(select|insert|delete))$/)
  })
  it('the inspection is a single read-only SELECT', () => {
    const code = inspect.replace(/--.*$/gm, '').replace(/'(?:[^']|'')*'/g, "''")
    expect(code.trim()).toMatch(/^select\b[\s\S]*;$/i)
    expect(code.match(/;/g)).toHaveLength(1)
    expect(code).not.toMatch(/\b(insert|update|delete|merge|truncate|create|alter|drop|grant|revoke|comment|copy|vacuum|analyze|call|do|begin|commit|rollback|set|reset|lock|refresh|nextval|setval|pg_terminate_backend|pg_cancel_backend|lo_\w+|dblink\w*)\b/i)
  })
  it('staging:check lists the verdicts in a read-only transaction', () => {
    expect(script).toContain('STORAGE_POLICIES="$ROOT/supabase/inspect/inspect_storage_policies.sql"')
    expect(script).toMatch(/PGOPTIONS="-c default_transaction_read_only=on" psqlx -tA -F' \| ' \\\n\s+-c "begin transaction read only" \\\n\s+-c "select 'storage_policy: ' \|\| policyname[^\n]*"\$STORAGE_POLICIES"[^\n]*\\\n\s+-c "rollback"/)
  })
})

describe('read-only Production inspections (0007 preview, migration state, 0010 impact)', () => {
  const files = ['inspect_0007_preview.sql', 'inspect_migration_state.sql', 'inspect_migration_state_staging.sql', 'inspect_0010_impact.sql', 'inspect_storage_policies.sql']
  it('the Staging copy of the migration-state inspection is EXACTLY the Production file without its phase-3 blocks', () => {
    const prod = readFileSync(new URL('../supabase/inspect/inspect_migration_state.sql', import.meta.url), 'utf8')
    const stg = readFileSync(new URL('../supabase/inspect/inspect_migration_state_staging.sql', import.meta.url), 'utf8')
    const header = stg.slice(0, stg.indexOf('-- =====')); expect(header).toMatch(/^-- STAGING copy of inspect_migration_state\.sql/)
    // both carry the three detections that read correctly after 0046 / 0052
    for (const f of [prod, stg]) {
      expect(f).toContain("and policyname <> 'ba_mfa_required') as ba_table,")
      expect(f).toContain("case when k_assistant_finance or k_action_kinds_fk then 'applied' else 'not applied' end,")
      expect(f).toContain("or exists (select 1 from pg_constraint where conname = 'assistant_actions_kind_fkey'")
    }
    // the Production file only adds the phase-3 detections (0046 … 0053), between markers: exactly two blocks
    const blocks = /^ *-- \[phase 3 detections \(0046 … 0053\), Production only: begin\]\n[\s\S]*?^ *-- \[phase 3 detections: end\]\n/gm
    expect(prod.match(blocks)).toHaveLength(2)
    const expected = prod.replace(blocks, '')
    expect(stg.slice(header.length)).toBe(expected)
    // Production tooling keeps the Production file; only the Staging workflow uses the copy
    expect(readFileSync(new URL('../../.github/workflows/staging.yml', import.meta.url), 'utf8')).toContain('-f supabase/inspect/inspect_migration_state_staging.sql')
    for (const f of ['inspect.sh', 'migrate.sh', 'backup.sh', 'rehearse-local.sh', 'rehearse-phase1.sh', 'lib.sh'])
      expect(readFileSync(new URL(`../scripts/production/${f}`, import.meta.url), 'utf8'), f).not.toContain('inspect_migration_state_staging')
  })
  for (const f of files) {
    it(`${f} is a single read-only SELECT (no writes, DDL or transaction control)`, () => {
      const code = readFileSync(new URL(`../supabase/inspect/${f}`, import.meta.url), 'utf8')
        .replace(/--.*$/gm, '').replace(/'(?:[^']|'')*'/g, "''")
      expect(code.trim()).toMatch(/^(with|select)\b[\s\S]*;$/i)
      expect(code.match(/;/g)).toHaveLength(1)
      expect(code).not.toMatch(/\b(insert|update|delete|merge|truncate|create|alter|drop|grant|revoke|comment|copy|vacuum|analyze|call|do|begin|commit|rollback|set|reset|lock|refresh|nextval|setval|pg_terminate_backend|pg_cancel_backend|pg_sleep|lo_\w+|dblink\w*)\b/i)
    })
  }
  it('the 0007 preview uses 0007\'s own drop and guard conditions', () => {
    const mig = readFileSync(new URL('../supabase/migrations/0007_storage_company_assets.sql', import.meta.url), 'utf8')
    const prev = readFileSync(new URL('../supabase/inspect/inspect_0007_preview.sql', import.meta.url), 'utf8')
    expect(mig).toContain("ilike '%company-assets%'")
    expect(mig).toContain("not ilike '%bucket_id%'")
    expect(prev).toContain("not pol.is_ba and pol.cond ilike '%company-assets%' as dropped_by_0007")
    expect(prev).toContain("pol.is_ba or pol.cond ilike '%bucket_id%' as passes_0007_guard")
  })
  it('the impact query returns counts only (no names, emails or amounts)', () => {
    const imp = readFileSync(new URL('../supabase/inspect/inspect_0010_impact.sql', import.meta.url), 'utf8')
    const out = imp.slice(imp.lastIndexOf('\nselect\n'))
    expect(out).not.toMatch(/\b(name|email|total|amount|stripe_customer_id|stripe_subscription_id)\b(?!_)/)
  })
})

describe('demo company (staging:demo / staging:demo-remove)', () => {
  const yml = readFileSync(new URL('../../.github/workflows/staging-demo.yml', import.meta.url), 'utf8')
  const ok = {
    STAGING_PROJECT_REF: 'wbfpvxptoujgvflljasc', PINNED_STAGING_REF: 'wbfpvxptoujgvflljasc',
    PRODUCTION_PROJECT_REF: 'rugqcumiuqrjbfwpuslm', STAGING_SUPABASE_URL: 'https://wbfpvxptoujgvflljasc.supabase.co',
    STAGING_SUPABASE_SERVICE_ROLE_KEY: 'service_placeholder',
  }
  it('runs only for its two labels, from this repository, staging refs pinned, no Stripe', () => {
    expect(yml).toContain("github.event.label.name == 'staging:demo' || github.event.label.name == 'staging:demo-remove'")
    expect(yml).toContain('github.event.pull_request.head.repo.full_name == github.repository')
    expect(yml).toContain('PINNED_STAGING_REF: wbfpvxptoujgvflljasc')
    expect(yml).toContain('PINNED_PRODUCTION_REF: rugqcumiuqrjbfwpuslm')
    expect(yml).not.toMatch(/STRIPE|VERCEL|STAGING_DB_URL|apply-migrations/)
  })
  it('the script refuses anything but the pinned staging project', async () => {
    const { checkTarget, maskEmail } = await import('../scripts/staging/demo-company.mjs')
    expect(checkTarget(ok)).toBeNull()
    expect(checkTarget({ ...ok, STAGING_PROJECT_REF: 'otherref' })).toMatch(/pinned/)
    expect(checkTarget({ ...ok, STAGING_PROJECT_REF: 'rugqcumiuqrjbfwpuslm', PINNED_STAGING_REF: 'rugqcumiuqrjbfwpuslm' })).toMatch(/production/)
    expect(checkTarget({ ...ok, STAGING_SUPABASE_URL: 'https://rugqcumiuqrjbfwpuslm.supabase.co' })).toMatch(/not the staging project/)
    expect(checkTarget({ ...ok, STAGING_SUPABASE_SERVICE_ROLE_KEY: '' })).toMatch(/missing/)
    expect(maskEmail('jane.doe@gmail.com')).toBe('j***@g***.com')
  })
  it('only ever deletes the demo company by exact name AND demo owner', () => {
    const src = readFileSync(new URL('../scripts/staging/demo-company.mjs', import.meta.url), 'utf8')
    expect(src).toMatch(/\.eq\('name', DEMO_COMPANY_NAME\)\.eq\('created_by', owner\.id\)/)
    expect(src).toMatch(/\.delete\(\)\.eq\('id', id\)\.eq\('name', DEMO_COMPANY_NAME\)/)
    expect(src).not.toMatch(/console\.log\([^)]*(SERVICE_ROLE|password)/i)
  })
})

describe('real Preview screenshots (staging:test step 4)', () => {
  const yml = readFileSync(new URL('../../.github/workflows/staging-test.yml', import.meta.url), 'utf8')
  const src = readFileSync(new URL('../scripts/staging/screenshots.mjs', import.meta.url), 'utf8')
  it('runs inside staging:test with a pinned Playwright and uploads the captures', () => {
    expect(yml).toContain('npm install --no-save --no-audit --no-fund playwright@1.63.0')
    expect(yml).toContain('node scripts/staging/screenshots.mjs')
    expect(yml).toMatch(/uses: actions\/upload-artifact@v4[\s\S]*name: preview-screenshots/)
  })
  it('guards the staging target and always removes its temporary user', () => {
    expect(src).toMatch(/const problem = checkTarget\(env\)/)
    expect(src).toMatch(/finally \{[\s\S]*deleteUser\(userId\)/)
    expect(src).toMatch(/e3-shots-\$\{Date\.now\(\)\}@example\.test/)
    // Only the demo company (by exact name AND demo owner), only as admin.
    expect(src).toMatch(/\.eq\('name', DEMO_COMPANY_NAME\)\.eq\('created_by', owner\.id\)/)
    expect(src).toMatch(/role: 'admin'/)
    expect(src).not.toMatch(/console\.log\([^)]*password/)
  })
})

// ------------------------------------------------------------ verify-0036.sh (review points 1 and 2)
describe('verify-0036.sh: strict staging project and explicit fingerprint failures', () => {
  const lib = fileURLToPath(new URL('../scripts/staging/verify-lib.sh', import.meta.url))
  const script = fileURLToPath(new URL('../scripts/staging/verify-0036.sh', import.meta.url))
  const REF = 'stagingref01', PROD = 'prodref0001'
  const strict = (url: string, ref = REF, prod = PROD) =>
    spawnSync('bash', ['-c', 'source "$0"; strict_staging_url "$1" "$2" "$3"', lib, url, ref, prod], { encoding: 'utf8' })

  it('accepts only the user postgres.<staging ref> or the host db.<staging ref>.supabase.co (same as apply-migrations.sh)', () => {
    expect(strict(`postgresql://postgres.${REF}:x@aws-0-us-east-1.pooler.supabase.com:6543/postgres`).status).toBe(0)
    expect(strict(`postgresql://postgres.${REF}@aws-0-us-east-1.pooler.supabase.com:5432/postgres`).status).toBe(0)
    expect(strict(`postgresql://postgres:x@db.${REF}.supabase.co:5432/postgres`).status).toBe(0)
    // point 2: the ref anywhere in the text was enough before; not any more
    const lax = strict(`postgresql://postgres:x@aws-0-us-east-1.pooler.supabase.com:5432/postgres?application_name=${REF}`)
    expect(lax.status).toBe(1); expect(lax.stdout).toContain('user/host is not the staging project')
    expect(strict(`postgresql://postgres.${REF}2:x@aws-0.pooler.supabase.com/postgres`).status).toBe(1)   // another project whose ref starts the same
    expect(strict(`postgresql://someone:x@db.${REF}.example.com/postgres`).status).toBe(1)
  })

  it('refuses Production explicitly, and Production is required', () => {
    const prodUrl = strict(`postgresql://postgres.${PROD}:x@aws-0.pooler.supabase.com/postgres?x=${REF}`)
    expect(prodUrl.status).toBe(1); expect(prodUrl.stdout).toContain('points at the PRODUCTION project')
    const prodHost = strict(`postgresql://postgres.${REF}:x@db.${PROD}.supabase.co/postgres`)
    expect(prodHost.status).toBe(1); expect(prodHost.stdout).toContain('PRODUCTION')
    const same = strict(`postgresql://postgres.${REF}:x@aws-0.pooler.supabase.com/postgres`, REF, REF)
    expect(same.status).toBe(1); expect(same.stdout).toContain('equals PRODUCTION_PROJECT_REF')
    const missing = strict(`postgresql://postgres.${REF}:x@aws-0.pooler.supabase.com/postgres`, REF, '')
    expect(missing.status).toBe(1); expect(missing.stdout).toContain('PRODUCTION_PROJECT_REF is required')
    expect(strict(`postgresql://postgres.${REF}:x@aws-0.pooler.supabase.com/postgres`, 'BAD REF').status).toBe(1)
    expect(strict('', REF).status).toBe(1)
  })

  // A stub psql on PATH (no database): counts and suites answer normally; the catalog
  // fingerprint answers per STUB_FP: ok | fail (psql error) | empty | fail_after (ok, then error).
  const stubDir = (() => {
    const d = mkdtempSync(join(tmpdir(), 'verify0036-'))
    writeFileSync(join(d, 'psql'), [
      '#!/usr/bin/env bash',
      'args="$*"',
      'if [[ "$args" == *catalog_fingerprint.sql* ]]; then',
      '  n=$(cat "$STUB_STATE" 2>/dev/null || echo 0); echo $((n+1)) > "$STUB_STATE"',
      '  case "$STUB_FP" in',
      '    fail) echo "ERROR: permission denied for schema pg_catalog" >&2; exit 2;;',
      '    empty) exit 0;;',
      '    fail_after) if [[ $n -ge 1 ]]; then echo "ERROR: connection lost" >&2; exit 2; fi; echo "fp-row";;',
      '    *) echo "fp-row";;',
      '  esac; exit 0',
      'fi',
      'if [[ "$args" == *" -c "* ]]; then echo "1,2,3,4,5,6,7,8,9,10,11,12"; exit 0; fi',
      'cat >/dev/null; echo "PASS: stub"; echo "ALL WORKFORCE ACCESS TESTS PASSED"; echo "ALL WORKFORCE HR TESTS PASSED"',
    ].join('\n'), { mode: 0o755 })
    return d
  })()
  const OK_URL = `postgresql://postgres.${REF}:x@aws-0-us-east-1.pooler.supabase.com:6543/postgres`
  const run = (file: string, fp: string, url = OK_URL, prod = PROD) => {
    const state = join(stubDir, `n-${Math.random().toString(36).slice(2)}`)
    return spawnSync('bash', [file], { encoding: 'utf8', env: { NODE_ENV: 'test', PATH: `${stubDir}:${process.env.PATH}`, STUB_FP: fp, STUB_STATE: state,
      STAGING_DB_URL: url, EXPECT_STAGING_REF: REF, PRODUCTION_PROJECT_REF: prod } })
  }
  // the version before the fix (commit b89f8d1), to reproduce the two defects; skipped if the history is not available
  const old = (() => {
    const r = spawnSync('git', ['show', 'b89f8d1:businessai-fase1/scripts/staging/verify-0036.sh'], { encoding: 'utf8', cwd: fileURLToPath(new URL('..', import.meta.url)) })
    if (r.status !== 0) return null
    const f = join(stubDir, 'verify-0036.old.sh'); writeFileSync(f, r.stdout); return f
  })()

  it('reproduces point 1 on the old version: a failing or empty fingerprint compared as «identical»', () => {
    if (!old) return
    for (const fp of ['fail', 'empty']) {
      const r = run(old, fp)
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('PASS: catalog identical before/after the tests')
    }
  })
  it('reproduces point 2 on the old version: a URL with the ref only in the query string was accepted', () => {
    if (!old) return
    expect(run(old, 'ok', `postgresql://postgres:x@aws-0.pooler.supabase.com:5432/postgres?application_name=${REF}`).status).toBe(0)
  })

  it('point 1 fixed: a psql error or an empty fingerprint fails explicitly, before running anything', () => {
    for (const fp of ['fail', 'empty']) {
      const r = run(script, fp)
      expect(r.status).toBe(1)
      expect(r.stdout).toContain('ERROR: cannot read the catalog fingerprint before the tests; nothing was run')
      expect(r.stderr).toMatch(fp === 'fail' ? /catalog fingerprint failed \(psql exit 2\)/ : /catalog fingerprint is empty/)
      expect(r.stdout).not.toContain('catalog identical')
      expect(r.stdout).not.toContain('on staging (rolled back)')
    }
  })
  it('point 1 fixed: a fingerprint that fails AFTER the suites is a failure, never «identical»', () => {
    const r = run(script, 'fail_after')
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('FAIL: cannot read the catalog fingerprint after the tests')
    expect(r.stdout).not.toContain('catalog identical')
    expect(r.stdout).toContain('0036 is NOT rolled back automatically')
  })
  it('point 2 fixed: the script refuses a lax URL, a Production URL and a missing Production ref before connecting', () => {
    for (const [url, prod, msg] of [
      [`postgresql://postgres:x@aws-0.pooler.supabase.com:5432/postgres?application_name=${REF}`, PROD, 'user/host is not the staging project'],
      [`postgresql://postgres.${PROD}:x@aws-0.pooler.supabase.com/postgres?x=${REF}`, PROD, 'PRODUCTION'],
      [OK_URL, '', 'PRODUCTION_PROJECT_REF is required'],
    ]) {
      const r = run(script, 'ok', url, prod)
      expect(r.status).toBe(1); expect(r.stdout).toContain(msg)
      expect(r.stdout).not.toContain('before: rows')     // no query was made
    }
  })
  it('all good: identical counts and fingerprint pass', () => {
    const r = run(script, 'ok')
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('PASS: catalog identical before/after the tests')
    expect(r.stdout).toContain('PASS: no row added, changed or removed (counts identical)')
  })
  it('documents that a failure stops the run but does not roll the migration back', () => {
    const src = readFileSync(script, 'utf8')
    expect(src).toContain('A failure stops the run (the job fails) but does NOT roll')
    expect(src).toContain('Never delete or alter existing data to make these checks pass.')
    expect(src).toContain('source "$here/verify-lib.sh"')
  })
})

describe('staging-backup.yml: read-only, pinned, encrypted-only artifact', () => {
  const yml = readFileSync(new URL('../../.github/workflows/staging-backup.yml', import.meta.url), 'utf8')
  const sh = readFileSync(new URL('../scripts/staging/backup.sh', import.meta.url), 'utf8')
  const ifExpr = /\n    if: >-\n((?:      .+\n)+)/.exec(yml)![1].replace(/\s+/g, ' ').trim()
  type Ev = { label: string; sender?: string; head?: string; state?: string; repo?: string }
  /** Evaluates the job condition for a `labeled` event (GitHub expression → JS, literal values only). */
  const starts = ({ label, sender = 'ortiiz0037-lab', head = 'ortiiz0037-lab/-businessai', state = 'open', repo = 'ortiiz0037-lab/-businessai' }: Ev) => {
    const js = ifExpr
      .replace(/github\.event\.label\.name/g, JSON.stringify(label))
      .replace(/github\.event\.sender\.login/g, JSON.stringify(sender))
      .replace(/github\.triggering_actor/g, JSON.stringify('ortiiz0037-lab'))
      .replace(/github\.repository_owner/g, JSON.stringify('ortiiz0037-lab'))
      .replace(/github\.event\.pull_request\.head\.repo\.full_name/g, JSON.stringify(head))
      .replace(/github\.event\.pull_request\.state/g, JSON.stringify(state))
      .replace(/github\.repository/g, JSON.stringify(repo))
    expect(js, 'only literals and operators left').not.toMatch(/github\.|secrets\.|vars\.|inputs\./)
    return new Function(`return (${js.replace(/'/g, '"')})`)() as boolean
  }
  const guard = yml.slice(yml.indexOf('- name: "Guard: exact label'), yml.indexOf('- uses: actions/checkout@v4'))
  /** Runs the first guard step exactly as written in the workflow, with a fake GITHUB_ENV. */
  const runGuard = (env: Record<string, string>) => {
    const script = /run: \|\n((?:          .*\n)+)/.exec(guard)![1].replace(/^ {10}/gm, '')
    const dir = mkdtempSync(join(tmpdir(), 'bk-guard-'))
    const ghEnv = join(dir, 'env'); writeFileSync(ghEnv, '')
    const r = spawnSync('bash', ['-e', '-c', script], {
      encoding: 'utf8',
      env: { NODE_ENV: 'test', PATH: process.env.PATH!, GITHUB_ENV: ghEnv, OWNER: 'ortiiz0037-lab', SENDER: 'ortiiz0037-lab',
        HEAD_REPO: 'ortiiz0037-lab/-businessai', REPO: 'ortiiz0037-lab/-businessai', PR_STATE: 'open', ...env },
    })
    const result = { status: r.status, out: r.stdout + r.stderr, ghEnv: readFileSync(ghEnv, 'utf8') }
    rmSync(dir, { recursive: true, force: true })
    return result
  }

  it('starts only from a labeled pull request, never from a push, schedule or manual run', () => {
    expect(yml).toMatch(/\non:\n  pull_request:\n    types: \[labeled\]\n\n/)
    expect(yml).not.toMatch(/^\s+push:|workflow_dispatch|schedule:|pull_request_target|paths:/m)
    expect(yml).toContain("github.repository == 'ortiiz0037-lab/-businessai'")
  })
  it('the job runs only for the exact labels staging:backup-44 … 52, from the owner, on an open same-repo PR', () => {
    for (let n = 44; n <= 52; n++) expect(starts({ label: `staging:backup-${n}` }), `staging:backup-${n}`).toBe(true)
    for (const label of ['staging:backup-43', 'staging:backup-53', 'staging:backup-4', 'staging:backup-044', 'staging:backup',
      'staging:backup-44 ', 'Staging:backup-44', 'staging:backup-44x', 'staging:check', 'staging:run', 'staging:migrate-0053',
      'production:backup-proof', 'staging:auth-templates-plan'])
      expect(starts({ label }), JSON.stringify(label)).toBe(false)
    expect(starts({ label: 'staging:backup-44', sender: 'someone-else' }), 'not the owner').toBe(false)
    expect(starts({ label: 'staging:backup-44', sender: 'claude[bot]' }), 'a bot').toBe(false)
    expect(starts({ label: 'staging:backup-44', head: 'attacker/-businessai' }), 'fork').toBe(false)
    expect(starts({ label: 'staging:backup-44', state: 'closed' }), 'closed PR').toBe(false)
    expect(starts({ label: 'staging:backup-44', repo: 'someone/fork' }), 'other repository').toBe(false)
  })
  it('the first step re-checks label, owner, repository and state from the event, and sets EXPECT_APPLIED from the label', () => {
    expect(guard).toContain('LABEL: ${{ github.event.label.name }}')
    expect(guard).toContain('working-directory: .')
    expect(guard, 'event values only through env, never interpolated into the script').not.toMatch(/run: \|[\s\S]*\$\{\{/)
    const ok = runGuard({ LABEL: 'staging:backup-44' })
    expect(ok.status).toBe(0)
    expect(ok.ghEnv).toBe('EXPECT_APPLIED=44\n')
    expect(runGuard({ LABEL: 'staging:backup-52' }).ghEnv).toBe('EXPECT_APPLIED=52\n')
    const refused: Record<string, string>[] = [{ LABEL: 'staging:backup-53' }, { LABEL: 'staging:backup-44; touch /tmp/x' }, { LABEL: 'staging:backup-44\nstaging:backup-45' },
      { LABEL: 'staging:backup-44', SENDER: 'someone-else' }, { LABEL: 'staging:backup-44', HEAD_REPO: 'attacker/-businessai' },
      { LABEL: 'staging:backup-44', PR_STATE: 'closed' }]
    for (const env of refused) {
      const r = runGuard(env)
      expect(r.status, JSON.stringify(env)).not.toBe(0)
      expect(r.ghEnv, JSON.stringify(env)).toBe('')
    }
  })
  it('backup.sh refuses to run without EXPECT_APPLIED (no silent default), and the workflow never reads the request file', () => {
    expect(sh).toContain('[[ "${EXPECT_APPLIED:-}" =~ ^[0-9]+$ ]] || { echo "ERROR: EXPECT_APPLIED (number of recorded migrations expected) is required"; exit 1; }')
    expect(sh).not.toMatch(/EXPECT_APPLIED:-34|EXPECT_APPLIED=\$\{EXPECT_APPLIED:-/)
    expect(yml).not.toContain('backup-request.txt\n')
    expect(yml).not.toMatch(/tail -n 1 scripts\/staging\/backup-request\.txt/)
    expect(yml).toContain('[[ "${EXPECT_APPLIED:-}" =~ ^(4[4-9]|5[0-2])$ ]] || { echo "ERROR: EXPECT_APPLIED not set by the label guard"; exit 1; }')
  })
  it('touches nothing but the staging database, read-only, with the pinned refs', () => {
    expect(yml).toContain('PINNED_STAGING_REF: wbfpvxptoujgvflljasc')
    expect(yml).toContain('PINNED_PRODUCTION_REF: rugqcumiuqrjbfwpuslm')
    expect(yml).not.toMatch(/STRIPE|VERCEL|SERVICE_ROLE|apply-migrations/)
    expect(yml.match(/secrets\.\w+/g)!.every((s) => ['secrets.STAGING_DB_URL', 'secrets.STAGING_BACKUP_PASSPHRASE'].includes(s))).toBe(true)
    expect(guard, 'the label guard sees no secret').not.toMatch(/secrets\./)
    expect(sh).toContain('strict_staging_url "${STAGING_DB_URL:-}" "${EXPECT_STAGING_REF:-}" "${PRODUCTION_PROJECT_REF:-}" || exit 1')
    expect(sh).toContain("PGOPTIONS='-c default_transaction_read_only=on' PGCONNECT_TIMEOUT=15 \"$PG_BIN/pg_dump\"")
    expect(sh).toContain("ro() { PGOPTIONS='-c default_transaction_read_only=on'")
    expect(sh).toContain('ERROR: this database looks like PRODUCTION. Nothing was dumped.')
    expect(sh).not.toMatch(/echo[^\n]*\$STAGING_DB_URL/)
  })
  it('keeps only encrypted files plus their checksums, and only when the key exists', () => {
    const upload = yml.slice(yml.indexOf('uses: actions/upload-artifact'), yml.indexOf('- name: Not retained'))
    expect(yml).toMatch(/Keep the ENCRYPTED dump and details \(only when the key exists\)\n\s+if: env\.HAS_PASSPHRASE == 'true'/)
    expect(upload).toContain('*.dump.enc')
    expect(upload).toContain('details.tar.enc')
    expect(upload).toContain('checksums.txt')
    expect(upload).toContain('if-no-files-found: error')
    expect(upload).toContain('retention-days: 30')
    expect(upload).not.toMatch(/manifest\.txt|counts-live\.tsv|counts-restored|\*\.dump\n|\.dump$|toc\.txt|restore\.err|details\.tar\n/m)
    expect(sh).toContain('rm -f "$dump" "$details" "$OUT_DIR/manifest.txt" "$OUT_DIR/counts-live.tsv"')
    expect(sh).toContain('ok "$plain" 0 "no plaintext file left next to the encrypted ones"')
    expect(yml).toMatch(/Remove the plaintext working files\n\s+if: always\(\)/)
  })
  it('the public log never prints row counts, user or company numbers, or restore error texts', () => {
    expect(sh).not.toMatch(/users \(auth\.users\)|companies: |rows: \$/)
    expect(sh).not.toMatch(/grep 'ERROR' "\$OUT_DIR\/restore\.err" \| sed/)
    expect(sh).not.toMatch(/diff "\$OUT_DIR\/counts-live\.tsv" "\$OUT_DIR\/counts-restored\.tsv" \| head/)
    // every echo that mentions counts-live prints no number taken from it
    for (const line of sh.split('\n').filter((l) => /echo/.test(l) && /counts-live/.test(l)))
      expect(line).not.toMatch(/awk -F'\\t' '\{s\+=/)
  })
})

describe('label workflows: a skipped job never cancels the run that has work', () => {
  it('the staging concurrency group is on the job, never on the workflow', () => {
    for (const f of ['staging.yml', 'staging-test.yml', 'staging-demo.yml', 'staging-backup.yml', 'staging-rollback.yml', 'staging-auth-email.yml', 'staging-domain-check.yml', 'staging-app-url.yml', 'staging-auth-templates.yml', 'staging-auth-smtp.yml']) {
      const yml = readFileSync(new URL(`../../.github/workflows/${f}`, import.meta.url), 'utf8')
      expect(yml, f).not.toMatch(/^concurrency:/m)
      expect(yml, f).toMatch(/\njobs:\n  [a-z]+:\n    concurrency: staging\n/)
    }
  })
})

describe('staging Auth email: no email in staging:test, two real emails only with staging:auth-email', () => {
  const test = readFileSync(new URL('../../.github/workflows/staging-test.yml', import.meta.url), 'utf8')
  const inbox = readFileSync(new URL('../../.github/workflows/staging-auth-email.yml', import.meta.url), 'utf8')
  const src = readFileSync(new URL('../scripts/staging/e2e-auth-email.mjs', import.meta.url), 'utf8')
  it('staging:test runs the links mode (sends nothing)', () => {
    expect(test).toContain('node scripts/staging/e2e-auth-email.mjs --mode=links')
    expect(test).not.toContain('--mode=inbox')
  })
  it('the real-mailbox run has its own exact label, the staging guard, the secret mailbox and no writers', () => {
    expect(inbox).toMatch(/\(github\.event\.label\.name == 'staging:auth-email' \|\| github\.event\.label\.name == 'staging:auth-email-recovery'\) &&/)
    expect(inbox).toContain("EMAIL_MODE: ${{ github.event.label.name == 'staging:auth-email-recovery' && 'recovery' || 'inbox' }}")
    expect(inbox).toMatch(/github\.event\.pull_request\.head\.repo\.full_name == github\.repository/)
    expect(inbox).not.toMatch(/workflow_dispatch|push:/)
    expect(inbox).toContain('[ "$STAGING_PROJECT_REF" = "$PINNED_STAGING_REF" ]')
    expect(inbox).toContain('STAGING_AUTH_TEST_EMAIL: ${{ secrets.STAGING_AUTH_TEST_EMAIL }}')
    expect(inbox).toContain('node scripts/staging/e2e-auth-email.mjs --mode=$EMAIL_MODE')
    for (const writer of ['stripe', 'vercel-env', 'preview-supabase', 'apply-migrations', 'VERCEL_TOKEN', 'STAGING_DB_URL', 'STRIPE']) expect(inbox, writer).not.toContain(writer)
  })
  it('the script never uses a placeholder domain, refuses to send within the hour, and never prints the mailbox', () => {
    expect(src).not.toMatch(/@example\.(com|test)/)
    expect(src).toContain('no Auth email sent in the last 60 minutes')
    expect(src).toContain("if (!redirectsOk || recent.length || blocked) { info('STOPPED before sending any email'); return false }")
    // every mode that sends email checks the preconditions first; recovery mode sends only the recovery email
    expect(src).toMatch(/async function inboxMode\(browser\) \{\n  if \(!\(await preconditions\(\)\)\) return/)
    expect(src).toMatch(/async function recoveryMode\(browser\) \{\n  if \(!\(await preconditions\(\)\)\) return/)
    expect(src.slice(src.indexOf('async function recoveryMode'))).not.toContain('signupStep')
    // no interpolation of the address or a password in any printed line (literal words like "email" are fine)
    expect(src).not.toMatch(/(console\.log|info|check)\([^\n]*\$\{(email|probe|mailbox\.[a-z]+|password|newPassword)\}/)
    expect(src).toContain('mailer_autoconfirm === false')
  })
})

/** GitHub `if:` of a workflow's job (folded `>-` block), evaluated for one event with literal values only. */
type GhEvent = { name?: string; label?: string; sender?: string; triggering?: string; head?: string; state?: string; repo?: string }
const jobIf = (yml: string) => /\n    if: >-\n((?:      .+\n)+)/.exec(yml)![1].replace(/\s+/g, ' ').trim()
const evalJobIf = (expr: string, { name = 'pull_request', label = '', sender = 'ortiiz0037-lab', triggering = 'ortiiz0037-lab', head = 'ortiiz0037-lab/-businessai', state = 'open', repo = 'ortiiz0037-lab/-businessai' }: GhEvent) => {
  const js = expr
    .replace(/github\.event_name/g, JSON.stringify(name))
    .replace(/github\.triggering_actor/g, JSON.stringify(triggering))
    .replace(/github\.event\.label\.name/g, JSON.stringify(label))
    .replace(/github\.event\.sender\.login/g, JSON.stringify(sender))
    .replace(/github\.repository_owner/g, JSON.stringify('ortiiz0037-lab'))
    .replace(/github\.event\.pull_request\.head\.repo\.full_name/g, JSON.stringify(head))
    .replace(/github\.event\.pull_request\.state/g, JSON.stringify(state))
    .replace(/github\.repository/g, JSON.stringify(repo))
  expect(js, 'only literals and operators left').not.toMatch(/github\.|secrets\.|vars\.|inputs\./)
  return new Function(`return (${js.replace(/'/g, '"')})`)() as boolean
}
/** Runs one `run: |` step of a workflow exactly as written (bash -e), with a fake GITHUB_ENV. */
const runStep = (step: string, env: Record<string, string>, cwd?: string) => {
  const script = /run: \|\n((?:          .*\n)+)/.exec(step)![1].replace(/^ {10}/gm, '')
  const dir = mkdtempSync(join(tmpdir(), 'wf-step-'))
  const ghEnv = join(dir, 'env'); writeFileSync(ghEnv, '')
  const r = spawnSync('bash', ['-e', '-c', script], { encoding: 'utf8', cwd, env: { NODE_ENV: 'test', PATH: process.env.PATH!, GITHUB_ENV: ghEnv, ...env } })
  const result = { status: r.status, out: r.stdout + r.stderr, ghEnv: readFileSync(ghEnv, 'utf8') }
  rmSync(dir, { recursive: true, force: true })
  return result
}
const stepOf = (yml: string, name: string) => {
  const from = yml.indexOf(`- name: ${name}`)
  expect(from, name).toBeGreaterThan(0)
  const next = yml.indexOf('\n      - ', from + 1)
  return yml.slice(from, next < 0 ? undefined : next)
}
/** Digits next to a business table name, or a "rows" line: a public log must never carry them. */
const BUSINESS_NUMBER = /(companies|memberships|clients|documents|payments)[^a-z\n]*[0-9]|^rows/m

describe('staging.yml: only the repository owner starts it (label or manual run)', () => {
  const yml = readFileSync(new URL('../../.github/workflows/staging.yml', import.meta.url), 'utf8')
  const expr = jobIf(yml)
  it('the job condition requires the owner as sender for every label, including staging:migrate-0053', () => {
    expect(expr.startsWith('github.triggering_actor == github.repository_owner && github.event.sender.login == github.repository_owner && (')).toBe(true)
    expect(evalJobIf(expr, { label: 'staging:migrate-0053', triggering: 'someone-else' }), 're-run by a collaborator').toBe(false)
    for (const label of ['staging:migrate-0053', 'staging:migrate-0046', 'staging:migrate-0054', 'staging:check', 'staging:run', 'staging:migrate'])
      expect(evalJobIf(expr, { label }), label).toBe(true)
    for (const sender of ['someone-else', 'claude[bot]', 'github-actions[bot]', 'dependabot[bot]', 'ortiiz0037-lab2', 'Ortiiz0037-lab ', ''])
      expect(evalJobIf(expr, { label: 'staging:migrate-0053', sender }), JSON.stringify(sender)).toBe(false)
    expect(evalJobIf(expr, { label: 'staging:migrate-0053', head: 'attacker/-businessai' }), 'fork').toBe(false)
    expect(evalJobIf(expr, { label: 'staging:migrate-0055' }), 'unknown label').toBe(false)
    expect(evalJobIf(expr, { label: 'staging:test' }), 'staging:test').toBe(false)
  })
  it('a manual run (workflow_dispatch) also starts only for the owner', () => {
    expect(evalJobIf(expr, { name: 'workflow_dispatch' })).toBe(true)
    expect(evalJobIf(expr, { name: 'workflow_dispatch', sender: 'someone-else' })).toBe(false)
  })
  it('the first step checks the owner again from the event (values only through env)', () => {
    const steps = yml.slice(yml.indexOf('\n    steps:\n'))
    expect(steps.indexOf('- name: "Guard: only the repository owner starts or re-runs this workflow"')).toBeLessThan(steps.indexOf('- uses: actions/checkout@v4'))
    const guard = stepOf(yml, '"Guard: only the repository owner starts or re-runs this workflow"')
    expect(guard).toContain('SENDER: ${{ github.event.sender.login }}')
    expect(guard, 'no expression inside the script').not.toMatch(/run: \|[\s\S]*\$\{\{/)
    expect(runStep(guard, { EVENT: 'pull_request', SENDER: 'ortiiz0037-lab', TRIGGERING: 'ortiiz0037-lab', OWNER: 'ortiiz0037-lab' }).status).toBe(0)
    for (const SENDER of ['someone-else', '', 'ortiiz0037-lab ']) {
      const r = runStep(guard, { EVENT: 'pull_request', SENDER, TRIGGERING: 'ortiiz0037-lab', OWNER: 'ortiiz0037-lab' })
      expect(r.status, JSON.stringify(SENDER)).not.toBe(0)
      expect(r.out).toContain('only the repository owner')
    }
  })
})

describe('migration logs: no number of companies, clients, documents or payments (public repository)', () => {
  const yml = readFileSync(new URL('../../.github/workflows/staging.yml', import.meta.url), 'utf8')
  const step = readFileSync(new URL('../scripts/staging/verify-step.sh', import.meta.url), 'utf8')
  const v36 = readFileSync(new URL('../scripts/staging/verify-0036.sh', import.meta.url), 'utf8')
  const lib = fileURLToPath(new URL('../scripts/staging/verify-lib.sh', import.meta.url))
  /** compare_business_counts with a fake read-only ro() returning NOW (tab-separated table / count lines). */
  const compare = (before: string | null, now: string, readFails = false) => {
    const dir = mkdtempSync(join(tmpdir(), 'counts-'))
    const file = join(dir, 'before')
    if (before !== null) writeFileSync(file, before)
    const r = spawnSync('bash', ['-c', `source "$LIB"; ro() { ${readFails ? 'return 1' : 'printf "%s\\n" "$NOW"'}; }; compare_business_counts "$FILE"`],
      { encoding: 'utf8', env: { NODE_ENV: 'test', PATH: process.env.PATH!, LIB: lib, NOW: now, FILE: file } })
    rmSync(dir, { recursive: true, force: true })
    return { status: r.status, out: r.stdout + r.stderr }
  }
  const counts = (c: number) => ['companies', 'memberships', 'clients', 'documents', 'payments'].map((t, i) => `${t}\t${c + i * 7}`).join('\n')
  it('verify-step.sh and verify-0036.sh print no business count', () => {
    expect(step).not.toMatch(/echo "rows/)
    expect(step).not.toMatch(/echo[^\n]*count\(\*\) from public\.(companies|clients|documents|payments|memberships)/)
    expect(v36).not.toMatch(/echo "(before|after):[^"]*\$(before|after)_counts/)
    expect(v36).not.toMatch(/echo[^\n]*\$(before|after)_counts/)
    expect(step).toContain('compare_business_counts "$COUNTS_BEFORE_FILE" || fail=1')
  })
  it('compare_business_counts: PASS when equal, FAIL naming only the tables when not, never a number', () => {
    const same = compare(counts(1234), counts(1234))
    expect(same.status).toBe(0)
    expect(same.out).toMatch(/^PASS: business row counts unchanged/)
    const changed = compare(counts(1234), counts(1234).replace('clients\t1248', 'clients\t1249'))
    expect(changed.status).toBe(1)
    expect(changed.out.trim()).toBe('FAIL: business row counts changed or incomplete for: clients')
    const missingTable = compare(counts(5).split('\n').slice(0, 4).join('\n'), counts(5).split('\n').slice(0, 4).join('\n'))
    expect(missingTable.status, 'a snapshot without every table never passes').toBe(1)
    expect(compare(null, counts(5)).out).toMatch(/^FAIL: business row counts: no snapshot/)
    expect(compare('', counts(5)).status).toBe(1)
    expect(compare(counts(5), '', true).out).toMatch(/^FAIL: business row counts: cannot read them/)
    for (const r of [same, changed, compare(null, counts(5)), compare(counts(5), counts(6))]) {
      expect(r.out).not.toMatch(/[0-9]/)
      expect(r.out).not.toMatch(BUSINESS_NUMBER)
    }
  })
  it('the workflow keeps a snapshot before the apply (runner temp, never printed or uploaded) and verify-step compares it', () => {
    expect(yml).toContain('umask 077; business_counts > "$RUNNER_TEMP/ba-counts-before" ) && [ -s "$RUNNER_TEMP/ba-counts-before" ]')
    expect(yml).toContain('strict_staging_url "$STAGING_DB_URL" "$PINNED_STAGING_REF" "$PINNED_PRODUCTION_REF" >/dev/null || exit 1')
    expect(yml).toContain('COUNTS_BEFORE_FILE="$RUNNER_TEMP/ba-counts-before"')
    expect(yml).not.toMatch(/cat "\$RUNNER_TEMP\/ba-counts-before"|ba-counts-before[^\n]*upload|path:[^\n]*ba-counts/)
    const apply = yml.indexOf('echo "== Apply"'), snap = yml.indexOf('business_counts > "$RUNNER_TEMP/ba-counts-before"')
    expect(snap).toBeGreaterThan(0)
    expect(snap, 'snapshot before the apply').toBeLessThan(apply)
  })
})

describe('staging-rollback.yml + rollback-migration.sh: owner-only, one Staging-only migration, record restored', () => {
  const yml = readFileSync(new URL('../../.github/workflows/staging-rollback.yml', import.meta.url), 'utf8')
  const sh = readFileSync(new URL('../scripts/staging/rollback-migration.sh', import.meta.url), 'utf8')
  const script = fileURLToPath(new URL('../scripts/staging/rollback-migration.sh', import.meta.url))
  const app = fileURLToPath(new URL('..', import.meta.url))
  const expr = jobIf(yml)
  const nums = ['0046', '0047', '0048', '0049', '0050', '0051', '0052', '0053', '0054']
  const rb = (target: string, env: Record<string, string> = {}) => {
    const r = spawnSync('bash', [script, target], { encoding: 'utf8', env: { NODE_ENV: 'test', PATH: process.env.PATH!, ...env } })
    return { status: r.status, out: r.stdout + r.stderr }
  }
  const PIN = { STAGING_PROJECT_REF: 'wbfpvxptoujgvflljasc', EXPECT_STAGING_REF: 'wbfpvxptoujgvflljasc', PRODUCTION_PROJECT_REF: 'rugqcumiuqrjbfwpuslm' }

  it('starts only from a labeled pull request; never a push, schedule or manual run', () => {
    expect(yml).toMatch(/\non:\n  pull_request:\n    types: \[labeled\]\n\n/)
    expect(yml).not.toMatch(/^\s+push:|workflow_dispatch|schedule:|pull_request_target|paths:/m)
    expect(yml).toMatch(/\npermissions:\n  contents: read\n/)
  })
  it('the job runs only for the exact labels, from the owner, on an open same-repository pull request', () => {
    for (const n of nums) {
      expect(evalJobIf(expr, { label: `staging:rollback-${n}` }), n).toBe(true)
      expect(evalJobIf(expr, { label: `staging:rollback-check-${n}` }), `check ${n}`).toBe(true)
    }
    for (const label of ['staging:rollback-0045', 'staging:rollback-0055', 'staging:rollback-53', 'staging:rollback', 'staging:rollback-0053 ',
      'Staging:rollback-0053', 'staging:rollback-check', 'staging:migrate-0053', 'staging:check', 'staging:backup-45'])
      expect(evalJobIf(expr, { label }), JSON.stringify(label)).toBe(false)
    for (const sender of ['someone-else', 'claude[bot]', ''])
      expect(evalJobIf(expr, { label: 'staging:rollback-0053', sender }), JSON.stringify(sender)).toBe(false)
    expect(evalJobIf(expr, { label: 'staging:rollback-0053', head: 'attacker/-businessai' }), 'fork').toBe(false)
    expect(evalJobIf(expr, { label: 'staging:rollback-0053', state: 'closed' }), 'closed').toBe(false)
    expect(evalJobIf(expr, { label: 'staging:rollback-0053', repo: 'someone/fork' }), 'other repository').toBe(false)
  })
  it('the first step re-checks label, owner, repository and state; sets the mode and number from the label only', () => {
    const guard = stepOf(yml, '"Guard: exact label, owner only, same-repository open pull request"')
    expect(guard).toContain('working-directory: .')
    expect(guard, 'no expression inside the script').not.toMatch(/run: \|[\s\S]*\$\{\{/)
    const base = { OWNER: 'ortiiz0037-lab', SENDER: 'ortiiz0037-lab', HEAD_REPO: 'ortiiz0037-lab/-businessai', REPO: 'ortiiz0037-lab/-businessai', PR_STATE: 'open' }
    expect(runStep(guard, { ...base, LABEL: 'staging:rollback-0053' }).ghEnv).toBe('ROLLBACK_MODE=apply\nROLLBACK_NUM=0053\n')
    expect(runStep(guard, { ...base, LABEL: 'staging:rollback-check-0054' }).ghEnv).toBe('ROLLBACK_MODE=check\nROLLBACK_NUM=0054\n')
    for (const env of [{ LABEL: 'staging:rollback-0045' }, { LABEL: 'staging:rollback-0053; touch /tmp/x' }, { LABEL: 'staging:rollback-0053\nstaging:rollback-0054' },
      { LABEL: 'staging:rollback-0053', SENDER: 'someone-else' }, { LABEL: 'staging:rollback-0053', HEAD_REPO: 'attacker/-businessai' },
      { LABEL: 'staging:rollback-0053', PR_STATE: 'closed' }]) {
      const r = runStep(guard, { ...base, ...env })
      expect(r.status, JSON.stringify(env)).not.toBe(0)
      expect(r.ghEnv, JSON.stringify(env)).toBe('')
    }
  })
  it('the second step pins the projects and resolves the number to exactly one Staging-only migration', () => {
    const pin = stepOf(yml, '"Guard: pinned staging project, never production; target is a Staging-only migration"')
    const env = { ...PIN, PINNED_STAGING_REF: 'wbfpvxptoujgvflljasc', PINNED_PRODUCTION_REF: 'rugqcumiuqrjbfwpuslm', STAGING_DB_URL: 'placeholder' }
    expect(runStep(pin, { ...env, ROLLBACK_NUM: '0053' }, app).ghEnv).toBe('ROLLBACK_TARGET=0053_definer_helper_scope\n')
    expect(runStep(pin, { ...env, ROLLBACK_NUM: '0054' }, app).ghEnv).toBe('ROLLBACK_TARGET=0054_ai_spend_guard\n')
    expect(runStep(pin, { ...env, ROLLBACK_NUM: '0045' }, app).status, '0045 is not Staging-only').not.toBe(0)
    expect(runStep(pin, { ...env, ROLLBACK_NUM: '0053', STAGING_PROJECT_REF: 'otherref' }, app).status).not.toBe(0)
    expect(runStep(pin, { ...env, ROLLBACK_NUM: '0053', PRODUCTION_PROJECT_REF: 'otherref' }, app).status).not.toBe(0)
    expect(runStep(pin, { ...env, ROLLBACK_NUM: '0053', STAGING_DB_URL: '' }, app).status).not.toBe(0)
  })
  it('the plan always runs read-only first; only the apply label writes, with the target confirmed; only STAGING_DB_URL', () => {
    expect(yml).toContain('PRODUCTION_PROJECT_REF="$PINNED_PRODUCTION_REF" DRY_RUN=1 \\\n            bash scripts/staging/rollback-migration.sh "$ROLLBACK_TARGET"')
    const apply = stepOf(yml, '"Rollback (one transaction) + read-only checks"')
    expect(apply).toContain("if: env.ROLLBACK_MODE == 'apply'")
    expect(apply).toContain('CONFIRM_ROLLBACK="$ROLLBACK_TARGET"')
    expect(yml.indexOf('DRY_RUN=1')).toBeLessThan(yml.indexOf('CONFIRM_ROLLBACK='))
    expect([...yml.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]).filter((s, i, a) => a.indexOf(s) === i)).toEqual(['STAGING_DB_URL'])
    expect(yml).toContain('PINNED_STAGING_REF: wbfpvxptoujgvflljasc')
    expect(yml).toContain('PINNED_PRODUCTION_REF: rugqcumiuqrjbfwpuslm')
    const code = yml.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
    expect(code, 'no Stripe, Vercel, artifact or migration apply').not.toMatch(/stripe|vercel|upload-artifact|DO_MIGRATIONS|APPROVED_DRAFTS/i)
  })
  it('rollback-migration.sh refuses before connecting: bad, unknown or non Staging-only target; no confirmation; Production', () => {
    for (const t of ['', '0053', '0053; drop table x', '../0053_definer_helper_scope', '0045_platform_stabilization', '0001_initial', '0055_next'])
      expect(rb(t, { ...PIN, DRY_RUN: '1', STAGING_DB_URL: 'postgresql://postgres.wbfpvxptoujgvflljasc@h/db' }).status, JSON.stringify(t)).toBe(1)
    for (const t of ['0045_platform_stabilization', '0001_initial', '0055_next', '0044_pos']) {
      const r = rb(t, { ...PIN, DRY_RUN: '1', STAGING_DB_URL: 'postgresql://postgres.wbfpvxptoujgvflljasc@h/db' })
      expect(r.out, t).toContain('is not a Staging-only migration')
      expect(r.out, `${t}: refused before any connection`).not.toMatch(/PASS:|cannot connect/)
    }
    const noConfirm = rb('0053_definer_helper_scope', { ...PIN, STAGING_DB_URL: 'postgresql://postgres.wbfpvxptoujgvflljasc@h/db' })
    expect(noConfirm.out).toContain('CONFIRM_ROLLBACK must repeat the target')
    expect(rb('0053_definer_helper_scope', { ...PIN, CONFIRM_ROLLBACK: '0054_ai_spend_guard', STAGING_DB_URL: 'x' }).out).toContain('CONFIRM_ROLLBACK must repeat')
    const prod = rb('0053_definer_helper_scope', { ...PIN, CONFIRM_ROLLBACK: '0053_definer_helper_scope', STAGING_DB_URL: 'postgresql://postgres.rugqcumiuqrjbfwpuslm@h/db' })
    expect(prod.status).toBe(1)
    expect(prod.out).toMatch(/PRODUCTION project|does not belong to the staging project/)
    expect(rb('0053_definer_helper_scope', { ...PIN, PRODUCTION_PROJECT_REF: '', CONFIRM_ROLLBACK: '0053_definer_helper_scope', STAGING_DB_URL: 'postgresql://postgres.wbfpvxptoujgvflljasc@h/db' }).out)
      .toContain('PRODUCTION_PROJECT_REF is required')
    expect(rb('0053_definer_helper_scope', { ...PIN, STAGING_PROJECT_REF: 'otherref1', CONFIRM_ROLLBACK: '0053_definer_helper_scope', STAGING_DB_URL: 'postgresql://postgres.wbfpvxptoujgvflljasc@h/db' }).out)
      .toContain('not the pinned Staging project')
    for (const r of [noConfirm, prod]) expect(r.out).toContain('Nothing was changed.')
  })
  it('the rollback and the record deletion are one transaction, the record must match the file, reverse order is enforced', () => {
    expect(sh).toContain("printf 'begin;\\nset local lock_timeout = %s;\\n' \"'5s'\"")
    expect(sh).toContain("body=\"$(grep -v -e '^begin;$' -e '^commit;$' \"$rb\")\"")
    expect(sh).toContain("delete from ba_meta.applied_migrations where name = '%s' and sha256 = '%s';")
    expect(sh).toContain('if not found then raise exception')
    expect(sh).toContain('[[ "$recorded" =~ ^[0-9a-f]{64}$ && "$recorded" == "$sum" ]]')
    expect(sh).toContain('roll back in reverse order')
    expect(sh).toContain('[[ "$fp" == 0 ]] || die "this database looks like PRODUCTION')
    expect(sh).toContain('[[ "$marker" == staging ]]')
    expect(sh).toContain('compare_business_counts "$snap" || fail=1')
    expect(sh).toContain('APPROVED_DRAFTS= DRY_RUN=1 bash "$here/apply-migrations.sh"')
    expect(sh, 'no business number printed').not.toMatch(/echo[^\n]*count\(\*\) from public\./)
    // every Staging-only rollback is exactly one transaction ending with commit; (what the script requires)
    for (const f of readdirSync(new URL('../supabase/rollback/', import.meta.url)).filter((f) => /^00(4[6-9]|5[0-4])_rollback\.sql$/.test(f))) {
      const body = readFileSync(new URL(`../supabase/rollback/${f}`, import.meta.url), 'utf8')
      expect(body.match(/^begin;$/gm)?.length, f).toBe(1)
      expect(body.match(/^commit;$/gm)?.length, f).toBe(1)
      expect(body.trimEnd().endsWith('commit;'), f).toBe(true)
    }
  })
})

describe('every Staging workflow: only the repository owner starts it or re-runs it (sender + triggering actor)', () => {
  const dir = new URL('../../.github/workflows/', import.meta.url)
  const files = readdirSync(dir).filter((f) => /^staging.*\.yml$/.test(f)).sort()
  const read = (f: string) => readFileSync(new URL(f, dir), 'utf8')
  /** One event per workflow that the owner may start (the job must run for it). */
  const VALID: Record<string, GhEvent[]> = {
    'staging.yml': [{ label: 'staging:check' }, { label: 'staging:migrate-0053' }, { name: 'workflow_dispatch' }],
    'staging-app-url.yml': [{ label: 'staging:app-url-plan' }],
    'staging-auth-account.yml': [{ label: 'staging:auth-account-diagnose' }],
    'staging-auth-email.yml': [{ label: 'staging:auth-email' }],
    'staging-auth-health.yml': [{ name: 'schedule', sender: '' }, { name: 'workflow_dispatch' }],
    'staging-auth-smtp.yml': [{ label: 'staging:auth-smtp-plan' }, { label: 'staging:auth-smtp-apply' }],
    'staging-auth-templates.yml': [{ label: 'staging:auth-templates-plan' }, { label: 'staging:auth-templates-apply' }],
    'staging-backup.yml': [{ label: 'staging:backup-45' }],
    'staging-demo.yml': [{ label: 'staging:demo' }, { label: 'staging:demo-remove' }],
    'staging-domain-check.yml': [{ label: 'staging:domain-check' }],
    'staging-preview-auth.yml': [{ label: 'staging:preview-auth-check' }],
    'staging-rollback.yml': [{ label: 'staging:rollback-check-0053' }, { label: 'staging:rollback-0053' }],
    'staging-scheduler.yml': [{ label: 'staging:scheduler-pass' }, { name: 'workflow_dispatch' }],
    'staging-test.yml': [{ label: 'staging:test' }],
  }
  const GUARD = [
    '      - name: "Guard: only the repository owner starts or re-runs this workflow"',
    '        env:',
    '          EVENT: ${{ github.event_name }}',
    '          SENDER: ${{ github.event.sender.login }}',
    '          TRIGGERING: ${{ github.triggering_actor }}',
    '          OWNER: ${{ github.repository_owner }}',
    '        working-directory: .',
    '        run: |',
    '          [ -n "$OWNER" ] && [ "$TRIGGERING" = "$OWNER" ] || { echo "ERROR: only the repository owner can start or re-run this workflow"; exit 1; }',
    '          [ "$EVENT" = schedule ] || [ "$SENDER" = "$OWNER" ] || { echo "ERROR: only the repository owner can start this workflow"; exit 1; }',
    '          echo "OK: started by the repository owner"',
    '',
  ].join('\n')
  it('the 14 Staging workflows are all covered (a new one must be added here)', () => {
    expect(files).toEqual(Object.keys(VALID).sort())
  })
  it('each has one job whose condition runs for the owner and never for anyone else, nor for a re-run by anyone else', () => {
    for (const f of files) {
      const yml = read(f)
      expect(yml.match(/\n {4}if: >-\n/g)?.length, `${f}: one job condition`).toBe(1)
      expect(yml.slice(yml.indexOf('\njobs:\n')).match(/^ {2}[a-z][a-z0-9_-]*:\n/gm)?.length, `${f}: one job`).toBe(1)
      const expr = jobIf(yml)
      for (const ev of VALID[f]) {
        expect(evalJobIf(expr, ev), `${f} ${JSON.stringify(ev)} by the owner`).toBe(true)
        for (const other of ['someone-else', 'claude[bot]', 'github-actions[bot]', 'dependabot[bot]', 'ortiiz0037-lab2', ''])
          expect(evalJobIf(expr, { ...ev, triggering: other }), `${f} ${JSON.stringify(ev)} re-run by ${other}`).toBe(false)
        if (ev.name !== 'schedule')
          for (const other of ['someone-else', 'claude[bot]', ''])
            expect(evalJobIf(expr, { ...ev, sender: other }), `${f} ${JSON.stringify(ev)} sent by ${other}`).toBe(false)
      }
    }
  })
  it('only staging-auth-health.yml runs on a schedule (no sender), still only when its triggering actor is the owner', () => {
    for (const f of files) expect(/^\s+schedule:/m.test(read(f).split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')), f).toBe(f === 'staging-auth-health.yml')
  })
  it('the first step of every job is the same owner guard, before checkout, with event values only through env', () => {
    for (const f of files) {
      const yml = read(f)
      const steps = yml.slice(yml.indexOf('\n    steps:\n') + '\n    steps:\n'.length)
      expect(steps.startsWith(GUARD), f).toBe(true)
    }
  })
  it('the owner guard, run as written: passes for the owner, refuses another sender or a re-run by anyone else', () => {
    const guard = stepOf(read('staging-demo.yml'), '"Guard: only the repository owner starts or re-runs this workflow"')
    const O = 'ortiiz0037-lab'
    const cases: [Record<string, string>, number][] = [
      [{ EVENT: 'pull_request', SENDER: O, TRIGGERING: O }, 0],
      [{ EVENT: 'workflow_dispatch', SENDER: O, TRIGGERING: O }, 0],
      [{ EVENT: 'schedule', SENDER: '', TRIGGERING: O }, 0],
      [{ EVENT: 'pull_request', SENDER: O, TRIGGERING: 'collaborator' }, 1],
      [{ EVENT: 'pull_request', SENDER: 'collaborator', TRIGGERING: O }, 1],
      [{ EVENT: 'workflow_dispatch', SENDER: 'collaborator', TRIGGERING: 'collaborator' }, 1],
      [{ EVENT: 'schedule', SENDER: '', TRIGGERING: 'collaborator' }, 1],
      [{ EVENT: 'pull_request', SENDER: O, TRIGGERING: '' }, 1],
      [{ EVENT: 'pull_request', SENDER: '', TRIGGERING: O }, 1],
      [{ EVENT: 'pull_request', SENDER: O + ' ', TRIGGERING: O }, 1],
    ]
    for (const [env, want] of cases) expect(runStep(guard, { OWNER: O, ...env }).status, JSON.stringify(env)).toBe(want)
    expect(runStep(guard, { OWNER: '', EVENT: 'pull_request', SENDER: '', TRIGGERING: '' }).status, 'no owner known').toBe(1)
  })
})

describe('staging:check and the public docs: no number of Auth users nor business rows', () => {
  const src = readFileSync(new URL('../scripts/staging/auth-check.mjs', import.meta.url), 'utf8')
  it('prints only whether a confirmed user exists', () => {
    expect(src).not.toMatch(/users\.length|confirmed\} with confirmed|\$\{users/)
    expect(src).toContain("'staging Auth: at least one user with a confirmed email (count not printed)'")
  })
  it('the public docs carry no Staging Auth user count', () => {
    for (const d of ['STAGING_PLAN_0046_0053.md', 'RELEASE_READINESS.md', 'STAGING_STATUS.md']) {
      const doc = readFileSync(new URL(`../docs/${d}`, import.meta.url), 'utf8')
      expect(doc, d).not.toMatch(/Auth: [0-9]+ usuarios|[0-9]+ usuarios en Auth|\([0-9]+ usuarios, [0-9]+ empresas\)/)
    }
  })
  it('the Staging run history keeps its audit lines but no business row count (companies, documents, payments …)', () => {
    const doc = readFileSync(new URL('../docs/STAGING_STATUS.md', import.meta.url), 'utf8')
    expect(doc).not.toMatch(/filas sin cambios \([0-9]/)
    expect(doc).not.toMatch(/\b[0-9]+ (empresas|documentos|clientes|pagos|membresías)\b/)
    expect(doc).not.toMatch(/datos de negocio sin cambios: [0-9]/)
    // the nine run rows 0037 … 0045 are still there, each with its comparison
    for (let n = 37; n <= 45; n++) expect(doc, `00${n}`).toMatch(new RegExp(`\\n\\| 00${n} \\| Staging #[0-9]+ \\([0-9]+\\)[^\\n]*filas de negocio sin cambios \\(recuentos comparados, no publicados\\)`))
  })
})

describe('rehearse-0037-0045.sh: held drafts derived from the current Staging order', () => {
  const sh = readFileSync(new URL('../scripts/staging/rehearse-0037-0045.sh', import.meta.url), 'utf8')
  it('no fixed held list: every check uses held_after (ORDER then STAGING_ONLY of apply-migrations.sh)', () => {
    expect(sh).toContain("ORDER_ALL=$(sed -n -e '/^ORDER=(/,/^)/p' -e '/^STAGING_ONLY=(/,/^)/p' \"$root/scripts/staging/apply-migrations.sh\"")
    expect(sh.match(/held_after /g)?.length).toBe(3)
    expect(sh).not.toMatch(/\^Held \(draft not approved\.\*\): 0037/)
    expect(sh, 'the 0045 step is checked too (later drafts held)').not.toContain('[[ ${#rest[@]} -gt 0 ]]')
  })
})
