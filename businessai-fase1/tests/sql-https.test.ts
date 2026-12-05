import { describe, expect, it } from 'vitest'
import { endpoint, parseArgs, parseRecord, render, rowsOf, run, singleQuery, wrap } from '../scripts/production/sql-https.mjs'

describe('sql-https.mjs (read-only Production SQL over HTTPS)', () => {
  it('only targets the read-only endpoint of the pinned Production project', () => {
    expect(endpoint({})).toBe('https://api.supabase.com/v1/projects/rugqcumiuqrjbfwpuslm/database/query/read-only')
    expect(endpoint({ SQL_HTTPS_BASE: 'http://127.0.0.1:5555' })).toBe('http://127.0.0.1:5555/v1/projects/rugqcumiuqrjbfwpuslm/database/query/read-only')
    for (const b of ['https://example.com', 'http://localhost:5555', 'http://127.0.0.1:5555/x', 'https://api.supabase.com/']) expect(() => endpoint({ SQL_HTTPS_BASE: b })).toThrow()
  })
  it('sends one wrapped SELECT: the trailing semicolon and comments are removed', () => {
    expect(singleQuery('select 1;\n-- end\n\n')).toBe('select 1')
    expect(singleQuery("select 1 as x;        -- 0008: false\n")).toBe('select 1 as x')
    expect(singleQuery("select '--;' as x")).toBe("select '--;' as x")
    const w: string = wrap('with a as (select 1 as x) select * from a order by 1;')
    expect(w.startsWith('select (select string_agg(k')).toBe(true)
    expect(w).toContain('from (\nwith a as (select 1 as x) select * from a order by 1\n) q')
    expect(() => singleQuery('  ;\n-- nothing')).toThrow()
  })
  it('parses Postgres record text exactly as psql -A prints the fields', () => {
    expect(parseRecord('(1,t,,abc)')).toEqual(['1', 't', '', 'abc'])
    expect(parseRecord('("a,b","say ""hi""","{x,y}","",f)')).toEqual(['a,b', 'say "hi"', '{x,y}', '', 'f'])
    expect(parseRecord('("back\\\\slash")')).toEqual(['back\\slash'])
    expect(parseRecord('(0005_security_baseline)')).toEqual(['0005_security_baseline'])
    expect(() => parseRecord('1,2')).toThrow()
  })
  it('renders -tA (no header) and -A (header line) like psql', () => {
    const rows = rowsOf([{ ba_h: 'a|b', ba_r: '(1,t)' }, { ba_h: 'a|b', ba_r: '(2,)' }])
    expect(render(rows, false)).toBe('1|t\n2|')
    expect(render(rows, true)).toBe('a|b\n1|t\n2|')
    expect(rowsOf({ result: [] })).toEqual([])
    expect(() => rowsOf({ message: 'x' })).toThrow()
  })
  it('accepts only the psql flags inspect.sh / migrate.sh use', () => {
    expect(parseArgs(['-tA', '-c', 'select 1'])).toEqual({ headed: false, sql: 'select 1' })
    expect(() => parseArgs(['-tA', '-c', 'select 1', '--write'])).toThrow()
    expect(() => parseArgs(['-c', 'select 1'])).toThrow()
  })
  it('POSTs the wrapped query with the token as Bearer, and never puts the token in an error', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    const ok = async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(JSON.stringify([{ ba_h: 'one', ba_r: '(1)' }]), { status: 201 }) }
    expect(await run(['-A', '-c', 'select 1 as one'], { SUPABASE_ACCESS_TOKEN: 'sbp_secret_value' }, ok)).toBe('one\n1')
    expect(calls[0].init.method).toBe('POST')
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer sbp_secret_value')
    expect(JSON.parse(String(calls[0].init.body)).query).toContain('from (\nselect 1 as one\n) q')
    const denied = async () => new Response(JSON.stringify({ message: 'permission denied for table x' }), { status: 403 })
    await expect(run(['-tA', '-c', 'select 1'], { SUPABASE_ACCESS_TOKEN: 'sbp_secret_value' }, denied)).rejects.toThrow(/^HTTP 403: permission denied/)
    await run(['-tA', '-c', 'select 1'], { SUPABASE_ACCESS_TOKEN: 'sbp_secret_value' }, denied).catch((e: Error) => expect(e.message).not.toContain('sbp_secret_value'))
    // without a token nothing is added (a network proxy may inject it)
    await run(['-tA', '-c', 'select 1'], {}, ok)
    expect((calls[1].init.headers as Record<string, string>).authorization).toBeUndefined()
  })
})
