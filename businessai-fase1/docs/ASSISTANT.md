# Asistente BusinessAI (Entrega 8)

## Control de gasto de IA de la Preview (borrador 0054, exclusivo de Staging; prevalece sobre el texto de abajo)

En la Preview (`VERCEL_ENV=preview`, o `APP_ENV=staging` fuera de Vercel Production) **toda** llamada real a Anthropic
pasa por `src/lib/intelligence/spend-guard.ts`: **admisión decidida por la base de datos antes de cualquier
contacto con Anthropic** (`public.ai_spend_status`: modelo registrado y aprobado, controlador no detenido y presupuesto
para la llamada más pequeña posible; si no, se rechaza en el servidor sin enviar nada, ni siquiera el conteo de tokens,
y el rechazo queda registrado), conteo exacto de la entrada (`count_tokens`, gratuito, solo con un permiso de un solo
uso emitido por esa admisión: el adaptador no cuenta sin él), **reserva del peor caso** en la base de datos (`public.ai_spend_reserve`, fila bloqueada:
todas las instancias comparten el tope **US$4.50**, que un `CHECK` impide subir), envío con un ticket de un solo uso
(el adaptador rechaza cualquier envío sin él) y liquidación del coste real (`public.ai_spend_settle`). Rechazos
(presupuesto, modelo no aprobado, controlador detenido o no disponible) ⇒ no se envía nada y el usuario ve un mensaje
claro. Cada intento queda en `ba_private.ai_spend_calls` (empresa, usuario, turno, modelo, coste, tokens, resultado).
Sin la service role en la Preview el asistente queda cerrado (`spend_guard_unavailable`). En Production está apagado y
0054 no existe allí. Operación: `ba_private.ai_spend_allow_models(array[...])` (aprobar modelos; vacío al crear),
`public.ai_spend_status()` (estado), `ba_private.ai_spend_resume()` (reanudar tras una parada por coste > reserva).
Pruebas: `tests/spend-guard-server.test.ts`, `tests/spend-guard-db.test.ts`, `supabase/tests/local/138_ai_spend_guard.test.sql`,
`e2e/spend-guard.auth.e2e.mjs`, escenario 65 del arnés.

## Asistente global · Operaciones: inventario, Workforce y cuentas por pagar (borrador 0049; prevalece sobre el texto de abajo)

Estado: **en local, sin commit**. Depende de `supabase/migrations/0049_assistant_operations.sql` (STAGING-GATE) (requiere 0046 y 0047;
no está en `supabase/migrations/` ni en ningún script de Staging o Production). Rollback: `0049_rollback.sql`, que se
niega mientras existan acciones de estos tipos. La app ofrece cada herramienta **solo** si su tipo está habilitado en
la base de datos (`assistant_enabled_kinds()`), si el plan permite escrituras y si el usuario tiene el permiso.

| Herramienta | Tipo (nivel) | Permiso para proponer | Qué hace al Confirmar |
|---|---|---|---|
| `propose_purchase_order_draft` | `inventory_po_draft` (2 borrador) | inventory.operate | Orden de compra en **borrador** (`purchase_order_save`). Nunca la envía, aprueba ni recibe. |
| `propose_stock_adjustment` | `inventory_adjustment` (3) | inventory.operate | Ajuste por `inventory_adjust` (idempotente). Queda **pendiente de aprobación** si el usuario no aprueba inventario, igual que en pantalla. |
| `propose_reorder_settings` | `inventory_reorder_update` (3) | inventory.approve | Mínimo, máximo, punto y cantidad de reorden de un producto en una sucursal. |
| `propose_shift` | `workforce_shift_create` (3) | workforce.manage | Un turno programado (zona horaria de la empresa; rechaza solapes antes de proponer). Sin ponches ni pagos. |
| `propose_employee_update` | `workforce_employee_update` (3) | workforce.manage | Correo, teléfono, puesto, departamento. **Nunca** salario, tarifa, estado ni fechas. |
| `propose_bill_draft` | `payables_bill_draft` (2 borrador) | payables.create | Factura de suplidor en **borrador** (`bill_save_draft`, idempotente). Nunca se somete, aprueba ni paga. |
| `propose_vendor` (crear) | `payables_vendor_create` (3) | payables.create | Suplidor nuevo (rechaza nombre duplicado). Sin datos bancarios. |
| `propose_vendor` (editar) | `payables_vendor_update` (3) | payables.manage | Datos de contacto de un suplidor. Sin datos bancarios. |

`search_vendors` (lectura) devuelve suplidores activos y las categorías de gasto para las líneas de factura.
Cada ejecutor vuelve a leer el estado y devuelve `changed_meanwhile` si cambió desde la propuesta. Nivel 5 sigue
solo en pantalla: ningún tipo aprueba, paga, recibe mercancía, cierra nómina, cambia pagos o roles, ni elimina
(la migración lo comprueba y un test unitario verifica que el módulo no llama a esas funciones).

Pruebas: suite SQL `133_assistant_operations` (18 pruebas) y escenario 59 del arnés (aplica y reaplica, rollback
idéntico y su negativa, suites 130 y 132 con 0049); E2E con navegador `npm run test:e2e:assistant-operations`
(28 comprobaciones, borradores 0046 + 0047 + 0049), también en CI.

## Asistente global · Fases 3 y 4: escritura e importantes, correo de documentos y voz conversacional (prevalece sobre el texto de abajo)

Estado: **en local, sin commit**. Todo depende del borrador `supabase/migrations/0047_assistant_writes.sql` (STAGING-GATE)
(fuera de `supabase/migrations/`; no se ha aplicado en Staging ni en Production). Sin 0047 la app se comporta
exactamente como antes: `loadAccess` detecta la tabla `document_emails` (`features.assistantWrites`) y solo
entonces ofrece las cinco herramientas nuevas y el panel de correo.

**Borrador 0047** (rollback `supabase/rollback/0047_rollback.sql`, que se niega si ya hay acciones de nivel 3/4
o correos registrados):
- `assistant_propose` habilita `write` (exige `target`, `before` y `after`, distintos) e `important` (exige
  `review`, caduca en 10 min y guarda `confirm_digest = sha256(payload)`).
- `assistant_decide` ya no puede confirmar acciones importantes (`strong_confirmation_required`); solo
  `assistant_decide_strong(act, request_key, digest)` con la huella exacta de lo revisado. Una huella
  distinta no confirma nada y queda auditada como `action_confirm_mismatch`.
- Tabla `document_emails` (registro idempotente por clave; máx. 20 envíos por documento y día; RLS solo de
  lectura) con `document_email_start` / `document_email_finish`.
- Cinco tipos nuevos en `assistant_action_kinds`.

| Tipo | Nivel | Herramienta | Permisos | Ejecución (al confirmar) |
|---|---|---|---|---|
| `client_update` | 3 | `propose_client_update` | `clients.edit` | Solo los campos que cambian; rechazada (`changed_meanwhile`) si el cliente cambió después de la propuesta |
| `catalog_item_update` | 3 | `propose_catalog_item_update` | `catalog.manage` | `catalog_save` con la versión vista (`CATALOG_CONFLICT` → `changed_meanwhile`) |
| `crm_opportunity_move` | 3 | `propose_opportunity_move` | `crm.manage` | `crm_move_opportunity` con la versión vista; etapa perdida exige motivo |
| `document_issue` | 4 | `propose_document_issue` | `documents.view` + `documents.edit` | Borrador → emitido solo si total y `updated_at` siguen como se revisaron |
| `document_email` | 4 | `propose_document_email` | `documents.view` + `documents.edit` | Mismo envío que la pantalla; la clave de idempotencia es el id de la acción (nunca envía dos veces) |

Sigue siendo **nivel 5 (solo en pantalla, nunca desde el asistente)**: registrar o anular cobros y pagos,
transferir dinero, cerrar o pagar nóminas, cambiar roles y eliminar datos. El prompt lo dice cuando se
ofrecen herramientas de escritura y la base de datos no tiene esos tipos.

**Interfaz**: tarjeta con ANTES / DESPUÉS (nivel 3); tarjeta ámbar con la revisión (destinatario, asunto,
cliente, importes), cuenta atrás de 10 min, casilla «He revisado los datos» obligatoria y botón «Confirmar y
ejecutar» que envía la huella (nivel 4).

**Correo de documentos** (`src/lib/documents/email.ts`, `send-email.ts`, `src/components/document-email.tsx`):
en la página de una factura o cotización emitida, formulario con destinatario (el del cliente por defecto),
mensaje opcional, casilla de revisión y clave de idempotencia; historial de los últimos 10 envíos (indica si
vino del asistente). Sin `RESEND_API_KEY` / `EMAIL_FROM` explica que no está configurado y no muestra el
formulario. Un envío que quedó `pending` nunca se repite a ciegas (`email_state_unknown`). La E2E usa
`RESEND_BASE_URL`, que la app solo acepta si es `http://127.0.0.1` o `localhost` (la clave nunca puede ir a
otro host); en cualquier otro caso envía a `https://api.resend.com`.

**Voz conversacional (manos libres)** (`src/lib/voice/conversation.ts`, `useConversation` en
`src/components/assistant/voice.ts`): botón junto al micrófono. Escucha → envía lo oído → lee la respuesta →
vuelve a escuchar, con indicador visible. Interrupción: tocar el indicador, Escape, o hablar encima de la
respuesta (se ignora el eco de su propia voz). Termina sola tras dos escuchas sin voz o 2 min sin actividad,
o al decir «para»; libera el micrófono. **Nunca confirma por voz**: un «sí / confirma / hazlo» con una tarjeta
abierta no se envía y se avisa de que se confirma tocando en pantalla. Requiere el consentimiento de voz.
Sin audio hacia BusinessAI: solo texto.

**Pruebas**: `tests/assistant-phase3.test.ts` (12; cada payload propuesto se valida con el esquema real del
ejecutor), `tests/assistant.test.ts`, `tests/assistant-actions.test.ts` (11 tipos), `tests/resend.test.ts`,
`tests/voice.test.ts`, `tests/voice-conversation.test.ts`; SQL `130_assistant_writes` (48 aserciones) y
escenario 56 del arnés; E2E (pila local + borradores 0046/0047): `npm run test:e2e:assistant-writes`,
`test:e2e:document-email` (doble local de Resend) y `test:e2e:voice-conversation` (micrófono y voz
simulados en la página).

**Pendiente de verificar fuera de este entorno**: envío real con Resend (clave y dominio del propietario) y
la voz con micrófono y altavoz reales (Safari iPhone/iPad y Chrome), en particular el filtro de eco.

## Asistente global · Fase 1: registro central de módulos y acciones (prevalece sobre el texto de abajo)

Arquitectura aprobada por el propietario como base definitiva del asistente global (texto y voz, todos
los módulos; Studio es una herramienta más del mismo motor). Estado: **Fase 1 en el PR (commit 55050ff);
Fase 2 en local, sin commit**.

**Niveles** (aprobados):

| Nivel | Qué hace | Cómo se confirma | Estado |
|---|---|---|---|
| 0 Consultar | Lee con herramientas y los permisos del usuario | — | Implementado |
| 1 Recomendar | Explica y aconseja | — | Implementado |
| 2 Borrador | Propone un borrador (Studio, nota/tarea de CRM) | Confirmar en pantalla | Implementado (6 tipos) |
| 3 Escritura | Cambia datos del negocio | Confirmar con antes / después | Fase 3 — en local con el borrador 0047 (ver abajo); sin 0047 la base de datos lo rechaza |
| 4 Importante | Enviar correos y documentos, emitir facturas | Confirmación reforzada **solo tocando la pantalla** (destinatarios, importes, resumen), caduca en 10 min, auditada | Fase 4 — en local con el borrador 0047; sin 0047 la base de datos lo rechaza |
| 5 Solo en pantalla | Transferencias y movimientos de dinero, registrar cobros, cerrar nóminas, cambiar roles, eliminar datos | Nunca desde el asistente: `prepare_operation` solo abre la pantalla | No puede registrarse como acción (no existe ese nivel) |

**Código**:

| Archivo | Qué contiene |
|---|---|
| `src/lib/assistant/kit.ts` | Base común de las herramientas: permisos, contexto, `def`, ayudantes de datos tipados. |
| `src/lib/assistant/modules/<módulo>.ts` | Herramientas de cada módulo (dashboard, clients, sales, payables, finance, workforce, crm, catalog, branches, studio, core) y sus **acciones confirmadas**. |
| `src/lib/assistant/tools.ts` | Fachada: reúne las herramientas (29 en la Fase 1, 39 con la Fase 2) en un orden FIJO (parte del prompt y de su caché) y todas las acciones en `ACTIONS`. |
| `src/lib/assistant/actions.ts` | Contrato de una acción (`defineAction`: tipo, módulo, nivel, permisos, payload zod, `execute`) y el ejecutor genérico `runAction`. |
| `src/lib/assistant/service.ts` | Reclama la acción con la firma del servidor, ejecuta la registrada para su tipo, guarda el progreso firmado y la completa. Mismos códigos de error que antes (`unknown_kind`, `invalid_payload`, …). |
| `supabase/migrations/0046_assistant_action_kinds.sql` | **Borrador con `STAGING-GATE`** (Staging solo con `staging:migrate-0046`; Production: fase 3, `PHASE3_APPROVED=yes`, orden `0053 → 0046 … → 0052`). Tabla `assistant_action_kinds` (tipo, módulo, nivel, permisos); `assistant_propose` lee nivel y permisos de ella; `assistant_actions.kind` pasa a ser clave foránea; solo el nivel `draft` está habilitado. Rollback: `supabase/rollback/0046_rollback.sql`. |

Añadir una acción de un módulo = declararla con `defineAction` en su módulo, añadirla a `ACTIONS` y
registrarla en `assistant_action_kinds` (migración). `tests/assistant-actions.test.ts` exige que todo tipo
que una herramienta proponga esté registrado y que nivel, módulo y permisos coincidan con la base de datos.

Pruebas de la Fase 1: las 29 herramientas idénticas byte a byte (nombre, descripción, nivel, esquema
estricto y oferta para 40 combinaciones de permisos); `tests/assistant-actions.test.ts`; límites del
asistente ampliados a `kit.ts`, `actions.ts` y `modules/`; SQL `128_assistant_action_kinds` y escenario 54
del arnés local (aplicar / reaplicar 0046, suites del asistente y de la plataforma con 0046, rollback
idéntico a 0045 y rechazo del rollback si ya hay acciones de tipos posteriores).

## Asistente global · Fase 2: herramientas de lectura de seis módulos

Solo lectura (nivel 0). Ninguna herramienta nueva escribe; no hay acciones ni migraciones nuevas: cada
cifra sale de la **misma función de base de datos que usa la pantalla del módulo** (0010–0044, ya en el
esquema), con los permisos y el alcance por sucursal del usuario. El modelo nunca elige empresa ni usuario:
los esquemas son estrictos y la empresa / el usuario vienen de la sesión.

| Módulo | Herramienta | Nivel del router | Se ofrece con | Fuente |
|---|---|---|---|---|
| Inventario | `get_inventory_status` | P2 | `inventory.view` (valor del stock solo con `inventory.approve`) | `inventory_levels` + `inventory_replenishment_data` (todas las páginas), regla `suggest()` de /inventory/replenishment |
| Inventario | `list_stock_levels` | P1 | `inventory.view` | `inventory_levels` |
| Punto de venta | `get_pos_sales_report` | P2 | `pos.view` | `pos_report` (pantalla /pos/reports), máx. 400 días |
| Punto de venta | `list_pos_shifts` | P1 | `pos.view` | `pos_shifts` bajo RLS (sucursales del usuario) |
| Contabilidad | `get_balance_sheet` | P2 | `accounting.view` | `fs_balance_sheet` + `balanceTotals` (pantalla del balance general) |
| Contabilidad | `get_trial_balance` | P2 | `accounting.view` | `ledger_trial_balance` (todas las páginas) + `accounting_periods` |
| Nómina | `list_payroll_runs`, `get_payroll_run` | P2 | `payroll.view` **y** la función `payroll` del plan | `payroll_runs` / `payroll_lines` (totales guardados al preparar la nómina) |
| Equipo | `list_team_members` | P1 | `members.view` (invitaciones solo con `members.invite`) | `company_members` + `invitations` |
| Suscripción | `get_subscription_status` | P1 | `billing.view` | `company_billing_state`, `company_usage`, `company_feature` |

Cambios comunes: siete claves nuevas en `PERMISSION_KEYS` (`inventory.view`, `inventory.approve`,
`pos.view`, `payroll.view`, `members.view`, `members.invite`, `billing.view`); `Access.features.payroll`
(de `company_feature`); tipo de dato `quantity` (cantidades con hasta 3 decimales) en la verificación de
cifras; el router reconoce inventario, punto de venta, turnos, balance general / balanza (P2) y equipo,
usuarios, invitaciones y suscripción (P1); /inventory y /pos son áreas de pantalla. Las 10 herramientas
se añaden al final del registro: las 29 anteriores siguen idénticas byte a byte (caché del prompt).

Valor del inventario (definición oficial, decisión del propietario): Σ max(0, existencia) × costo
promedio, la de /inventory/reports. Las existencias negativas **no se restan**: se muestran aparte como
anomalía que requiere atención (posiciones, unidades y su importe a costo promedio, este último solo con
`inventory.approve`). Una sola función, `src/lib/inventory/valuation.ts` (`inventoryValuation`, aritmética
exacta en bigint y un único redondeo al centavo), la usan /inventory, /inventory/reports y
`get_inventory_status`; el aviso de las pantallas es `src/components/inventory/valuation.tsx`. Antes,
/inventory restaba las posiciones negativas y mostraba un valor distinto.

Resultados parciales: una búsqueda de `list_stock_levels` considera como máximo 100 productos (por código);
si coinciden más, la respuesta lleva `search_partial`, cuántos coinciden y cuántos se consideraron, y no
se marca como completa. `list_team_members` lista como máximo 50 personas y 50 invitaciones, pero los
totales son exactos (conteo de la base de datos) y, si hay más, la respuesta se marca como parcial.

Pruebas de la Fase 2: `tests/assistant-phase2.test.ts` (oferta por permiso y plan, esquemas estrictos,
cifras por módulo, lecturas truncadas que fallan, errores que nunca se convierten en ceros, ninguna
escritura y todas las consultas filtradas por la empresa de la sesión); SQL `129_assistant_reads` y
escenario 55 del arnés local (dueño, miembro de San Juan, miembro solo de Ponce, otra empresa y sin
sesión, por módulo); E2E `e2e/assistant-reads.auth.e2e.mjs` (`npm run test:e2e:assistant-reads`): cada
cifra de la respuesta verificada y igual a la función del módulo, permisos, aislamiento, inglés y ninguna
fila modificada.

## S9. Verificación de la plataforma (prevalece sobre el texto de abajo)

- **Sin proveedor no hay respuestas**: sin `ANTHROPIC_API_KEY` (y la clave de servidor `ASSISTANT_SERVER_KEYS`)
  el asistente queda cerrado y lo dice; no se simula ninguna respuesta (`src/lib/assistant/config.ts`, `copy.ts`).
- **Credenciales**: solo en el servidor; nunca en el navegador ni en los registros (prueba pública
  «no secret keys in the public HTML» en `e2e/public.e2e.mjs`).
- **Permisos, límites, consumo y confirmaciones**: verificados sobre la pila completa 0001–0045 con las
  suites 98 (motor: firmas del servidor, presupuestos, acciones idempotentes), 100 (insights),
  101 (resumen bancario con permisos) y 116 (propuestas de Studio que requieren confirmación) — todas en
  verde en el escenario 52. La suite 96 (etapa 0029) se ejecuta en su propio escenario: falla sobre la
  pila completa porque 0030 cerró `assistant_consume` a los usuarios (cambio intencional), no por un error.
- **Costos**: no se hizo ninguna llamada pagada al proveedor en S9. Modelos registrados actuales
  (`src/lib/intelligence/registry.ts`). El costo real depende del uso y del plan del proveedor.
- Estado: **implementado; pendiente de proveedor real** (clave de API).

Asistente central integrado en toda la plataforma: botón flotante en cada pantalla
de la aplicación, centro de conversaciones en `/assistant`, respuestas con datos
reales y autorizados, propuestas de borradores con confirmación explícita, voz
push-to-talk y auditoría. **No hay respuestas simuladas**: sin una clave de
proveedor configurada el asistente lo dice y no responde.

## S5. Edición de borradores de Document Studio

`read_studio_document` (`studio.view`) y `propose_studio_edit` (`studio.edit`, propuesta
`studio_edit` de la migración 0041): el asistente lee los bloques numerados y propone
cambios concretos de un **borrador**; se aplican solo al confirmar y sobre la versión
propuesta (un documento cambiado mientras tanto rechaza la edición). Detalle en
`docs/STUDIO.md` § S5. La configuración segura de la clave real y la prueba con una
sola llamada están en `docs/AI_PROVIDER_SETUP.md` (`scripts/assistant/smoke-real.mjs`).

## S4. Asistente como capacidad central (prevalece sobre el texto de abajo)

**Proveedor real.** El asistente usa la API de Anthropic con el SDK oficial
(`src/lib/intelligence/adapters/anthropic.ts`): streaming, **pensamiento adaptativo**
(`thinking: {type: 'adaptive'}`), herramientas estrictas (`strict: true`), caché
del prompt, reintento único, tiempo límite por llamada y errores tipados
(clave inválida, límite de uso, sobrecarga, red, cancelación). Sin
`ANTHROPIC_API_KEY` y una clave de servidor registrada **no responde** y lo dice:
no hay respuestas simuladas en el producto. El doble de pruebas solo se usa en las
pruebas locales (URL `http://127.0.0.1`, rechazada en producción, costo marcado
«test»). **No se ha llamado al proveedor real en esta entrega** (sin clave; sin
gasto): activarlo es poner la clave en el servidor (ver §1).

*Decisión documentada:* no se activa `eager_input_streaming`. Las entradas de las
herramientas son pequeñas (ids, filtros) y `strict: true` garantiza su forma; el
motor además las valida con zod. Se reevaluará si una herramienta recibe textos largos.

**Costos y límites** (sin cambios, de la Entrega 10): presupuesto mensual por plan
con alertas 50/80/100 %, límite por minuto, router por nivel P0–P3 con respaldo que
nunca baja de nivel, uso y costo por turno registrados también cuando falla.

**Herramientas nuevas** (cada una solo si el usuario tiene el permiso, con su sesión y RLS):

| Herramienta | Permiso | Qué hace |
|---|---|---|
| `search_catalog` | `catalog.view` | Busca en el catálogo (0039): código, nombre, unidad, precio, impuesto propio. |
| `list_branches` | miembro | Sucursales visibles, a cuáles pertenece el usuario y si el CRM está limitado por sucursal. |
| `get_receivables_aging` | `receivables.view` | Antigüedad por cliente desde `ar_aging` (totales sobre todas las facturas abiertas). |
| `get_recommendations` | cualquier área visible | **Reglas explícitas** sobre registros reales: facturas vencidas (alta si hay más de dos meses), promesas incumplidas o vencidas, gastos vencidos o de la próxima semana, banco sin conciliar, seguimientos del CRM vencidos, solicitudes de ausencia. Cada una trae el **porqué** (regla), sus cifras verificables, el siguiente paso y el enlace. Las áreas sin permiso no se evalúan y se listan en `not_authorized`. El modelo explica; no inventa recomendaciones. |
| `propose_collection_letter` | `studio.edit` + `documents.view` | **Propone** una carta de cobro (Studio) sobre una factura emitida. |
| `propose_payment_voucher` | `studio.edit` + `payables.view` | **Propone** un comprobante sobre un pago ya registrado de un gasto; si hay varios pagos, pregunta cuál. |
| `prepare_operation` (ampliada) | la de cada pantalla | Además: registrar pago a proveedor (`payables.pay`), crear o editar un artículo del catálogo (`catalog.manage`). Solo da el enlace: el usuario completa y confirma. |

**Confirmación obligatoria.** Las propuestas nuevas (migración **0040**) se crean solo
al pulsar *Confirmar*, con la misma función que usan las pantallas
(`src/lib/studio/finance-draft.ts`, compartida con «Comprobante de pago (Studio)» y
«Preparar carta de cobro»): borrador en Studio, nunca emitido ni enviado, sin pagos
ni asientos. Reintentos idempotentes (el borrador creado se reanuda, no se duplica).
Enviar documentos, registrar pagos, anular o modificar registros **no** los ejecuta el
asistente: prepara el enlace y la persona confirma en su pantalla.

**Contexto de pantalla, idioma y sucursales.** Reconoce `/catalog`, `/crm` y
`/payroll`; responde en el idioma de la interfaz; el prompt le prohíbe suponer datos
de sucursales o empresas que las herramientas no devolvieron.

**Voz.** Motor neutral (`src/lib/voice/engines.ts`): voz nativa del contenedor móvil
cuando existe (`window.BusinessAINative`, ver `docs/MOBILE.md`), si no la del
navegador. Pulsar para hablar, consentimiento previo, solo texto llega al servidor.

**Pruebas S4:** `116_assistant_finance.test.sql` (escenario 47), `tests/assistant-s4.test.ts`,
`tests/voice.test.ts`, `tests/mobile.test.ts` y `e2e/assistant-s4.auth.e2e.mjs`
(`npm run test:e2e:assistant-s4`: recomendaciones con porqué y cifras verificadas,
antigüedad igual a la base de datos, catálogo, sucursales, carta y comprobante solo
tras confirmar, sin pagos nuevos, miembro sin herramientas de gastos, pensamiento
adaptativo solicitado, inglés, iPhone). Benchmark local: todas las categorías al 100 %.

## 0. Cambios de la Entrega 10 (prevalecen sobre el texto de abajo)

- **Núcleo independiente del proveedor** (docs/INTELLIGENCE.md): contrato neutral, adaptador Anthropic con
  streaming, registro de modelos verificado, router con niveles P0–P3 y respaldo que nunca baja de nivel.
- **Escrituras internas firmadas por el servidor** (0030): inicio y fin de turno, uso, costo, auditoría y
  ejecución de acciones requieren una firma HMAC (`ASSISTANT_SERVER_KEYS` + clave registrada en la base de
  datos). Las funciones de 0029 que permitían falsificar auditoría, cuota, uso o historial ya no son
  ejecutables por usuarios. Sin service role. Cerrado por defecto.
- **Cifras verificadas**: el modelo cita cada cifra con `[[Tn.ruta]]` y el servidor la renderiza desde datos
  tipados; cifras escritas por el modelo se rechazan (una regeneración; si no, solo datos verificados).
- **A1 corregido**: el estado de resultados usa `incomeTotals()` (el impuesto sobre la renta es un gasto).
- **Totales completos en SQL** (sin sumas sobre páginas truncadas) y dinero en centavos enteros.
- **Turnos registrados** con proveedor, modelo, nivel, ruta, tokens por categoría, costo y latencia, también
  cuando el proveedor falla o el usuario detiene la respuesta.
- **Acciones idempotentes y reanudables**: confirmación con clave de solicitud, ejecución con arrendamiento
  (máx. 3 intentos), progreso guardado para no duplicar el borrador, botón Reintentar.
- **Presupuesto mensual en USD por plan (valores provisionales, no aprobados comercialmente)** con alertas 50/80/100 % y límite de ráfaga por empresa.
- **Streaming** con texto provisional, botón Detener, fuentes con fecha de los datos y modelo usado.
- **Voz**: aviso de privacidad y consentimiento antes del primer uso del micrófono.
- La interfaz usa `POST /api/assistant/stream`; la acción `assistantSend` de la Entrega 8 se retiró.

## 1. Estado y lo que requiere una clave externa

| Pieza | Estado |
|---|---|
| Migración `0029_assistant.sql` + rollback | Borrador local (STAGING-GATE). **No aplicada** en Staging ni en Producción. |
| Integración con el proveedor (SDK oficial `@anthropic-ai/sdk`) | Implementada y probada contra un **doble de prueba local** del Messages API. **No se ha llamado a ningún proveedor real** (no hay clave; no se ha generado gasto). |
| Para activarla de verdad | Definir en el **servidor** `ANTHROPIC_API_KEY` (y, si se desea, `ASSISTANT_MODEL`, `ASSISTANT_EFFORT`). Requiere una cuenta del proveedor con facturación: es un servicio de pago que **no se ha contratado**. Aplicar 0029 en el entorno correspondiente con su aprobación. |

Variables (solo servidor; nunca `NEXT_PUBLIC_*`):

| Variable | Uso |
|---|---|
| `ANTHROPIC_API_KEY` | Obligatoria para activar el asistente. Nunca se registra ni se devuelve al navegador. |
| `ASSISTANT_MODEL` | Opcional. Por defecto `claude-opus-5-5`. |
| `ASSISTANT_EFFORT` | Opcional: `low`, `medium` (defecto), `high`. |
| `ANTHROPIC_BASE_URL` | Opcional. Solo `https`; fuera de producción se acepta `http://127.0.0.1`/`localhost` (doble de pruebas). |
| `ASSISTANT_DISABLED=1` | Apaga el asistente sin quitar la clave. |

## 2. Arquitectura

```
Navegador (widget flotante / centro)          Servidor Next.js (acciones de servidor)                 PostgreSQL (RLS)
───────────────────────────────────────       ─────────────────────────────────────────────          ──────────────────────
AssistantChat ── assistantSend ─────────────▶ service.sendMessage                                     assistant_consume (límites, plan)
  texto / voz (texto final)                     ├─ zod: entrada                                       assistant_start_conversation
  ruta actual (contexto de pantalla)            ├─ límites + conversación propia ─────────────────▶  assistant_add_message
                                                ├─ loadAccess: has_permission ×14, company_feature    has_permission / company_feature
                                                ├─ toolsFor(access): solo herramientas permitidas
                                                ├─ engine.runTurn (bucle manual)
                                                │    provider.complete ──▶ LlmProvider (SDK oficial)
                                                │    tool_use → zod → tool.run(sesión del usuario) ─▶ tablas y funciones de cada módulo (RLS)
                                                │    tool_result envuelto como <untrusted_data>
                                                ├─ assistant_record_usage / assistant_log ──────────▶ assistant_usage / assistant_events
                                                └─ respuesta (texto, rastro de herramientas, acciones)
ActionCard ── assistantDecide ──────────────▶ service.decideAction ─────────────────────────────▶  assistant_decide_action (una vez)
                                                └─ createAssistantDraft (Document Studio) ───────▶  studio_save_document (origin=assistant)
                                                                                                       assistant_finish_action
```

Archivos:

| Archivo | Responsabilidad |
|---|---|
| `src/lib/assistant/config.ts` | Lectura de la configuración del servidor; estado público sin clave ni URL. |
| `src/lib/assistant/provider.ts` | Capa de proveedor independiente (`LlmProvider`); implementación con el SDK oficial; errores tipados → códigos cortos. |
| `src/lib/assistant/tools.ts` (+ `kit.ts`, `modules/`, `actions.ts`, ver Fase 1 arriba) | Registro de herramientas: esquemas zod → JSON Schema estricto, permisos y plan por herramienta, límites de filas, datos mínimos. |
| `src/lib/assistant/engine.ts` | Bucle manual: `end_turn`, `tool_use`, `pause_turn`, `max_tokens`, `refusal`, `model_context_window_exceeded`; límites de pasos y llamadas. |
| `src/lib/assistant/prompt.ts` | Prompt del sistema, contexto de pantalla, envoltura de datos no confiables, detección de inyección, saneado de la respuesta. |
| `src/lib/assistant/service.ts` | Orquestación con la sesión del usuario: límites, conversaciones, auditoría, acciones confirmadas. |
| `src/lib/studio/draft.ts` | Creación de borradores de Document Studio compartida (formulario de Studio y acciones del asistente: **sin lógica duplicada**). |
| `src/app/actions/assistant.ts` | Acciones de servidor (envoltorios finos). |
| `src/components/assistant/*` | Widget flotante, chat, centro de conversaciones, voz. |
| `supabase/migrations/0029_assistant.sql` | Conversaciones, mensajes, acciones, consumo, límites por plan, auditoría. |

**No se duplican datos ni lógica de negocio**: las herramientas leen las mismas tablas y funciones
que las pantallas (`ar_invoice_balances`, `budget_vs_actual`, `fs_income_statement`, `fs_balance_sheet`,
`buildReport` de asistencia…). La única escritura de negocio (un borrador de Document Studio) pasa por
`studio_save_document`, que vuelve a comprobar permisos y referencias.

## 3. Niveles de acción

| Nivel | Qué hace el asistente | Ejemplo |
|---|---|---|
| Consultar | Lee con herramientas, con los permisos del usuario. | «¿Qué facturas están vencidas?» |
| Recomendar | Explica y aconseja; etiqueta las recomendaciones. | «¿Qué debería cobrar primero?» |
| Preparar borrador | **Propone** (`propose_studio_draft`): se guarda como acción `proposed`; nada se crea hasta que el usuario pulsa **Confirmar**. | «Prepare una carta de cobro» |
| Ejecutar acción | No lo hace. `prepare_operation` devuelve el enlace a la pantalla donde el usuario completa y confirma. | «Registre un pago» |
| Emitir o enviar | No lo hace. Igual que el anterior (emitir factura, emitir documento de Studio). | «Envíe la factura» |

Confirmación (`assistant_decide_action`): solo el autor, una sola vez (fila bloqueada; una segunda
confirmación, otra persona o una propuesta caducada —30 min— se rechazan), con auditoría de cada paso.

## 4. Herramientas

| Herramienta | Permiso / plan | Fuente |
|---|---|---|
| `get_business_overview` | cualquiera de: receivables.view, documents.view, payments.view, payables.view, accounting.view (secciones sin permiso → `not_authorized`) | `ar_invoice_balances`, `documents`, `payments`, `bills`, `fs_balance_sheet` |
| `list_invoices` | receivables.view | `ar_invoice_balances` |
| `list_payments` | payments.view | `payments` (sin anulados) |
| `list_bills` | payables.view | `bills`, `vendors` |
| `get_budget_status` | accounting.view | `budgets`, `budget_vs_actual` |
| `search_clients`, `get_client` | clients.view (+ receivables.view / documents.view para saldos y documentos) | `clients`, `ar_invoice_balances`, `documents` |
| `list_documents` | documents.view | `documents` |
| `list_employees` | plan `employees` + gestionar o supervisar personal | `employees` (sin tarifas ni datos de pago) |
| `get_attendance_report` | plan `time_clock` + gestionar o supervisar | `buildReport` (reglas de la empresa) |
| `get_income_statement` | accounting.view | `fs_income_statement` |
| `get_bank_overview` | bank.view (saldo en libros solo con accounting.view) | `assistant_bank_summary` (0032) |
| `get_workforce_status` | plan `time_clock` + gestionar o supervisar (departamento o reportes directos) | `workforce_now`, solicitudes, `meal_alerts`, `wf_missing_punches` (0033); solo conteos |
| `list_studio_documents` | studio.view | `studio_documents` |
| `propose_studio_draft` | studio.edit | `assistant_propose_action` → tras confirmar, `studio_save_document` |
| `prepare_operation` | el permiso de la operación | solo devuelve un enlace |

Cada herramienta: se ofrece al modelo solo si el usuario puede usarla; se vuelve a comprobar al
ejecutarse (aunque el modelo la nombre); valida la entrada con zod (`strict`, sin campos extra: el
modelo **no puede** indicar empresa ni usuario); corre con la sesión del usuario (RLS); limita filas
(≤ 50) y devuelve los datos mínimos; sus errores se devuelven como códigos cortos (sin SQL ni trazas).

## 5. Seguridad

- **Aislamiento**: la empresa sale de la sesión; las herramientas no aceptan `company_id`; RLS en todas las
  tablas; conversaciones privadas del autor (ni el propietario las lee); `assistant.audit` ve la auditoría
  (qué herramientas, cuándo, resultado) **sin el texto**.
- **Sin SQL arbitrario ni secretos**: no hay herramienta de SQL; no se usa la clave de servicio; la clave del
  proveedor solo existe en el servidor y la E2E comprueba que no aparece en ningún paquete del navegador.
- **Inyección de instrucciones**: los resultados de herramientas van dentro de `<untrusted_data>` (el contenido
  no puede cerrar el delimitador); el texto que parece instrucciones se marca, se audita (`flagged`) y se avisa
  al modelo de que no lo siga; las acciones requieren confirmación humana en la interfaz (el modelo no puede
  confirmar); la respuesta se muestra como texto (sin HTML) y solo se enlazan rutas internas.
- **Abuso**: límites por plan (`assistant_limits`: consultas por usuario y empresa al día, tokens al mes) y
  ráfaga por minuto, contados de forma atómica; como máximo 8 llamadas al modelo y 12 herramientas por turno;
  4000 caracteres por mensaje; denegación por defecto sin suscripción activa.
- **Auditoría** (`assistant_events`, solo anexar): turnos, herramientas usadas o denegadas, límites, errores del
  proveedor, rechazos, contenido marcado, propuestas, confirmaciones, ejecuciones.

| Plan | Consultas/usuario/día | Consultas/empresa/día | Tokens/empresa/mes | Por minuto |
|---|---|---|---|---|
| basic | 30 | 100 | 2 000 000 | 6 |
| pro | 100 | 400 | 8 000 000 | 6 |
| premium | 300 | 1 500 | 30 000 000 | 6 |

## 6. Experiencia

- Botón flotante en todas las pantallas (`(app)/layout.tsx`); en iPhone, hoja a pantalla completa por encima
  de la barra inferior; en iPad y escritorio, panel en la esquina. Escape cierra.
- Centro `/assistant`: lista de conversaciones, renombrar, archivar / restaurar (nunca borrar), conversación
  completa con su rastro de datos consultados y acciones.
- Contexto de pantalla: la ruta actual (solo ruta interna) se envía y el prompt indica la pantalla y, si la hay,
  el registro abierto; el modelo debe consultarlo con una herramienta (que vuelve a comprobar permisos).
- Español e inglés (interfaz y respuestas).

## 7. Voz

- **Push-to-talk**: mantener pulsado el micrófono, o tocar para empezar y tocar para parar.
  `continuous = false`, parada forzada a los 30 s, el micrófono se libera al cerrar el panel.
  **Sin escucha continua ni palabra de activación.**
- El texto dictado se coloca en la caja y **no se envía solo**: el usuario lo revisa y pulsa Enviar.
- Selección de idioma (es-PR / en-US). Lectura en voz alta de las respuestas (desactivada por defecto).
- Se usa la Web Speech API del navegador: BusinessAI no recibe audio. Algunos navegadores (Chrome, Edge,
  Safari) envían el audio a su propio servicio de reconocimiento; si no está disponible, el botón no aparece.

## 8. Pruebas

| Prueba | Resultado |
|---|---|
| SQL `supabase/tests/local/96_assistant.test.sql` (plan y permisos, privacidad, solo anexar, confirmación única, caducidad, auditoría sin texto, límites, aislamiento, cascada) | 63 aserciones, 0 fallos |
| Concurrencia `97_assistant_race.sh` (doble confirmación simultánea, cuota en carrera) | 2/2 |
| Arnés de migraciones completo, con el escenario 35 (aplica/reaplica, cascada, verify_0014a, rollback con huella idéntica a 0028, rollback se niega con datos) | 413 pasan, 0 fallan |
| Unitarias `tests/assistant.test.ts` (configuración, esquemas estrictos, permisos por rol y plan, validación, inyección, bucle y razones de parada) | 26/26 (suite completa: 608 pasan) |
| E2E autenticada `e2e/assistant.auth.e2e.mjs` (sin clave; con el doble de pruebas: datos reales, contexto, permisos, propuesta → confirmación → borrador único, cancelación, repetición rechazada, inyección, aislamiento, límites, archivo, inglés, voz, iPhone/iPad, clave fuera del navegador) | 70/70 (tres ejecuciones consecutivas en verde) |

El **doble de pruebas** (`e2e/local-stack/llm-double.mjs`) es un servidor local que imita el formato del
Messages API con decisiones guionizadas. No es un modelo y no forma parte del producto: la aplicación solo lo
alcanza si una prueba fija `ANTHROPIC_BASE_URL` a `127.0.0.1`, lo que el código rechaza en producción.

Regresión de entregas anteriores en la misma rama: E2E pública 139/0 (incluye `/assistant`), Finanzas 85/0,
Document Studio 51/0, auditoría visual de Studio 76/0 (3 no comprobables, igual que antes), lint sin errores,
TypeScript sin errores, build de producción correcta.

Ejecución local:

```
npm run build && PSQL=… bash e2e/local-stack/db.sh
PGRST_BIN=… PG_SOCKET=… PG_PORT=… npm run test:e2e:assistant
```

Corrección encontrada por esta E2E: el gráfico de ingresos del panel formateaba las etiquetas del eje con
`Intl` compacto en el servidor y en el navegador, que dan textos distintos (aviso de hidratación #418 en la
consola). Ahora esas etiquetas se dibujan después de hidratar (`src/components/dashboard/revenue-chart.tsx`).

## 9. Limitaciones conocidas (actualizadas en la Entrega 10)

- No se ha probado con el proveedor real (requiere clave y facturación: no autorizado). La calidad de las
  respuestas reales y la aprobación de modelos por nivel no están medidas (benchmark pendiente).
- OpenAI y Google no están integrados: su documentación oficial no fue accesible desde el entorno.
- Activarlo requiere: aplicar 0029 y 0030, configurar `ANTHROPIC_API_KEY` y `ASSISTANT_SERVER_KEYS` en el
  servidor y registrar la clave en la base de datos (pasos del propietario, no realizados).
- La duración máxima real de funciones del plan de Vercel no está verificada (la ruta declara 60 s).
- Si el proceso del servidor muere a mitad de un turno, el uso de ese turno no se registra (el turno queda
  `abandoned` a los 10 minutos); con fallos del proveedor o cancelación sí se registra.
- El verificador garantiza el origen de cada cifra, no que la métrica o el período elegidos sean los adecuados.
- La única acción ejecutable sigue siendo el borrador de Document Studio.
