import { describe, expect, it } from 'vitest'
import { assertDraftIsSafe, BODY_LIMITS, mergeFieldList, ruleAssistant, sanitizeBody } from '@/lib/studio/assistant'
import { TOOLS } from '@/lib/assistant/tools'

describe('model-written Studio sections', () => {
  it('keeps headings and paragraphs, formatting and known merge fields (also optional ones)', () => {
    expect(sanitizeBody([
      { type: 'heading', text: 'Bienvenida' },
      { type: 'paragraph', text: 'Estimado/a {{client.name}}: **gracias**. Correo: {{client.email?}}. Hoy: {{ today }}.' },
    ])).toEqual([
      { type: 'heading', text: 'Bienvenida' },
      { type: 'paragraph', text: 'Estimado/a {{client.name}}: **gracias**. Correo: {{client.email?}}. Hoy: {{today}}.' },
    ])
  })
  it('an invented merge field never survives as a field; markup characters are removed', () => {
    const [p] = sanitizeBody([{ type: 'paragraph', text: 'Color: {{client.favorite_color}} <script>x</script>' }])
    expect(p.text).toBe('Color: client favorite color scriptx/script')
    expect(p.text).not.toMatch(/\{\{|[<>]/)
  })
  it('drops junk, unknown types become paragraphs, sizes are capped', () => {
    const many = Array.from({ length: 60 }, () => ({ type: 'paragraph', text: 'x'.repeat(3000) }))
    const out = sanitizeBody([null, 7, { type: 'heading', text: '  ' }, { type: 'image', text: 'hola' }, ...many])
    expect(out[0]).toEqual({ type: 'paragraph', text: 'hola' })
    expect(out.length).toBeLessThanOrEqual(BODY_LIMITS.sections)
    expect(Math.max(...out.map((s) => s.text.length))).toBe(BODY_LIMITS.chars)
    expect(sanitizeBody('not an array')).toEqual([])
  })
  it('lists the real merge fields for the model', () => {
    const list = mergeFieldList()
    expect(list).toContain('{{client.name}}')
    expect(list).toContain('{{document.balance}}')
  })
})

describe('composition into the system template (deterministic)', () => {
  it('the sections replace the placeholder paragraph; the template keeps its other blocks', async () => {
    const plain = await ruleAssistant.draft({ instruction: 'Carta de bienvenida', kind: 'letter', locale: 'es' }, {})
    const ai = await ruleAssistant.draft({ instruction: 'Carta de bienvenida', kind: 'letter', locale: 'es',
      body: [{ type: 'heading', text: 'Bienvenida' }, { type: 'paragraph', text: 'Estimado/a {{client.name}}:' }, { type: 'paragraph', text: 'Gracias.' }] }, {})
    expect(ai.content.blocks.length).toBe(plain.content.blocks.length + 2)
    expect(ai.content.blocks).toContainEqual({ type: 'heading', level: 2, text: 'Bienvenida' })
    expect(JSON.stringify(ai.content.blocks)).not.toContain('Carta de bienvenida"')   // the summary is not pasted as body
    expect(ai.missing).toContain('client.name')                                         // no client bound: marked, never invented
    expect(ai.notes[0]).toMatch(/redactado por BusinessAI/)
    expect(assertDraftIsSafe(ai)).toEqual({ ok: true })
  })
  it('without sections it behaves exactly as before (the user\'s own words)', async () => {
    const d = await ruleAssistant.draft({ instruction: 'Gracias por su compra', kind: 'letter', locale: 'es', body: [] }, {})
    expect(JSON.stringify(d.content.blocks)).toContain('Gracias por su compra')
    expect(d.notes[0]).toMatch(/a partir de su instrucción/)
  })
  it('amounts written by the model in an invoice are refused, also in headings', async () => {
    const d = await ruleAssistant.draft({ instruction: 'Factura', kind: 'invoice', locale: 'es', body: [{ type: 'heading', text: 'Total $1,200' }] }, {})
    expect(assertDraftIsSafe(d)).toEqual({ ok: false, error: 'amounts_in_text' })
  })
})

describe('propose_studio_draft accepts sections', () => {
  const tool = TOOLS.find((t) => t.name === 'propose_studio_draft')!
  it('schema: optional body of headings / paragraphs, limited', () => {
    const base = { kind: 'letter', title: 'Carta', instruction: 'Carta de bienvenida' }
    expect(tool.schema.safeParse({ ...base, body: [{ type: 'heading', text: 'Hola' }] }).success).toBe(true)
    expect(tool.schema.safeParse(base).success).toBe(true)
    expect(tool.schema.safeParse({ ...base, body: [{ type: 'table', text: 'x' }] }).success).toBe(false)
    expect(tool.schema.safeParse({ ...base, body: Array.from({ length: BODY_LIMITS.sections + 1 }, () => ({ type: 'paragraph', text: 'x' })) }).success).toBe(false)
  })
  it('tells the model to use merge fields and never invent data', () => {
    expect(tool.description).toMatch(/merge fields/i)
    expect(tool.description).toContain('{{client.name}}')
    expect(tool.description).toMatch(/Never write names, dates, addresses or amounts you were not given/)
  })
})
