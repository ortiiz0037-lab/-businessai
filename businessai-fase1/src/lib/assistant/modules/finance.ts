/** Finance: income statement and bank overview. (SERVER ONLY; rules in src/lib/assistant/tools.ts.) */
import { z } from 'zod'
import { toCents } from '@/lib/finance/money'
import { incomeTotals, type StatementRow } from '@/lib/finance/statements'
import { loadIncome, loadQuality } from '@/lib/finance/finance-page'
import { centsToDecimal } from '@/lib/intelligence/facts'
import { def, DAY, money, daysBetween, fail, dbFail, out } from '@/lib/assistant/kit'

export const income = def({
  name: 'get_income_statement',
  description: 'Income statement (profit and loss) between two dates (YYYY-MM-DD) from the POSTED general ledger, with the official BusinessAI computation: operating revenue, other income, cost of sales, gross profit, operating expenses, operating result, other expenses, income before tax, income tax, net income, plus data-quality notes (unposted documents, open months).',
  schema: z.object({ from: z.string().regex(DAY), to: z.string().regex(DAY) }).strict(),
  minTier: 'P2',
  allowed: (a) => a.perms['accounting.view'],
  async run(ctx, input) {
    if (input.from > input.to || daysBetween(input.from, input.to) > 3 * 366) fail('invalid_range')
    const [{ rows, error }, quality] = await Promise.all([loadIncome(ctx.supabase, ctx.companyId, input), loadQuality(ctx.supabase, ctx.companyId, input)]); dbFail(error)
    // the same function the Income statement screen uses (A1: income_tax is a cost, never revenue)
    const t = incomeTotals(rows as StatementRow[])
    const m = (c: bigint) => centsToDecimal(c)
    return out({
      from: input.from, to: input.to,
      operating_revenue: m(t.operatingRevenue), other_income: m(t.otherIncome), cost_of_sales: m(t.costOfSales), gross_profit: m(t.grossProfit),
      operating_expense: m(t.operatingExpense), operating_result: m(t.operatingResult), other_expense: m(t.otherExpense), income_before_tax: m(t.preTax),
      income_tax: m(t.incomeTax), net_income: m(t.net), tax_recorded: t.taxRecorded,
      ledger_has_entries: rows.some((r) => toCents(r.amount_cents) !== 0n),
      data_quality: quality ? { unposted_invoices: quality.unposted_invoices, unposted_payments: quality.unposted_payments, unbalanced_entries: quality.unbalanced_entries,
        months_in_range: quality.months_in_range, closed_months: quality.closed_months } : null,
      top_accounts: [...rows].filter((r) => toCents(r.amount_cents) !== 0n).sort((a, b) => { const x = toCents(b.amount_cents), y = toCents(a.amount_cents); const ax = x < 0n ? -x : x, ay = y < 0n ? -y : y; return ax > ay ? 1 : ax < ay ? -1 : 0 }).slice(0, 12)
        .map((r) => ({ section: r.section, code: r.code, account: ctx.locale === 'en' ? r.name_en ?? r.name : r.name, amount: m(toCents(r.amount_cents)) })),
      link: `/finance/income-statement?period=custom&from=${input.from}&to=${input.to}`,
    }, { from: 'date', to: 'date', operating_revenue: 'money', other_income: 'money', cost_of_sales: 'money', gross_profit: 'money', operating_expense: 'money', operating_result: 'money',
      other_expense: 'money', income_before_tax: 'money', income_tax: 'money', net_income: 'money', amount: 'money', code: 'text', account: 'text',
      unposted_invoices: 'count', unposted_payments: 'count', unbalanced_entries: 'count', months_in_range: 'count', closed_months: 'count' },
    { source: 'fs_income_statement + incomeTotals (posted ledger)', complete: true, currency: ctx.currency, from: input.from, to: input.to,
      note: quality && (quality.unposted_invoices > 0 || quality.unposted_payments > 0) ? 'provisional: some documents are not posted to the ledger' : undefined })
  },
})


export const bank = def({
  name: 'get_bank_overview',
  description: 'Bank accounts with their statement lines (count, unmatched count and amount), the posted ledger balance of each linked account (only with accounting access) and the last reconciliation (period end, open / closed, difference). Computed in the database over every line. Use it for bank balance and reconciliation questions.',
  schema: z.object({ as_of: z.string().regex(DAY).optional() }).strict(),
  minTier: 'P2',
  allowed: (a) => a.perms['bank.view'],
  async run(ctx, input) {
    const asOf = input.as_of ?? ctx.today
    const { data, error } = await ctx.supabase.rpc('assistant_bank_summary', { target: ctx.companyId, at_date: asOf }); dbFail(error)
    type A = { account_id: string; account_name: string; bank_name: string | null; currency: string; status: string; lines_count: number; unmatched_count: number; unmatched_cents: string; last_line_date: string | null;
      ledger_balance_cents: string | null; last_rec_period_end: string | null; last_rec_status: string | null; last_rec_difference_cents: string | null }
    const rows = (data ?? []) as A[]
    return out({ as_of: asOf, accounts_count: rows.length, accounts: rows.map((a) => ({
      name: a.account_name, bank: a.bank_name, currency: a.currency, status: a.status, statement_lines: a.lines_count, unmatched_lines: a.unmatched_count, unmatched_amount: money(a.unmatched_cents),
      last_statement_date: a.last_line_date, ledger_balance: a.ledger_balance_cents === null ? 'not_authorized' : money(a.ledger_balance_cents),
      last_reconciliation: a.last_rec_period_end ? { period_end: a.last_rec_period_end, status: a.last_rec_status, difference: money(a.last_rec_difference_cents) } : null,
      link: `/bank/accounts/${a.account_id}` })) },
    { as_of: 'date', accounts_count: 'count', statement_lines: 'count', unmatched_lines: 'count', unmatched_amount: 'money', last_statement_date: 'date', ledger_balance: 'money', period_end: 'date', difference: 'money', name: 'text', bank: 'text' },
    { source: 'assistant_bank_summary (bank lines, posted ledger, reconciliations)', complete: true, as_of: asOf })
  },
})

