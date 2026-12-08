import { describe, expect, it } from 'vitest'
import { clientsCsv, MAX_IMPORT_ROWS, parseClientImport } from '@/lib/crm/client-csv'

describe('clients CSV', () => {
  it('exports with a BOM, localized headers and a formula guard, and imports its own export back', () => {
    const csv = clientsCsv([{ name: 'Ana Ríos', email: 'ana@x.pr', notes: '=HYPERLINK("x")', kind: 'company', lifecycle: 'lead' }], 'es')
    expect(csv.startsWith('﻿Nombre,Negocio,Correo')).toBe(true)
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`)
    const back = parseClientImport(csv)
    expect(back.error).toBeUndefined()
    expect(back.rows).toHaveLength(1)
    expect(back.rows[0].client).toMatchObject({ name: 'Ana Ríos', email: 'ana@x.pr' })
    expect(back.rows[0].crm).toMatchObject({ kind: 'company', lifecycle: 'lead', owner_id: null, branch_id: null })
    expect(clientsCsv([], 'en').startsWith('﻿Name,Business name,Email')).toBe(true)
  })

  it('accepts Spanish / English headers without accents and maps kinds and stages', () => {
    const r = parseClientImport('nombre,correo,telefono,tipo,etapa\nLuis,luis@x.pr,787-555-0101,empresa,prospecto\nMara,,,persona,ex cliente\n')
    expect(r.rows.map((x) => [x.client.name, x.crm.kind, x.crm.lifecycle])).toEqual([['Luis', 'company', 'prospect'], ['Mara', 'individual', 'former']])
  })

  it('reports invalid rows by line and never imports them', () => {
    const r = parseClientImport('Name,Email,Kind,Lifecycle\n,a@x.pr,,\nBad,not-an-email,,\nOk,,robot,\nOk2,,,someday\nGood,,,\n')
    expect(r.issues).toEqual([{ line: 2, problem: 'missing_name' }, { line: 3, problem: 'email' }, { line: 4, problem: 'kind' }, { line: 5, problem: 'lifecycle' }])
    expect(r.rows.map((x) => x.line)).toEqual([6])
  })

  it('finds duplicates inside the file by e-mail, tax id or name', () => {
    const r = parseClientImport('Name,Email,Tax ID\nA,a@x.pr,\nB,A@X.PR,\nC,,66-123\nD,,66123\n  a  ,,\nE,,\n')
    expect(r.duplicatesInFile).toEqual([{ line: 3, problem: 'same_as_line_2' }, { line: 5, problem: 'same_as_line_4' }, { line: 6, problem: 'same_as_line_2' }])
    expect(r.rows.map((x) => x.client.name)).toEqual(['A', 'C', 'E'])
  })

  it('refuses files without a name column, empty files and oversize files', () => {
    expect(parseClientImport('Email\na@x.pr\n').error).toBe('no_name_column')
    expect(parseClientImport('Name\n').error).toBe('empty')
    expect(parseClientImport('').error).toBe('empty')
    expect(parseClientImport('Name\n' + 'x\n'.repeat(MAX_IMPORT_ROWS + 1)).error).toBe('too_many_rows')
    expect(parseClientImport('x'.repeat(1_000_001)).error).toBe('too_large')
  })
})
