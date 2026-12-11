import { beforeEach, describe, expect, it } from 'vitest'
import { isMissingTable, noteMissing, resetOptionalTables, tableSkipped } from '@/lib/optional-tables'

describe('optional draft tables', () => {
  beforeEach(() => resetOptionalTables())
  it('recognises a missing table only', () => {
    expect(isMissingTable({ code: 'PGRST205', message: "Could not find the table 'public.scheduler_runs' in the schema cache" })).toBe(true)
    expect(isMissingTable({ code: '42P01', message: 'relation "public.scheduler_runs" does not exist' })).toBe(true)
    expect(isMissingTable({ code: '42501', message: 'permission denied for table scheduler_runs' })).toBe(false)
    expect(isMissingTable({ code: '42703', message: 'column scheduler_runs.trigger does not exist' })).toBe(false)
    expect(isMissingTable(null)).toBe(false)
  })
  it('skips a missing table for five minutes, then checks again', () => {
    const t0 = 1_000_000
    expect(noteMissing('scheduler_runs', { code: '42501', message: 'permission denied' }, t0)).toBe(false)
    expect(tableSkipped('scheduler_runs', t0)).toBe(false)
    expect(noteMissing('scheduler_runs', { code: 'PGRST205', message: "Could not find the table 'public.scheduler_runs' in the schema cache" }, t0)).toBe(true)
    expect(tableSkipped('scheduler_runs', t0 + 60_000)).toBe(true)
    expect(tableSkipped('other_table', t0 + 60_000)).toBe(false)
    expect(tableSkipped('scheduler_runs', t0 + 5 * 60_000)).toBe(false)
    expect(tableSkipped('scheduler_runs', t0 + 5 * 60_000 + 1)).toBe(false)
  })
})
