/**
 * Clients CSV (pure): export rows and parse an import file. Each row is validated with the SAME rules as the client
 * form (parseClientInput / parseClientCrm); duplicates inside the file are found here, duplicates against the
 * company's clients by the database (crm_find_duplicates) at import time. Nothing here writes.
 */
import { csvCell } from '@/lib/finance/bank'
import { parseCsvRows } from '@/lib/pos/csv'
import { parseClientCrm, parseClientInput, type ClientCrmInput, type ClientInput } from '@/lib/clients'

/** Column keys in file order; the header may be in Spanish or English (case and accents ignored). */
export const CLIENT_CSV_COLUMNS = ['name', 'business_name', 'email', 'phone', 'address', 'city', 'state', 'postal_code', 'notes',
  'kind', 'legal_name', 'tax_id', 'lifecycle', 'source'] as const
type Col = (typeof CLIENT_CSV_COLUMNS)[number]
const HEADERS: Record<Col, [string, string]> = {
  name: ['Nombre', 'Name'], business_name: ['Negocio', 'Business name'], email: ['Correo', 'Email'], phone: ['Teléfono', 'Phone'],
  address: ['Dirección', 'Address'], city: ['Ciudad', 'City'], state: ['Estado', 'State'], postal_code: ['Código postal', 'Postal code'],
  notes: ['Notas', 'Notes'], kind: ['Tipo', 'Kind'], legal_name: ['Razón social', 'Legal name'], tax_id: ['Identificación fiscal', 'Tax ID'],
  lifecycle: ['Etapa', 'Lifecycle'], source: ['Origen', 'Source'],
}
export const MAX_IMPORT_ROWS = 1000
export const MAX_IMPORT_BYTES = 1_000_000

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const ALIASES = new Map<string, Col>()
for (const c of CLIENT_CSV_COLUMNS) { ALIASES.set(norm(c), c); ALIASES.set(norm(HEADERS[c][0]), c); ALIASES.set(norm(HEADERS[c][1]), c) }
ALIASES.set('e mail', 'email'); ALIASES.set('telefono movil', 'phone'); ALIASES.set('zip', 'postal_code'); ALIASES.set('codigo postal', 'postal_code')

const KIND: Record<string, ClientCrmInput['kind']> = { individual: 'individual', persona: 'individual', company: 'company', empresa: 'company' }
const LIFE: Record<string, ClientCrmInput['lifecycle']> = { lead: 'lead', prospecto: 'prospect', prospect: 'prospect', cliente: 'customer', customer: 'customer', 'ex cliente': 'former', former: 'former', antiguo: 'former' }

export type ClientExportRow = Partial<Record<Col, string | null>>
export function clientsCsv(rows: ClientExportRow[], locale: 'es' | 'en'): string {
  const i = locale === 'en' ? 1 : 0
  const lines = [CLIENT_CSV_COLUMNS.map((c) => csvCell(HEADERS[c][i])).join(','), ...rows.map((r) => CLIENT_CSV_COLUMNS.map((c) => csvCell(r[c] ?? '')).join(','))]
  return '﻿' + lines.join('\r\n') + '\r\n'
}

export type ImportRow = { line: number; client: ClientInput; crm: ClientCrmInput }
export type ImportIssue = { line: number; problem: string }
export type ParsedImport = { rows: ImportRow[]; issues: ImportIssue[]; duplicatesInFile: ImportIssue[]; total: number; error?: 'empty' | 'too_large' | 'too_many_rows' | 'no_name_column' }

/** Parses and validates an import file. Rows with problems are reported by line number and never imported. */
export function parseClientImport(text: string): ParsedImport {
  const empty = { rows: [], issues: [], duplicatesInFile: [], total: 0 }
  if (text.length > MAX_IMPORT_BYTES) return { ...empty, error: 'too_large' }
  const grid = parseCsvRows(text)
  if (grid.length < 2) return { ...empty, error: 'empty' }
  const cols = grid[0].map((h) => ALIASES.get(norm(h)) ?? null)
  if (!cols.includes('name')) return { ...empty, error: 'no_name_column' }
  const body = grid.slice(1)
  if (body.length > MAX_IMPORT_ROWS) return { ...empty, total: body.length, error: 'too_many_rows' }
  const rows: ImportRow[] = [], issues: ImportIssue[] = [], duplicatesInFile: ImportIssue[] = []
  const seen = new Map<string, number>()
  body.forEach((cells, idx) => {
    const line = idx + 2
    const rec: Partial<Record<Col, string>> = {}
    cols.forEach((c, j) => { if (c && rec[c] === undefined) rec[c] = (cells[j] ?? '').trim() })
    const kind = KIND[norm(rec.kind ?? '')] ?? (rec.kind ? 'bad' : 'individual')
    const life = LIFE[norm(rec.lifecycle ?? '')] ?? (rec.lifecycle ? 'bad' : 'customer')
    const base = parseClientInput((k) => (k === 'status' ? 'active' : rec[k as Col] ?? ''))
    if (!base.ok) { issues.push({ line, problem: base.error }); return }
    const crm = parseClientCrm((k) => (k === 'kind' ? kind : k === 'lifecycle' ? life : k === 'owner_id' || k === 'branch_id' ? '' : rec[k as Col] ?? ''))
    if (!crm.ok) { issues.push({ line, problem: crm.error }); return }
    const keys = [base.value.email ? `e:${base.value.email.toLowerCase()}` : null, crm.value.tax_id ? `t:${crm.value.tax_id.replace(/[^0-9A-Za-z]/g, '').toUpperCase()}` : null,
      `n:${norm(base.value.name ?? "")}`].filter(Boolean) as string[]
    const twin = keys.map((k) => seen.get(k)).find((x) => x !== undefined)
    if (twin !== undefined) { duplicatesInFile.push({ line, problem: `same_as_line_${twin}` }); return }
    for (const k of keys) seen.set(k, line)
    rows.push({ line, client: base.value, crm: crm.value })
  })
  return { rows, issues, duplicatesInFile, total: body.length }
}
