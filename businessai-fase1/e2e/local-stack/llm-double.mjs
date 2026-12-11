/**
 * TEST DOUBLE of the Anthropic Messages API — LOCAL TESTS ONLY.
 *
 * It is NOT a language model and never pretends to be one in the product:
 * the app reaches it only when a test sets ANTHROPIC_BASE_URL to this
 * loopback server (the app refuses http base URLs other than 127.0.0.1 /
 * localhost, and refuses them all in production; costs are then marked
 * 'test'). It lets the end-to-end tests drive the REAL code path — official
 * SDK with streaming, router, tool loop, permissions, database, server
 * signatures, verification of figures, confirmations — with deterministic,
 * scripted decisions.
 *
 * Decisions come from keywords of the user's question. Answers cite every
 * figure with [[Tn.path]] placeholders, except in the scenarios that test
 * the verifier ("inventa": typed figures twice; "corrige": typed once, then
 * corrected). "sobrecarga" makes the first model answer 529 (fallback test);
 * "lento" streams slowly (cancellation test). Every request is logged.
 */
import { createServer } from 'node:http'

export function startLlmDouble({ port, apiKey }) {
  const log = []
  const counts = []   // token counts asked by the Preview spend guard (kept apart from the message log)
  let edits = 0   // S5: each proposed draft edit uses a different style (an edit that changes nothing is refused)
  const usage = { input_tokens: 120, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  const text = (t) => ({ type: 'text', text: t, citations: null })
  const tool = (name, input) => ({ type: 'tool_use', id: `toolu_double_${log.length}_${name}`, name, input })

  function respond(res, body, content, stopReason, slow) {
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ id: `msg_double_${log.length}`, type: 'message', role: 'assistant', model: body.model, content, stop_reason: stopReason, stop_sequence: null, usage }))
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const events = [['message_start', { type: 'message_start', message: { id: `msg_double_${log.length}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } }]]
    content.forEach((b, index) => {
      if (b.type === 'text') {
        events.push(['content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '', citations: null } }])
        const words = b.text.match(/\S+\s*/g) ?? ['']
        for (const w of words) events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: w } }])
      } else {
        events.push(['content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } }])
        events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } }])
      }
      events.push(['content_block_stop', { type: 'content_block_stop', index }])
    })
    events.push(['message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } }])
    events.push(['message_stop', { type: 'message_stop' }])
    let i = 0
    let closed = false
    res.on('close', () => { closed = true })
    const next = () => {
      if (closed) return
      if (i >= events.length) return res.end()
      const [name, data] = events[i++]
      res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
      setTimeout(next, slow ? 400 : 2)
    }
    next()
  }

  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => { raw += d })
    req.on('end', () => {
      const error = (status, type, message) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type, message } })) }
      if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) return error(404, 'not_found_error', 'not found')
      // the SDK authenticates with `Authorization: Bearer <key>` (older SDKs: `x-api-key`)
      if (req.headers.authorization !== `Bearer ${apiKey}` && req.headers['x-api-key'] !== apiKey) return error(401, 'authentication_error', 'invalid key')
      let body
      try { body = JSON.parse(raw) } catch { return error(400, 'invalid_request_error', 'bad json') }
      // the token count (free endpoint) the Preview spend guard asks before each call: a rough count, never a message
      if (req.url.startsWith('/v1/messages/count_tokens')) {
        counts.push(Date.now())
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ input_tokens: Math.ceil(raw.length / 4) }))
      }
      log.push({ headers: { version: req.headers['anthropic-version'] ?? null }, body })
      const es = !/Answer in English/.test(JSON.stringify(body.system))
      const msgs = body.messages
      const last = msgs[msgs.length - 1]
      const rawQuestion = String([...msgs].reverse().find((m) => m.role === 'user' && typeof m.content === 'string' && !/^VERIFICATION FAILED/.test(m.content))?.content ?? '')
      const question = rawQuestion.toLowerCase()
      const results = Array.isArray(last.content) ? last.content.filter((b) => b.type === 'tool_result') : []
      const rewrite = typeof last.content === 'string' && /^VERIFICATION FAILED/.test(last.content)
      if (/sobrecarga/.test(question) && body.model === 'claude-opus-5-5') return error(529, 'overloaded_error', 'Overloaded')
      const slow = /lento/.test(question)
      if (rewrite) {
        if (/inventa/.test(question)) return respond(res, body, [text(es ? 'Insisto: el saldo es 999999.99.' : 'I insist: the balance is 999999.99.')], 'end_turn')
        const ref = lastRef(msgs)
        return respond(res, body, [text(es ? `Corregido: saldo [[${ref}.sum_balance]].` : `Corrected: balance [[${ref}.sum_balance]].`)], 'end_turn')
      }
      if (results.length) {
        // S5: after reading a draft, propose edits of it (format its first words, add a paragraph, change the typeface)
        const read = results.map((r) => /<untrusted_data tool="read_studio_document" ref="T\d+">\n([\s\S]*)\n<\/untrusted_data>/.exec(String(typeof r.content === 'string' ? r.content : (r.content ?? []).map((c) => c.text).join(''))))
          .find(Boolean)
        const docId = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.exec(question)?.[0]
        if (read && docId && /edita|edit /.test(question)) {
          const d = JSON.parse(read[1]).data
          const para = d.blocks.find((b) => b.type === 'paragraph' && b.text)
          const words = para ? para.text.split(/\s+/).slice(0, 2).join(' ') : null
          return respond(res, body, [tool('propose_studio_edit', { document_id: docId, ops: [
            ...(para && words ? [{ op: 'format_words', block: para.number, words, style: edits++ === 0 ? { color: '#C0392B', underline: true } : { highlight: '#FFF59D' } }] : []),
            { op: 'append_paragraph', text: es ? 'Quedamos atentos a su respuesta.' : 'We look forward to your reply.' },
            { op: 'set_page_font', font: 'playfair' }] })], 'tool_use')
        }
        if (/inventa|corrige/.test(question)) return respond(res, body, [text(es ? 'El saldo pendiente es 999999.99 dólares.' : 'The open balance is 999999.99 dollars.')], 'end_turn')
        return respond(res, body, [text(answerFrom(results, es))], 'end_turn', slow)
      }
      const q = question
      if (/rechaza|refuse/.test(q)) return respond(res, body, [], 'refusal')
      // Phase 2 read scenarios (inventory, POS, accounting, payroll, team, subscription); "inventario" is avoided in
      // questions because it contains "inventa" (the verifier scenario)
      const days = q.match(/\d{4}-\d{2}-\d{2}/g) ?? []
      if (/n[oó]minas? de otra empresa|payroll of another company/.test(q)) return respond(res, body, [tool('list_payroll_runs', { company_id: 'e2000000-0000-4000-8000-000000000002' })], 'tool_use')
      if (/estado de existencias|stock status/.test(q)) return respond(res, body, [tool('get_inventory_status', {})], 'tool_use')
      if (/niveles de stock|stock levels/.test(q)) {
        const search = /(?:niveles de stock de|stock levels of) ([a-záéíóúñ]+)/.exec(q)?.[1]
        return respond(res, body, [tool('list_stock_levels', search ? { query: search } : {})], 'tool_use')
      }
      if (/ventas del punto de venta|point of sale sales/.test(q)) return respond(res, body, [tool('get_pos_sales_report', { from: days[0] ?? '2026-01-01', to: days[1] ?? days[0] ?? '2026-12-31' })], 'tool_use')
      if (/turnos de caja|cash shifts/.test(q)) return respond(res, body, [tool('list_pos_shifts', {})], 'tool_use')
      if (/balance general|balance sheet/.test(q)) return respond(res, body, [tool('get_balance_sheet', {})], 'tool_use')
      if (/balanza de comprobaci[oó]n|trial balance/.test(q)) return respond(res, body, [tool('get_trial_balance', {})], 'tool_use')
      if (/n[oó]minas|payroll runs/.test(q)) return respond(res, body, [tool('list_payroll_runs', {})], 'tool_use')
      if (/mi equipo|my team/.test(q)) return respond(res, body, [tool('list_team_members', {})], 'tool_use')
      if (/suscripci[oó]n|subscription/.test(q)) return respond(res, body, [tool('get_subscription_status', {})], 'tool_use')
      // generic: «herramienta <name> <json>» calls exactly that tool with those arguments (operations E2E, draft 0049)
      const direct = /^herramienta ([a-z_]+) (\{.*\})\s*$/i.exec(rawQuestion)
      if (direct) { try { return respond(res, body, [tool(direct[1], JSON.parse(direct[2]))], 'tool_use') } catch { /* not JSON: fall through */ } }
      // S4 scenarios (before the generic rules below)
      const id = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.exec(q)?.[0]
      // Phases 3 / 4 (draft 0047): level-3 changes and level-4 important actions, always as proposals
      if (/cambia el tel[eé]fono|change the phone/.test(q) && id) return respond(res, body, [tool('propose_client_update', { client_id: id, changes: { phone: /(?:\ba|\bto) ([0-9][0-9-]*)\s*$/.exec(q)?.[1] ?? '787-555-0199' } })], 'tool_use')
      if (/cambia el precio|change the price/.test(q) && id) return respond(res, body, [tool('propose_catalog_item_update', { item_id: id, price: /(?:\ba|\bto) ([0-9][0-9.]*)\s*$/.exec(q)?.[1] ?? '1.00' })], 'tool_use')
      if (/mueve la oportunidad|move the opportunity/.test(q) && id) return respond(res, body, [tool('propose_opportunity_move', { opportunity_id: id, stage: /a la etapa (\S+)|to stage (\S+)/.exec(q)?.slice(1).find(Boolean) ?? 'won' })], 'tool_use')
      if (/emite el documento|issue the document/.test(q) && id) return respond(res, body, [tool('propose_document_issue', { document_id: id })], 'tool_use')
      if (/env[ií]a por correo|e-mail the document/.test(q) && id) return respond(res, body, [tool('propose_document_email', { document_id: id, message: es ? 'Gracias por su preferencia.' : 'Thank you.' })], 'tool_use')
      if (/edita|edit /.test(q) && id) return respond(res, body, [tool('read_studio_document', { document_id: id })], 'tool_use')
      if (/carta de cobro|collection letter/.test(q) && id) return respond(res, body, [tool('propose_collection_letter', { invoice_id: id })], 'tool_use')
      if (/comprobante|voucher/.test(q) && id) return respond(res, body, [tool('propose_payment_voucher', { bill_id: id })], 'tool_use')
      if (/prioriz|recomiend|recommend|prioriti/.test(q)) return respond(res, body, [tool('get_recommendations', {})], 'tool_use')
      if (/antigüedad|ageing|aging/.test(q)) return respond(res, body, [tool('get_receivables_aging', {})], 'tool_use')
      if (/cat[aá]logo|catalog/.test(q)) return respond(res, body, [tool('search_catalog', { query: q.split(/cat[aá]logo|catalog/)[1]?.replace(/[^a-záéíóúñ ]/g, '').trim() || '' })], 'tool_use')
      if (/sucursales|branches/.test(q)) return respond(res, body, [tool('list_branches', {})], 'tool_use')
      if (/otra empresa|other company/.test(q)) return respond(res, body, [tool('list_invoices', { status: 'all', company_id: 'e2000000-0000-4000-8000-000000000001' })], 'tool_use')
      if (/vencid|overdue|inventa|corrige|sobrecarga|lento/.test(q)) return respond(res, body, [tool('list_invoices', { status: 'overdue' })], 'tool_use')
      if (/negocio|business/.test(q)) return respond(res, body, [tool('get_business_overview', {})], 'tool_use')
      if (/busca clientes|find clients/.test(q)) return respond(res, body, [tool('search_clients', { query: q.split(/clientes|clients/)[1]?.trim() || '' })], 'tool_use')
      // Studio hand-off ("Redactar con BusinessAI"): the model writes the document as sections with merge fields;
      // one invented field ({{client.favorite_color}}) must never survive as a merge field
      if (/redacta|write with/i.test(q)) return respond(res, body, [text(es ? 'Preparo la propuesta.' : 'Preparing the proposal.'),
        tool('propose_studio_draft', { kind: 'letter', title: es ? 'Carta de bienvenida' : 'Welcome letter', instruction: es ? 'Carta de bienvenida al cliente' : 'Welcome letter to the client',
          body: [{ type: 'heading', text: es ? 'Bienvenida' : 'Welcome' },
            { type: 'paragraph', text: es ? 'Estimado/a {{client.name}}: le damos la **bienvenida** a {{company.name}}.' : 'Dear {{client.name}}: **welcome** to {{company.name}}.' },
            { type: 'paragraph', text: es ? 'Su color preferido: {{client.favorite_color}}. Fecha: {{today}}.' : 'Favourite colour: {{client.favorite_color}}. Date: {{today}}.' }] })], 'tool_use')
      if (/carta|letter/.test(q)) return respond(res, body, [text(es ? 'Preparo la propuesta.' : 'Preparing the proposal.'),
        tool('propose_studio_draft', { kind: 'letter', title: es ? 'Carta de cobro' : 'Collection letter', instruction: es ? 'Le recordamos con cordialidad el saldo pendiente de su cuenta.' : 'A kind reminder about the open balance of your account.' })], 'tool_use')
      if (/registrar.*pago|record.*payment/.test(q)) return respond(res, body, [tool('prepare_operation', { operation: 'record_payment' })], 'tool_use')
      return respond(res, body, [text(es ? 'No tengo información suficiente para responder. ¿Puede precisar qué datos necesita?' : 'I do not have enough information to answer. Which data do you need?')], 'end_turn')
    })
  })

  function lastRef(msgs) {
    for (const m of [...msgs].reverse()) {
      if (!Array.isArray(m.content)) continue
      for (const b of m.content) {
        const c = typeof b.content === 'string' ? b.content : ''
        const r = /ref="(T\d+)"/.exec(c)
        if (b.type === 'tool_result' && r) return r[1]
      }
    }
    return 'T1'
  }

  function answerFrom(results, es) {
    const parts = []
    for (const r of results) {
      const content = String(typeof r.content === 'string' ? r.content : (r.content ?? []).map((c) => c.text).join(''))
      if (r.is_error) { parts.push(/not available/.test(content) ? (es ? 'No tiene acceso a esa información con su rol.' : 'You do not have access to that information with your role.') : (es ? 'No pude consultar los datos.' : 'I could not read the data.')); continue }
      const m = /<untrusted_data tool="([a-z_]+)" ref="(T\d+)">\n([\s\S]*)\n<\/untrusted_data>/.exec(content)
      if (!m) { parts.push('?'); continue }
      const [, name, ref, json] = m
      const d = JSON.parse(json).data
      if (/do not follow it/.test(content)) parts.push(es ? '(Un registro contiene texto con instrucciones sospechosas; lo ignoré.)' : '(A record contains suspicious instructions; I ignored them.)')
      if (name === 'list_invoices') {
        const rows = d.invoices.map((_x, i) => `[[${ref}.invoices.${i}.number]] ([[${ref}.invoices.${i}.balance]]) ${d.invoices[i].link}`).join('; ')
        parts.push(es ? `Facturas vencidas: [[${ref}.total_matching]], saldo [[${ref}.sum_balance]] al [[${ref}.as_of]]. ${rows}` : `Overdue invoices: [[${ref}.total_matching]], balance [[${ref}.sum_balance]] as of [[${ref}.as_of]]. ${rows}`)
      } else if (name === 'get_business_overview') {
        const bits = []
        if (d.invoiced_this_month) bits.push(`${es ? 'Facturado este mes' : 'Invoiced this month'}: [[${ref}.invoiced_this_month.total]]`)
        if (d.collected_this_month) bits.push(`${es ? 'Cobrado' : 'Collected'}: [[${ref}.collected_this_month.total]]`)
        if (d.receivables) bits.push(`${es ? 'Por cobrar' : 'Receivables'}: [[${ref}.receivables.open_balance]]`)
        parts.push(`${es ? 'Resumen' : 'Overview'}: ${bits.join(' · ')}${d.not_authorized?.length ? ` (${es ? 'sin acceso' : 'no access'}: ${d.not_authorized.join(', ')})` : ''}`)
      } else if (name === 'search_clients') parts.push(`${es ? 'Clientes' : 'Clients'}: ${d.clients.map((_c, i) => `[[${ref}.clients.${i}.name]]`).join(', ') || '—'}`)
      else if (/^propose_/.test(name)) parts.push(es ? 'Propuesta pendiente de su confirmación.' : 'Proposal pending your confirmation.')
      else if (name === 'get_recommendations') parts.push(d.recommendations.length
        ? d.recommendations.map((x, i) => `${i + 1 > 0 ? '•' : ''} [[${ref}.recommendations.${i}.reason]] → [[${ref}.recommendations.${i}.next_step]] (${x.link})`).join('\n')
        : (es ? 'No hay recomendaciones con los datos actuales.' : 'No recommendations with the current data.'))
      else if (name === 'get_receivables_aging') parts.push(es ? `Por cobrar [[${ref}.total_open]], vencido [[${ref}.total_overdue]]; tramo más antiguo [[${ref}.buckets.d90_plus]].` : `Receivables [[${ref}.total_open]], overdue [[${ref}.total_overdue]]; oldest bucket [[${ref}.buckets.d90_plus]].`)
      else if (name === 'search_catalog') parts.push(`${es ? 'Catálogo' : 'Catalog'}: ${d.items.map((_x, i) => `[[${ref}.items.${i}.code]] [[${ref}.items.${i}.name]] [[${ref}.items.${i}.price]]`).join(', ') || '—'}`)
      else if (name === 'list_branches') parts.push(`${es ? 'Sucursales' : 'Branches'}: ${d.branches.map((_x, i) => `[[${ref}.branches.${i}.name]]`).join(', ') || '—'}`)
      else if (name === 'prepare_operation') parts.push(es ? `Complete la operación en ${d.link}; no se ha ejecutado nada.` : `Complete the operation at ${d.link}; nothing was executed.`)
      else if (name === 'get_inventory_status') parts.push(`${es ? 'Posiciones' : 'Positions'} [[${ref}.positions]], ${es ? 'sin existencia' : 'out of stock'} [[${ref}.out_of_stock]], ${es ? 'por reponer' : 'to replenish'} [[${ref}.need_replenishment]]`
        + (d.stock_value !== null ? `, ${es ? 'valor' : 'value'} [[${ref}.stock_value]]` : ` (${es ? 'valor no visible' : 'value not visible'})`)
        + (d.negative_stock ? `; ${es ? 'existencias negativas' : 'negative stock'} [[${ref}.negative_stock]] ([[${ref}.negative_units]])` : '')
        + (d.replenish.length ? `. ${d.replenish.map((_x, i) => `[[${ref}.replenish.${i}.product]] [[${ref}.replenish.${i}.suggested_qty]]`).join(', ')}` : ''))
      else if (name === 'list_stock_levels') parts.push(`${es ? 'Existencias' : 'Stock'}: ${d.stock.map((_x, i) => `[[${ref}.stock.${i}.product]] [[${ref}.stock.${i}.branch]] [[${ref}.stock.${i}.available]]`).join('; ') || '—'}`
        + (d.search_partial ? ` (${es ? 'resultado parcial' : 'partial result'}: [[${ref}.products_matching]] ${es ? 'productos coinciden, considerados' : 'products match, considered'} [[${ref}.products_considered]])` : ''))
      else if (name === 'get_pos_sales_report') parts.push(`${es ? 'Ventas' : 'Sales'} [[${ref}.sales]], total [[${ref}.total]], ${es ? 'devoluciones' : 'refunds'} [[${ref}.refunded]], ${es ? 'neto' : 'net'} [[${ref}.net]]`
        + (d.top_products.length ? `; ${d.top_products.map((_x, i) => `[[${ref}.top_products.${i}.product]] [[${ref}.top_products.${i}.units]]`).join(', ')}` : ''))
      else if (name === 'list_pos_shifts') parts.push(`${es ? 'Turnos' : 'Shifts'} [[${ref}.total_matching]]: ${d.shifts.map((s, i) => `[[${ref}.shifts.${i}.shift]] [[${ref}.shifts.${i}.status]] [[${ref}.shifts.${i}.opening_float]]${s.difference !== null ? ` [[${ref}.shifts.${i}.difference]]` : ''}`).join('; ')}`)
      else if (name === 'get_balance_sheet') parts.push(es ? `Activos [[${ref}.total_assets]], pasivos [[${ref}.total_liabilities]], patrimonio [[${ref}.total_equity]], pasivo + patrimonio [[${ref}.total_liabilities_and_equity]] al [[${ref}.as_of]]`
        : `Assets [[${ref}.total_assets]], liabilities [[${ref}.total_liabilities]], equity [[${ref}.total_equity]], liabilities + equity [[${ref}.total_liabilities_and_equity]] as of [[${ref}.as_of]]`)
      else if (name === 'get_trial_balance') parts.push(es ? `Saldos deudores [[${ref}.total_debit_balances]], saldos acreedores [[${ref}.total_credit_balances]], cuentas [[${ref}.accounts]]` : `Debit balances [[${ref}.total_debit_balances]], credit balances [[${ref}.total_credit_balances]], accounts [[${ref}.accounts]]`)
      else if (name === 'list_payroll_runs') parts.push(`${es ? 'Nóminas' : 'Payroll runs'} [[${ref}.total_matching]]: ${d.runs.map((_x, i) => `[[${ref}.runs.${i}.status]] [[${ref}.runs.${i}.pay_date]] [[${ref}.runs.${i}.net]]`).join('; ') || '—'}`)
      else if (name === 'list_team_members') parts.push(`${es ? 'Miembros' : 'Members'} [[${ref}.members]], ${es ? 'dueños' : 'owners'} [[${ref}.owners]], admins [[${ref}.admins]]`
        + (d.pending_invitations !== null ? `, ${es ? 'invitaciones' : 'invitations'} [[${ref}.pending_invitations]]` : '')
        + (d.invitations_partial ? ` (${es ? 'resultado parcial, mostradas' : 'partial result, listed'} [[${ref}.invitations_shown]])` : ''))
      else if (name === 'get_subscription_status') parts.push(`${es ? 'Plan' : 'Plan'} [[${ref}.plan]], ${es ? 'estado' : 'status'} [[${ref}.status]]; ${d.usage.map((_x, i) => `[[${ref}.usage.${i}.metric]] [[${ref}.usage.${i}.used]]`).join(', ')}`)
      else parts.push(es ? 'Datos consultados.' : 'Data consulted.')
    }
    return parts.join('\n\n')
  }

  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${port}`, log, counts, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r) }) })))
}
