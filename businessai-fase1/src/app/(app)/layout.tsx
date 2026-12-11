import Link from 'next/link'
import { HtmlLang } from '@/components/html-lang'
import { signOut } from '@/app/actions/auth'
import { setActiveCompany, setLocale } from '@/app/actions/preferences'
import { createClient } from '@/lib/supabase/server'
import { listMemberships, pickMembership, COMPANY_COOKIE, type MembershipOption } from '@/lib/active-company'
import { billingBanner, fetchBillingState } from '@/lib/billing/state'
import { fetchUsage, strongestNotice, usageNotice } from '@/lib/billing/usage'
import { getAppEnv } from '@/lib/env'
import { fetchOperationalNotices } from '@/lib/notifications'
import { APP, shellLabels, type Locale } from '@/lib/i18n/app'
import { getLocale } from '@/lib/i18n/server'
import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { factorPending } from '@/lib/auth/mfa'
import { AppShell, type NavItem, type ShellNotice } from '@/components/app-nav'
import { Icon } from '@/components/ui/icon'
import { AssistantWidget } from '@/components/assistant/widget'

const BANNER_STYLE = {
  info: 'alert-info',
  warning: 'alert-warning',
  danger: 'alert-danger',
} as const

function navigation(locale: Locale): NavItem[] {
  const t = APP[locale].nav
  return [
    { href: '/dashboard', label: t.dashboard, icon: 'home', primary: true },
    { href: '/clients', label: t.clients, icon: 'users', primary: true },
    { href: '/crm', label: t.crm, icon: 'chart' },
    { href: '/documents', label: t.documents, icon: 'file', primary: true },
    { href: '/payments', label: t.payments, icon: 'wallet', primary: true },
    { href: '/catalog', label: t.catalog, icon: 'archive' },
    { href: '/inventory', label: t.inventory, icon: 'clipboard' },
    { href: '/pos', label: t.pos, icon: 'card' },
    { href: '/workforce', label: t.workforce, icon: 'clock' },
    { href: '/payroll', label: t.payroll, icon: 'wallet' },
    { href: '/receivables', label: t.receivables, icon: 'wallet' },
    { href: '/payables', label: t.payables, icon: 'receipt' },
    { href: '/bank', label: t.bank, icon: 'building' },
    { href: '/studio', label: t.studio, icon: 'file' },
    { href: '/assistant', label: t.assistant, icon: 'sparkle' },
    { href: '/finance', label: t.finance, icon: 'chart' },
    { href: '/accounting', label: t.accounting, icon: 'chart' },
    { href: '/settings/company', label: t.company, icon: 'building' },
    { href: '/settings/team', label: t.team, icon: 'users' },
    { href: '/settings/activity', label: t.activity, icon: 'clipboard' },
    { href: '/settings/automation', label: t.automation, icon: 'clock' },
    { href: '/settings/integrations', label: t.integrations, icon: 'zap' },
    { href: '/settings/account', label: t.account, icon: 'lock' },
    { href: '/billing', label: t.plan, icon: 'crown' },
  ]
}

type Banner = { tone: 'info' | 'warning' | 'danger'; text: string } | null

/** Trial / payment banner, notifications, environment badge and the account. Never throws. */
async function loadChrome(locale: Locale) {
  let env = 'development'
  try { env = getAppEnv() } catch { /* invalid APP_ENV: shown as development */ }
  const empty = {
    env, banner: null as Banner, notices: [] as ShellNotice[],
    companies: [] as MembershipOption[], activeCompanyId: null as string | null, email: null as string | null,
    needsMfa: false,
  }
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return empty
    // a session older than the user's second factor (another device): send it to the code step
    // (currentLevel comes from the session's own token, read locally; user.factors is fresh from getUser())
    const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
    if (factorPending(user.factors, aal?.currentLevel)) return { ...empty, needsMfa: true }
    const [companies, jar] = await Promise.all([listMemberships(supabase, user.id), cookies()])
    const active = pickMembership(companies, jar.get(COMPANY_COOKIE)?.value)
    const base = { ...empty, email: user.email ?? null, companies, activeCompanyId: active?.companyId ?? null }
    if (!active) return base
    const [billing, usage, work] = await Promise.all([fetchBillingState(supabase, active.companyId), fetchUsage(supabase, active.companyId),
      fetchOperationalNotices(supabase, active.companyId, user.id, locale).catch(() => [])])
    // Notifications: the real subscription state and every plan-usage warning.
    const bill = billingBanner(billing, new Date(), locale)
    const notices: ShellNotice[] = [
      ...(bill ? [{ tone: bill.tone, text: bill.text, href: '/billing' }] : []),
      ...usage.map((row) => usageNotice(row, locale)).filter((n) => n !== null)
        .map((n) => ({ tone: n.level === 'warning' ? 'warning' as const : 'danger' as const, text: n.text, href: '/billing' })),
      // Work waiting for this user (approvals, overdue invoices, failed reminders, automatic-task errors…).
      ...work.map((n) => ({ tone: n.tone, text: n.text, href: n.href })),
    ]
    // Banner: the subscription state first, else the most important usage warning.
    const strongest = strongestNotice(usage, locale)
    const banner: Banner = bill ?? (strongest ? { tone: strongest.level === 'warning' ? 'warning' : 'danger', text: strongest.text } : null)
    return { ...base, banner, notices }
  } catch {
    return empty
  }
}

export default async function AppLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  const locale = await getLocale()
  const copy = APP[locale]
  const { env, banner, notices, companies, activeCompanyId, email, needsMfa } = await loadChrome(locale)
  if (needsMfa) redirect('/login/mfa')
  return (
    <div lang={locale} className="min-h-screen text-fg">
      <HtmlLang locale={locale} />
      <AppShell items={navigation(locale)} copy={shellLabels(copy)} locale={locale} companies={companies} activeCompanyId={activeCompanyId}
        email={email} notices={notices} signOut={signOut} setLocale={setLocale} setActiveCompany={setActiveCompany}>
        {env !== 'production' && (
          <div className="border-b border-electric/20 bg-electric/[0.07] px-4 py-1.5 text-center text-[11px] font-bold uppercase tracking-[0.2em] text-blue-300">
            {copy.shell.env(env)}
          </div>
        )}

        <main className="mx-auto w-full max-w-[1400px] flex-1 px-4 pb-28 pt-6 sm:px-6 sm:pt-8 md:pb-10 lg:px-8 lg:py-10">
          {banner && (
            <div role="status" className={`mb-6 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between ${BANNER_STYLE[banner.tone]}`}>
              <span className="flex items-start gap-2.5">
                <Icon name={banner.tone === 'info' ? 'info' : 'alert'} className="mt-0.5 h-4 w-4 shrink-0" />
                {banner.text}
              </span>
              <Link href="/billing" className="shrink-0 font-semibold underline underline-offset-4">{copy.shell.seePlan}</Link>
            </div>
          )}
          {children}
        </main>

        <footer className="hidden border-t border-line/80 md:block">
          <div className="mx-auto flex w-full max-w-[1400px] flex-col gap-2 px-4 py-5 text-xs text-slate-500 sm:flex-row sm:items-center sm:justify-between sm:px-6 lg:px-8">
            <p>© {new Date().getFullYear()} BusinessAI</p>
            <nav aria-label={copy.shell.legal} className="flex gap-4">
              <Link href="/terminos" className="hover:text-fg">{copy.shell.terms}</Link>
              <Link href="/privacidad" className="hover:text-fg">{copy.shell.privacy}</Link>
            </nav>
          </div>
        </footer>
        {activeCompanyId && <AssistantWidget locale={locale} />}
      </AppShell>
    </div>
  )
}
