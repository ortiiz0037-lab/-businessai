/**
 * Accounting (0023 ledger, 0027 statements): balance sheet, trial balance and accounting periods — READ ONLY.
 * (SERVER ONLY; rules in src/lib/assistant/tools.ts.) The balance sheet is the screen's loadBalance + balanceTotals;
 * the trial balance is ledger_trial_balance with the screen's debit / credit side rule. Both read the POSTED ledger.
 */
import { z } from 'zod'
import { toCents } from '@/lib/finance/money'
import { balanceTotals } from '@/lib/finance/statements'
import { loadBalance } from '@/lib/finance/finance-page'
import { complete, fetchAllPages } from '@/lib/supabase/paged'
import { centsToDecimal } from '@/lib/intelligence/facts'
import { def, DAY, limit, cap, dbFail, out } from '@/lib/assistant/kit'

const m = (c: bigint) => centsToDecimal(c)

export const balanceSheet = def({
  name: 'get_balance_sheet',
  description: 'Balance sheet at a date (YYYY-MM-DD, default today) from the POSTED general ledger with the official BusinessAI computation of the balance sheet screen (0027 fs_balance_sheet): cash, current and non-current assets, current and non-current liabilities, equity accounts, prior results, current result, totals and whether assets equal liabilities + equity.',
  schema: z.object({ as_of: z.string().regex(DAY).optional() }).strict(),
  minTier: 'P2',
  allowed: (a) => a.perms['accounting.view'],
  async run(ctx, input) {
    const asOf = input.as_of ?? ctx.today
    const { rows, error } = await loadBalance(ctx.supabase, ctx.companyId, asOf); dbFail(error)
    const t = balanceTotals(rows)
    return out({
      as_of: asOf, cash: m(t.cash), current_assets: m(t.currentAssets), non_current_assets: m(t.nonCurrentAssets), total_assets: m(t.totalAssets),
      current_liabilities: m(t.currentLiabilities), non_current_liabilities: m(t.nonCurrentLiabilities), total_liabilities: m(t.totalLiabilities),
      equity_accounts: m(t.equityAccounts), prior_results: m(t.priorResults), current_result: m(t.currentResult), total_equity: m(t.totalEquity),
      total_liabilities_and_equity: m(t.totalLiabilitiesEquity), difference: m(t.difference), balanced: t.balanced, ledger_empty: t.empty,
      link: `/finance/balance-sheet?as_of=${asOf}`,
    }, { as_of: 'date', cash: 'money', current_assets: 'money', non_current_assets: 'money', total_assets: 'money', current_liabilities: 'money', non_current_liabilities: 'money',
      total_liabilities: 'money', equity_accounts: 'money', prior_results: 'money', current_result: 'money', total_equity: 'money', total_liabilities_and_equity: 'money',
      difference: 'money', balanced: 'text', ledger_empty: 'text' },
    { source: 'fs_balance_sheet + balanceTotals (posted ledger)', complete: true, as_of: asOf, currency: ctx.currency })
  },
})

type TB = { account_id: string; code: string; name: string; name_en: string | null; type: string; debit_cents: number | string; credit_cents: number | string; balance_cents: number | string }

export const trialBalance = def({
  name: 'get_trial_balance',
  description: 'Trial balance at a date (YYYY-MM-DD, default today) from the posted ledger (0023 ledger_trial_balance, the trial balance screen): total debit balances, total credit balances, whether they are equal, the accounts with the largest balances, and the accounting periods: last closed month and months still open. Read only: it never posts, closes or reopens.',
  schema: z.object({ as_of: z.string().regex(DAY).optional(), limit }).strict(),
  minTier: 'P2',
  allowed: (a) => a.perms['accounting.view'],
  async run(ctx, input) {
    const asOf = input.as_of ?? ctx.today
    const [tb, per] = await Promise.all([
      fetchAllPages((a, b) => ctx.supabase.rpc('ledger_trial_balance', { target: ctx.companyId, as_of: asOf }).order('code').order('account_id').range(a, b)).then(complete),
      ctx.supabase.from('accounting_periods').select('period_month, status').eq('company_id', ctx.companyId).order('period_month', { ascending: false }).limit(240),
    ])
    dbFail(tb.error); dbFail(per.error)
    const rows = (tb.data ?? []) as TB[]
    // the screen's rule: the debit-side or credit-side balance of each account, net of its movements
    const side = (r: TB) => { const net = toCents(r.debit_cents) - toCents(r.credit_cents); return { dr: net > 0n ? net : 0n, cr: net < 0n ? -net : 0n } }
    const totalDr = rows.reduce((s, r) => s + side(r).dr, 0n), totalCr = rows.reduce((s, r) => s + side(r).cr, 0n)
    const abs = (r: TB) => { const n = toCents(r.balance_cents); return n < 0n ? -n : n }
    const top = rows.filter((r) => toCents(r.balance_cents) !== 0n).sort((a, b) => (abs(b) > abs(a) ? 1 : abs(b) < abs(a) ? -1 : a.code.localeCompare(b.code))).slice(0, cap(input.limit, 12))
    const periods = (per.data ?? []) as { period_month: string; status: string }[]
    const closed = periods.filter((p) => p.status === 'closed')
    return out({
      as_of: asOf, accounts: rows.length, total_debit_balances: m(totalDr), total_credit_balances: m(totalCr), balanced: totalDr === totalCr,
      largest_balances: top.map((r) => ({ code: r.code, account: ctx.locale === 'en' ? r.name_en ?? r.name : r.name, type: r.type, balance: m(toCents(r.balance_cents)) })),
      last_closed_month: closed.length ? closed[0].period_month.slice(0, 7) : null, closed_months: closed.length,
      reopened_or_open_months: periods.filter((p) => p.status === 'open').length,
      link: `/accounting/trial-balance?as_of=${asOf}`, periods_link: '/accounting/periods',
    }, { as_of: 'date', accounts: 'count', total_debit_balances: 'money', total_credit_balances: 'money', balanced: 'text', code: 'text', account: 'text', type: 'text', balance: 'money',
      last_closed_month: 'text', closed_months: 'count', reopened_or_open_months: 'count' },
    { source: 'ledger_trial_balance + accounting_periods (0023)', complete: true, as_of: asOf, currency: ctx.currency })
  },
})
