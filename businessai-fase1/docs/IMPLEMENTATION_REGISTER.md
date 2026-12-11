# Registro de implementación — BusinessAI

Fecha: 2026-12-07. Rama `claude/businessai-platform-audit-vjjcoc` (PR #1). Todo lo de esta ronda está **en local,
sin commit ni push** (a la espera de autorización). Nada se ha aplicado en Staging ni en Production; ningún secreto
ni variable de entorno se ha cambiado. Clasificación de funciones de la plataforma completa: `docs/LAUNCH_READINESS.md` §1
(sigue vigente); este registro añade lo hecho en esta ronda y el estado de cada bloque.

**Estado por módulo y función, con la prueba que lo respalda: `docs/PLATFORM_STATUS.md`.**

Leyenda: **Hecho** = implementado y verificado con pruebas en este entorno · **Bloqueado** = falta algo externo
(se indica qué exactamente) · **Decisión** = requiere una decisión del propietario.

## 0d. Corrección de funciones auxiliares (0053), activación del programador y recuperación de MFA (la más reciente)

Fecha: 2026-12-08. Todo **en local, sin commit ni push**; nada aplicado en Staging ni en Production.
**BusinessAI no está listo para producción.**

| Bloque | Qué | Verificación |
|---|---|---|
| Fuga en funciones auxiliares (borrador 0053, seguridad) | `invoice_paid`, `bill_status`, `inventory_on_hand`, `ledger_base_currency`, `payroll_run_published` y 8 más (`SECURITY DEFINER`) devolvían datos reales a cualquier usuario autenticado que conociera el id, incluso de otra empresa. Ahora responden solo con el permiso de la tabla que leen (y sucursal en inventario); si no, igual que para un id inexistente. Triggers y servidor sin usuario conservan la respuesta real (`ba_private.helper_trusted`). Rollback con huella idéntica | SQL `137` 53/0 (54 con 0052); **sin 0053 fallan 21**; escenario 64; las 39 suites SQL dan lo mismo con y sin 0053 |
| Activación del programador | Cron diario en `vercel.json` (solo Production), workflow `staging-scheduler.yml` por etiqueta `staging:scheduler-pass` (programación comentada), `scripts/scheduler/trigger-pass.mjs` (rechaza hosts de Production si se le dice Staging; imprime solo recuentos). **Corregido:** un encabezado `Authorization` no ASCII de la misma longitud daba 500; ahora 401 (comparación por bytes) | unit `cron-route`, `scheduler-trigger`; E2E `scheduler` 24/0 |
| Recuperación de MFA | Procedimiento de soporte (sin códigos de recuperación ni segundo dispositivo) y `scripts/ops/mfa-reset.mjs`: simulación por defecto, confirmación con los últimos 6 caracteres del id, línea `SUPPORT-LOG`; no cierra sesiones abiertas | unit `mfa-reset`; E2E `mfa` 30/0 (doble local de la API de administración de Auth); `docs/MFA.md` |
| Plan de aceptación de Staging | Pruebas nuevas P-6, M-9, A-9, I-2, N-2, S-0, S-2, H-1…H-3; plan 0046 → 0053 | `docs/LAUNCH_VALIDATION.md`, `docs/STAGING_PLAN_0046_0053.md`; ensayo `rehearse-0046-0053.sh` 83/0 |
| Verificación final desde bases limpias | Las 30 suites E2E de CI, cada una en una base nueva con sus borradores **y 0053**; compilación de producción repetida | **E2E 30/30 suites, 3,776/0** (finance 85, finance-flows 97, studio 51, studio-branches 26, studio-finance 29, studio-advanced 28, catalog 35, assistant 84, assistant-s4 24, assistant-reads 35, banking 56, scheduler 24, mfa 30, inventory 72, pos 38, workforce 53, employee-link 24, payroll 41, crm 57, sweep 2,545, public 174, assistant-writes 27, document-email 18, voice-conversation 17, activity-notices 18, assistant-operations 29, scheduler-controls 18, inventory-ledger 12, clients-csv 12, platform-integration 17) · arnés SQL 831/0 · ensayo Staging 83/0 · unit 1,164/0 · tsc y `next build` sin errores · eslint 0 errores (7 avisos previos) |

Nota: la ejecución E2E se interrumpió una vez por un reinicio del contenedor (11/30 ya aprobadas); se relanzaron las
19 restantes desde bases nuevas. Ningún fallo; ningún cambio de código ni de pruebas fue necesario en esa tanda.

## 0c. Validación y preparación de lanzamiento

Plan completo y bloqueos: `docs/LAUNCH_VALIDATION.md`. Plan de Staging: `docs/STAGING_PLAN_0046_0053.md`.
**BusinessAI no está listo para producción.**

| Bloque | Qué | Verificación |
|---|---|---|
| Revisión de seguridad de MFA | Todas las políticas que no pasan por los helpers y todas las funciones `SECURITY DEFINER` ejecutables por `authenticated`, probadas con una sesión solo de contraseña. **Corregido (0052):** `transfer_ownership`, `leave_company`, `account_deletion_request` / `_cancel`, `create_company`, `accept_invitation`, `claim_employee_access` funcionaban sin el segundo factor; el autoservicio del empleado (`wf_is_self`, `employees.user_id`), `payables_role` y la propia solicitud de borrado eran visibles. Añadida una política RESTRICTIVA `ba_mfa_required` en cada tabla con `company_id` / `user_id`. Rollback ampliado (huella idéntica) | SQL `136` 37/0 (antes 21; los 6 casos nuevos fallaban antes de corregir) |
| MFA en la app | **Corregido:** una sesión abierta antes de activar MFA no se enviaba al paso del código (layout y `/login/mfa` consultan ahora los factores actuales); `/invite` y `/clock/link` llevan al paso del código ante `MFA_REQUIRED` | E2E `mfa` 24/0 (sesión antigua; funciones de cuenta por la API REST con token `aal1`), unit `mfa` 4 |
| Integraciones contra sandbox en producción | **Corregido:** con `APP_ENV=production` y sin `PLAID_ENV` / `SQUARE_ENV` (o mal escritos), banca y POS usaban el sandbox del proveedor (datos ficticios) y aparecían «configurados»; la URL de sandbox de Clover también se aceptaba. Ahora: «Configuración inválida» y nombra la variable. Fuera de producción el sandbox se muestra como «Sandbox del proveedor (datos de prueba)» | unit `banking`, `pos`, `integrations-readiness` |
| Plan de Staging 0046 → 0052 | Orden, precondiciones, respaldo, salidas esperadas, comprobaciones y recuperación. **Corregido:** 0048 sin la línea `STAGING-GATE` (promovido así se habría aplicado sin aprobación); `verify_after_migrations.sql` y `verify_0014a.sql` fallaban tras 0052 por su política restrictiva (ahora cuentan solo políticas permisivas / aceptan esa política exacta; valores esperados de Staging y Production sin cambios) | `scripts/staging/rehearse-0046-0052.sh` 75/0 con el `apply-migrations.sh` real; escenario 63 con 3 comprobaciones nuevas |
| Lanzamiento | Variables obligatorias / opcionales / solo pruebas, pruebas de aceptación por módulo (incluido el asistente) y auditoría de simuladores | `docs/LAUNCH_VALIDATION.md` |
| Verificación final desde bases limpias | Arnés SQL completo; las 30 suites E2E de CI, cada una en una base nueva con sus borradores; ensayo de Staging; unitarias, tipos, lint, compilación | SQL 807/0 · E2E 30 suites, 3,766/0 · ensayo Staging 75/0 · unit 1,159/0 · tsc y build sin errores · eslint 0 errores (7 avisos previos) |

## 0b. Consolidación

| Bloque | Qué | Verificación |
|---|---|---|
| Borradores 0046–0052 juntos | Se aplican en orden y se reaplican sin cambiar el catálogo; rollback en orden inverso con huella idéntica en cada paso. **Corregido:** los rollbacks de 0046, 0047 y 0048 se ejecutaban aunque un borrador posterior dependiera de ellos (dejaban la base rota); ahora se niegan sin cambiar nada | Escenario 62 (cadena, reaplicación, 3 rechazos fuera de orden, 6 rollbacks inversos, 8 suites con todo aplicado), escenario 63 (0052) |
| Asistente: permisos al confirmar | Los permisos de cada acción se comprobaban solo al **proponerla**; ahora se comprueban otra vez justo antes de ejecutarla (un rol reducido entre la propuesta y «Confirmar» ya no la ejecuta). Además siguen las comprobaciones de cada módulo | unit `assistant-actions` (+2), E2E `assistant-operations` (29/0, caso nuevo) |
| Módulos juntos | E2E nuevo con todos los borradores: inventario → costo de ventas, campanita → pasada automática → campanita, registro de actividad (y lo que ve un miembro), pago normal de una factura vencida, aislamiento | E2E `platform-integration` (17/0) |
| Registro de actividad | Las filas del programador enlazan a `/settings/automation` | E2E `platform-integration` |
| Verificación en dos pasos (borrador 0052) | Activar / desactivar en Mi cuenta, paso del código al entrar, 401 en la API sin código, y la **base de datos** niega datos de empresa a una sesión sin el código (contraseña robada usada contra la API = nada). Opcional por usuario | SQL `136` (21/0), escenario 63, unit `mfa` (3), E2E `mfa` (21/0); `docs/MFA.md` |
| Pila local | El sustituto de Supabase Auth implementa MFA (TOTP real, factores en `auth.mfa_factors`); el shim de pruebas añade `auth.jwt()` y `auth.mfa_factors` | Todas las suites |
| Documentación | `docs/PLATFORM_STATUS.md`: tabla «implementado / simulado / bloqueado / decisión» y filas nuevas; `docs/MFA.md` | — |
| Verificación final desde bases limpias | Arnés SQL completo; las 30 suites E2E de la matriz de CI, cada una en una base nueva con los borradores que CI le da; unitarias, tipos, lint, compilación | SQL 804/0 · E2E 30 suites, 3,763/0 · unit 1,156/0 · tsc y build sin errores · eslint 0 errores |

## 0a. Ronda 3

| Bloque | Qué | Verificación |
|---|---|---|
| Asistente: escrituras de operaciones (borrador 0049) | 8 tipos nuevos en inventario, workforce y cuentas por pagar, siempre como borrador / solicitud con confirmación y el permiso del usuario; aprobar, pagar, cerrar nómina o cambiar roles sigue siendo solo en pantalla | SQL `133`, escenario 59, E2E `assistant-operations` (28/0) |
| Programador: controles (borrador 0050) | `/settings/automation`: estado del servidor (solo presencia), pausar / reanudar por empresa con registro de quién, «ejecutar ahora» (límite de 5 min, bloqueo por empresa, permiso de cada tarea), nueva tarea de facturas vencidas (sin asientos ni correos), última pasada automática; rollback con huella idéntica | SQL `134` (34/0), escenario 60, E2E `scheduler-controls` (18/0), `scheduler` (20/0) |
| Contabilidad: costo de ventas del inventario (borrador 0051) | Inventario perpetuo a costo promedio, **desactivado por defecto**; lo activa en pantalla quien tiene `accounting.manage` + `accounting.post`, con confirmación y la cuenta de apertura que elija; ventas → costo de ventas, recepciones → mercancía recibida por facturar, ajustes → ajustes de inventario; conciliación libro vs. mayor en `/accounting/inventory`. No se inventa criterio fiscal; FIFO no se ofrece | SQL `135` (35/0), escenario 61, E2E `inventory-ledger` (12/0) |
| CRM: CSV de clientes | Exportar (RLS, protección contra fórmulas) e importar con revisión sin guardar, validación del formulario, duplicados omitidos y límite del plan | unit `client-csv` (5), E2E `clients-csv` (12/0) |
| Integraciones externas | `/settings/integrations`: por proveedor, qué variable falta, qué habilita y qué hace la app sin ella; nunca valores; 24 variables que se leían sin documentar añadidas a `.env.example` (una prueba lo exige) | unit `integrations-readiness` (5), E2E `scheduler-controls` |
| Corrección (arnés) | `ba_private.scheduler_job_on` (0050) quedaba ejecutable por los roles de la API; la barrida de seguridad de la suite `126` lo detectó. Se revoca y el autochequeo de 0050 ahora lo comprueba | Arnés completo: 770/0 |
| Ruido del programador sin 0048 | Avisos y registro de actividad omiten (5 min) las tablas opcionales ausentes en vez de registrar errores | unit `optional-tables` |

## 0. Ronda 2

| Bloque | Qué | Verificación |
|---|---|---|
| Programador (borrador 0048) | `/api/cron/run` con `CRON_SECRET`: gastos recurrentes → facturas pendientes de aprobación (nunca aprobadas ni pagadas), seguimiento de cobros, alertas de comida, recordatorios automáticos **opcionales** (desactivados por defecto; activarlos exige confirmación y `receivables.manage`), registro de pasadas; rollback que se niega con envío automático activo | SQL `131` (47/0), escenario 57, E2E `scheduler` (19/0), unit `scheduler` + `cron-route` (6/0); `docs/SCHEDULER.md` |
| Avisos en la campanita | Trabajo pendiente del usuario, calculado en cada carga desde datos reales y con su permiso: facturas por aprobar (con las reglas reales de `bill_approve`: límite del rol, prohibición de autoaprobación), facturas vencidas, recordatorios fallidos, aprobaciones de inventario, solicitudes de personal, acciones del asistente, fallos del programador | unit `notifications-activity`, E2E `activity-notices` (18/0) |
| Registro central de actividad | `/settings/activity`: 16 tablas de auditoría de los módulos + pasadas del programador, más reciente primero, filtro por módulo, paginación; la RLS de cada módulo decide qué ve cada rol; solo lectura (no muestra los detalles internos de cada evento) | unit `notifications-activity`, E2E `activity-notices` (dueño, miembro comparado tabla por tabla con lo que la RLS le devuelve, otra empresa, URL manipulada, nada escrito) |
| Seguridad sin sesión | Suite nueva `132`: las funciones `SECURITY DEFINER` ejecutables sin sesión son exactamente 14 revisadas; llamadas basura no devuelven ni escriben nada; sin vistas con derechos del dueño; ninguna otra conserva `EXECUTE` para `PUBLIC` | SQL `132`, escenario 58 (sin y con 0046–0048) |
| CI | Matriz con `scheduler` (aplica 0048) y `activity-notices`; scripts `test:e2e:scheduler`, `test:e2e:activity-notices` | YAML validado; la ejecución real requiere un push autorizado |
| Documentación | `docs/PLATFORM_STATUS.md` (estado verificable por módulo), `docs/SCHEDULER.md`, `CRON_SECRET` en `.env.example` y `docs/LAUNCH_RUNBOOK.md` | — |

### Errores encontrados y corregidos en la ronda 2

| # | Problema | Corrección |
|---|---|---|
| R-7 | El primer diseño del aviso «facturas por aprobar» contaba todas las pendientes visibles: a un rol con límite `-1` o a quien creó la factura le habría anunciado trabajo que `bill_approve` le rechaza | Se cuentan con las mismas reglas que `bill_approve` (`approvableBills`, probado en unit y E2E) |
| R-8 | La prueba `preview-supabase` fija las variables que lee la app; `CRON_SECRET` es nueva | Añadida a la lista esperada (la comparación con Vercel Preview la marcará como ausente, que es cierto) |
| R-9 | Arnés: la comprobación de rechazo del rollback 0048 usaba una base sin empresas | Usa la base de la suite 131 (con datos); el código no cambió |

## 1. Ronda 1

| Bloque | Qué | Verificación |
|---|---|---|
| Asistente · Fase 3 (nivel 3, escritura) | Editar cliente (solo campos cambiados), precio / nombre / descripción del catálogo, mover oportunidad de CRM; tarjeta ANTES / DESPUÉS; rechazo si el registro cambió después de la propuesta | Unit (`assistant-phase3`), SQL `130` (48), E2E `assistant-writes` |
| Asistente · Fase 4 (nivel 4, importante) | Emitir factura / cotización borrador y enviar por correo un documento emitido; tarjeta reforzada con revisión, casilla obligatoria, caducidad 10 min y huella del payload | SQL `130` (confirmación simple y huella incorrecta rechazadas y auditadas), E2E `assistant-writes` |
| Borrador de base de datos 0047 | Niveles write / important, `assistant_decide_strong`, `document_emails`, 5 tipos nuevos; rollback que se niega si ya hay datos de esos niveles | SQL `130`, escenario 56 del arnés (aplicar, reaplicar, rollback idéntico, rollback rechazado) |
| Correo de documentos (pantalla) | Panel en la factura / cotización emitida: destinatario, mensaje, casilla de revisión, idempotencia, historial; aviso si Resend no está configurado | E2E `document-email` con doble local de Resend (16/16), unit `resend` |
| Voz conversacional | Modo manos libres: escuchar → enviar → leer la respuesta → escuchar; interrupción por voz (con filtro de eco), por toque y Escape; fin automático y por «para»; nunca confirma por voz | Unit (`voice-conversation` 11, `voice` 10), E2E `voice-conversation` (17/17) con micrófono y voz simulados en la página |
| Seguridad | La IA sigue sin poder mover dinero, registrar o anular pagos, cerrar o pagar nóminas, cambiar roles ni eliminar datos (no existen esos tipos; nivel 5 = solo pantalla). Emitir una factura solo genera su propio asiento de cuenta por cobrar | E2E `assistant-writes`: pagos, nóminas, pagos a proveedores, miembros e invitaciones sin cambios; un único asiento nuevo, el de la factura emitida |

### Errores encontrados y corregidos en la ronda 1

| # | Problema | Corrección |
|---|---|---|
| R-1 | El cambio de cliente propuesto por el asistente fallaba siempre al confirmar (`invalid_payload`): en zod 4, `z.record(z.enum(...))` exige **todas** las claves y el payload lleva solo los campos cambiados. Las pruebas unitarias no lo vieron porque llamaban a `execute` sin validar | `z.partialRecord`; las pruebas unitarias ahora validan cada payload propuesto con el esquema real del ejecutor (las 5 acciones) |
| R-2 | La URL de Resend estaba fija, por lo que el envío real no podía probarse de extremo a extremo sin enviar correo de verdad | `RESEND_BASE_URL` aceptada **solo** si es `http://127.0.0.1` o `localhost` (la clave nunca puede ir a otro host); probado con 6 URL maliciosas |
| R-3 | `0047`: comparaciones con `jsonb_typeof` nulo dejaban pasar payloads inválidos; el evento `action_confirm_mismatch` violaba la restricción de eventos | `coalesce` / `is distinct from`; restricción ampliada en 0047 y restaurada en el rollback |
| R-4 | Comentarios de cabecera de la voz decían «solo pulsar para hablar» | Actualizados |
| R-5 | Sin 0047 (como en Staging hoy), cada carga del chat hacía primero una consulta que fallaba (400) por la columna `confirm_digest` y luego la repetía | Se recuerda la ausencia durante 5 minutos (tras aplicar 0047 en un servidor ya en marcha, la huella aparece como mucho 5 min después) |
| R-6 | El nuevo botón de conversación hizo ambiguo el selector del micrófono en la E2E `assistant` (ambos con `aria-pressed`) | `data-testid="assistant-mic"`; la aserción de la prueba no cambia |

## 2. Bloqueado (falta algo externo)

| Elemento | Qué falta exactamente | Quién |
|---|---|---|
| Asistente con proveedor real en Staging / Production | `ANTHROPIC_API_KEY` y `ASSISTANT_SERVER_KEYS` en Vercel (Preview / Production) | Propietario |
| Clave del asistente en Staging (`stg1`) | Resultado de la verificación desde el iPad de que los primeros 32 bytes coinciden (el valor guardado tiene 34 bytes, sobran `f2e2`). Ningún UPDATE sin autorización | Propietario |
| Fases 3 / 4 y correo de documentos en Staging | Aplicar `0046` y `0047` (en `supabase/migrations/` con `STAGING-GATE` desde E3) — y antes 0037–0045, pendientes de autorización | Propietario (autorización) |
| Envío real de correo | `RESEND_API_KEY` y `EMAIL_FROM` con dominio verificado (`mail.mybusinessai.site`: registros DNS y clave) | Propietario |
| Voz con hardware real | Prueba con micrófono y altavoz reales (Safari iPhone / iPad, Chrome); el filtro de eco solo está probado con voz simulada | Propietario (dispositivos) |
| Pruebas RLS contra Supabase (5 archivos, 51 pruebas omitidas) | Proyecto de pruebas con `SUPABASE_TEST_*` (URL y claves de usuarios de prueba) | Propietario |
| Stripe (planes y suscripciones) | Precios y webhook en modo TEST / LIVE en el entorno real | Propietario |
| Conexión bancaria automática (Plaid), integraciones POS reales (Square, Clover, Shopify, Lightspeed) | Cuentas de desarrollador y credenciales; hoy probadas solo con dobles | Propietario |
| Impresora térmica, cajón, escáneres físicos; apps iOS / Android | Hardware, cuentas de las tiendas y autorización | Propietario |

## 3. Requiere una decisión del propietario

| Decisión | Opciones / recomendación |
|---|---|
| Commit y push de esta ronda | Recomendado: un commit en la rama del PR #1 tras revisar este registro. No se hace sin autorización |
| Promover `0046` … `0053` de `supabase/drafts/` a `supabase/migrations/` (E3: preparado en local) | Recomendado después de aplicar 0037–0045 en Staging y validar allí; ambos tienen rollback probado |
| Vulnerabilidades solo de desarrollo | Revisado sin aplicar: `npm audit fix` cambiaría **solo `package-lock.json`**, dos dependencias transitivas de ESLint: `cross-spawn` 7.0.6 → 7.1.2 (avisos críticos que afectan a Windows) y `minimatch` 11.0.9 → 11.0.10 (baja). `package.json` no cambia; producción: 0 vulnerabilidades. Riesgo bajo (versiones de parche / menor). Recomendado en un commit aparte con `npm ci && npm run lint` |
| Activar el programador | Promover 0048, definir `CRON_SECRET` y `SUPABASE_SERVICE_ROLE_KEY`, y programar la llamada (Vercel Cron en `vercel.json` o pg_cron): pasos en `docs/SCHEDULER.md` §4. No se añadió `crons` a `vercel.json` porque cambia el despliegue |
| MFA (doble factor) | Implementado y revisado (borrador 0052, `docs/MFA.md`). Falta: aplicar 0052, decidir si es obligatorio para dueños / administradores y si se añaden códigos de recuperación o un segundo dispositivo |
| Costo de ventas del inventario e impuestos de nómina | Decisión del contador (método, cuentas, tablas de retención) |

## 4. Pruebas ejecutadas (este entorno)

### Ronda 2

| Prueba | Resultado |
|---|---|
| `tsc --noEmit` | Sin errores |
| ESLint | 0 errores, 7 avisos preexistentes |
| `vitest` (completo) | 1131 aprobadas, 51 omitidas (RLS contra Supabase real, ver §2) |
| `npm run test:db` (59 escenarios, incluidos 57 y 58 nuevos) | **737 aprobadas, 0 fallidas** (la primera ejecución dio 732 / 1: preparación del rechazo del rollback 0048 sobre una base sin empresas, R-9) |
| E2E `scheduler` (0048, doble local de Resend) | 19 / 0 (antes y después del cambio del layout) |
| E2E `activity-notices` | 18 / 0 (la primera dio 17 / 1 y destapó R-7) |
| Regresión tras el cambio del layout: E2E `finance`, `assistant-writes`, `document-email` | 85 / 0, 27 / 0, 18 / 0 (bases nuevas) |
| `next build` | Correcto |

### Ronda 1

| Prueba | Resultado |
|---|---|
| `tsc --noEmit` | Sin errores |
| ESLint | 0 errores, 7 avisos preexistentes |
| `vitest` (completo) | 1115 aprobadas, 51 omitidas (RLS contra Supabase real, ver §2) |
| `npm run test:db` (PostgreSQL 16 local, 57 escenarios incluido el 56) | **722 aprobadas, 0 fallidas** (la primera ejecución dio 721 / 1: el valor esperado de una aserción nueva del escenario 56 era 21 en vez de 20 — límite diario de 20 envíos —; corregido el valor, no el código) |
| E2E `assistant-writes` (pila local + 0046 / 0047) | 27 / 0 |
| E2E `document-email` (doble local de Resend) | 16 / 0 |
| E2E `voice-conversation` (micrófono y voz simulados) | 17 / 0 |
| Regresión sin 0046 / 0047 (como Staging): E2E `assistant`, `assistant-s4`, `assistant-reads` | 84 / 0, 24 / 0, 35 / 0 |
| `next build` | Correcto |
| `npm audit --omit=dev` | 0 vulnerabilidades |
