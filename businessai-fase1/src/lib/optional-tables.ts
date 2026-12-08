/**
 * Optional tables come from LOCAL drafts (e.g. scheduler_runs, draft 0048) that a database may not have yet.
 * Querying a missing table logs an error in Postgres / PostgREST on every page load, so once a table is reported
 * missing it is skipped for a few minutes (per process), then checked again — applying the draft needs no restart.
 */
const skipped = new Map<string, number>()
const TTL = 5 * 60_000

/** PostgREST "not in the schema cache" (PGRST205 / PGRST200) or Postgres "relation does not exist" (42P01). */
export function isMissingTable(error: { code?: string | null; message?: string | null } | null | undefined): boolean {
  if (!error) return false
  return ['PGRST205', '42P01'].includes(String(error.code ?? '')) || /relation "?[\w.]+"? does not exist|Could not find the table/i.test(String(error.message ?? ''))
}

export function tableSkipped(table: string, now = Date.now()): boolean {
  const until = skipped.get(table)
  if (until === undefined) return false
  if (now >= until) { skipped.delete(table); return false }
  return true
}

/** Records a missing table when the error says so; returns whether it did. */
export function noteMissing(table: string, error: { code?: string | null; message?: string | null } | null | undefined, now = Date.now()): boolean {
  if (!isMissingTable(error)) return false
  skipped.set(table, now + TTL)
  return true
}

export function resetOptionalTables(): void { skipped.clear() }
