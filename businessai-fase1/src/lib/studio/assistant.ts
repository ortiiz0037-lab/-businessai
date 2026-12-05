/**
 * BusinessAI Assistant ↔ Document Studio contract.
 *
 * An assistant turns a user instruction into a DRAFT. It may read only the
 * data the user is already allowed to see (the same `studio_data` the editor
 * uses, which checks clients.view / documents.view / workforce.manage /
 * payables.view), and it may only:
 *   - choose a template and fill text and merge fields;
 *   - leave a "[falta: …]" marker where data is missing (never invent it);
 *   - create a draft (origin = 'assistant', logged as drafted_by_assistant).
 * It can never issue, send, archive or change an issued document: those
 * actions require the user to confirm them in the editor (studio_finalize
 * needs an explicit confirmation; e-mail is only prepared, never sent).
 *
 * Language model: the central BusinessAI Assistant (metered, permissioned,
 * confirmed) writes the body as SECTIONS (`body`: headings and paragraphs, with
 * merge fields such as {{client.name}} instead of figures). The composition is
 * still deterministic: `ruleAssistant` places those sections into the system
 * template, keeps the template's data blocks (lines, totals…), drops unknown
 * merge fields and runs the same checks (assertDraftIsSafe). Without `body`
 * (no provider configured, or the Studio form) it keeps the user's own words.
 */
import type { Locale } from '@/lib/i18n/app'
import { KINDS, parseContent, type DocContent, type Kind } from '@/lib/studio/model'
import { FIELDS, missingFields, type StudioData } from '@/lib/studio/merge'
import { systemTemplates } from '@/lib/studio/templates'

/** A section written by the language model: plain text, **bold** / __italic__ marks and {{merge.fields}}. */
export type BodySection = { type: 'heading' | 'paragraph'; text: string }
export const BODY_LIMITS = { sections: 40, chars: 2000 } as const
export type AssistantRequest = { instruction: string; kind?: Kind; locale: Locale; body?: BodySection[] }

const KNOWN_FIELDS = new Set(FIELDS.flatMap((g) => g.fields.map((f) => f.path)))

/**
 * Model-written sections → safe text (pure). Strips markup characters, caps sizes, and replaces any merge field
 * that does not exist with its plain words (an invented {{field}} must never look like real data).
 */
export function sanitizeBody(raw: unknown): BodySection[] {
  if (!Array.isArray(raw)) return []
  const out: BodySection[] = []
  for (const r of raw.slice(0, BODY_LIMITS.sections)) {
    if (!r || typeof r !== 'object') continue
    const type = (r as { type?: unknown }).type === 'heading' ? 'heading' : 'paragraph'
    const text = String((r as { text?: unknown }).text ?? '').replace(/[<>]/g, '').replace(/\{\{\s*([^{}]*?)\s*\}\}/g, (_, path: string) => (KNOWN_FIELDS.has(path.replace(/\?$/, '')) ? `{{${path}}}` : path.replace(/[._?]/g, ' ').trim())).trim().slice(0, type === 'heading' ? 200 : BODY_LIMITS.chars)
    if (text) out.push({ type, text })
  }
  return out
}

/** The merge fields the model may use, for its instructions (pure). */
export function mergeFieldList(): string {
  return FIELDS.map((g) => `${g.group.en}: ${g.fields.map((f) => `{{${f.path}}}`).join(', ')}`).join('; ')
}
export type AssistantDraft = { kind: Kind; title: string; content: DocContent; templateKey: string; missing: string[]; notes: string[] }
export interface DocumentAssistant { draft(req: AssistantRequest, data: StudioData): Promise<AssistantDraft> }

const KEYWORDS: [Kind, RegExp][] = [
  ['invoice', /\b(factura|invoice)\b/i], ['quote', /\b(cotizaci[oó]n|presupuesto para cliente|quote|estimate)\b/i], ['receipt', /\b(recibo|receipt)\b/i],
  ['work_order', /\b(orden de trabajo|work order)\b/i], ['purchase_order', /\b(orden de compra|purchase order|pedido)\b/i], ['contract', /\b(contrato|contract|agreement)\b/i],
  ['account_statement', /\b(estado de cuenta|account statement|statement)\b/i], ['certificate', /\b(certificado|certificate|constancia)\b/i],
  ['report', /\b(informe|reporte|report)\b/i], ['letter', /\b(carta|letter)\b/i],
]
/** The kind named first in the instruction ("carta … del contrato" is a letter). */
export function guessKind(instruction: string): Kind | null {
  let best: { kind: Kind; at: number } | null = null
  for (const [k, re] of KEYWORDS) { const m = re.exec(instruction); if (m && (!best || m.index < best.at)) best = { kind: k, at: m.index } }
  return best?.kind ?? null
}

/** Deterministic assistant: picks the template for the kind and keeps the user's words as the body. */
export const ruleAssistant: DocumentAssistant = {
  async draft(req, data) {
    const es = req.locale !== 'en'
    const kind = req.kind ?? guessKind(req.instruction) ?? 'letter'
    const tpl = systemTemplates(req.locale).find((t) => t.kind === kind)!
    const instruction = req.instruction.replace(/[<>]/g, '').trim().slice(0, 4000)
    const blocks = tpl.content.blocks.map((b) => ({ ...b }))
    // the model's sections, or else the user's own words, go into the first empty paragraph (or after the title);
    // the template's data blocks stay where they are; nothing is made up
    const i = blocks.findIndex((b) => b.type === 'paragraph' && (b.text === '' || /^Escriba aquí|^Write /.test(b.text)))
    const sections = sanitizeBody(req.body)
    const insert = sections.length
      ? sections.map((x) => (x.type === 'heading' ? { type: 'heading' as const, level: 2 as const, text: x.text } : { type: 'paragraph' as const, text: x.text, align: 'justify' as const }))
      : instruction ? [{ type: 'paragraph' as const, text: instruction, align: 'justify' as const }] : []
    if (insert.length) { if (i >= 0) blocks.splice(i, 1, ...insert); else blocks.splice(1, 0, ...insert) }
    const content = { v: 1 as const, blocks }
    const notes = [sections.length
      ? (es ? 'Borrador redactado por BusinessAI sobre la plantilla del sistema. Revíselo antes de emitirlo.' : 'Draft written by BusinessAI on the system template. Review it before issuing.')
      : (es ? 'Borrador creado a partir de su instrucción y de la plantilla del sistema. Revíselo antes de emitirlo.' : 'Draft created from your instruction and the system template. Review it before issuing.')]
    return { kind, title: `${tpl.name}${data.client?.name ? ` · ${data.client.name}` : ''}`.slice(0, 160), content, templateKey: tpl.key, missing: missingFields(blocks, data, req.locale), notes }
  },
}

/** What every assistant draft must satisfy before it is saved. */
export function assertDraftIsSafe(d: AssistantDraft): { ok: true } | { ok: false; error: string } {
  if (!(KINDS as readonly string[]).includes(d.kind)) return { ok: false, error: 'kind' }
  const parsed = parseContent(d.content)
  if (!parsed.ok) return { ok: false, error: parsed.error }
  // an assistant may not write amounts into documents that take them from the business document
  if (['invoice', 'quote', 'receipt', 'account_statement'].includes(d.kind)) {
    const text = JSON.stringify(parsed.content.blocks.filter((b) => b.type === 'heading' || b.type === 'paragraph' || b.type === 'table' || b.type === 'fields'))
    if (/[$€]\s?\d|\d[\d,.]*\s?(USD|EUR|dólares|dollars)/i.test(text)) return { ok: false, error: 'amounts_in_text' }
  }
  return { ok: true }
}
