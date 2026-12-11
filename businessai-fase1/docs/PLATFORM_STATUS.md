# Estado verificable de BusinessAI por módulo

Fecha: 2026-12-07. Todo lo descrito está **en local, sin commit ni push**; nada se aplicó en Staging ni en
Production. **BusinessAI no está terminado**: este documento lo dice módulo por módulo, con la prueba que respalda
cada «Hecho» para que pueda verificarse.

Leyenda de estado:
- **Hecho** — implementado y verificado en este entorno con las pruebas indicadas (SQL contra PostgreSQL 16 local,
  E2E con navegador real contra la pila local: PostgREST + Next.js + base real con RLS).
- **Hecho (borrador)** — igual, pero depende de un borrador de base de datos (`supabase/migrations/0046–0053`, con
  `STAGING-GATE`) que aún no está aplicado en ningún entorno.
- **Dobles** — el código existe y se probó solo contra un doble local del proveedor; falta la cuenta real.
- **Bloqueado** — falta algo externo (se indica qué). **Decisión** — requiere al propietario o al contador.
- **No implementado** — fuera de lo construido hasta ahora.

Validación de lanzamiento (credenciales obligatorias / opcionales, pruebas de aceptación en Staging por módulo,
auditoría de simuladores y bloqueos reales): `docs/LAUNCH_VALIDATION.md`. Plan de Staging para 0046–0053:
`docs/STAGING_PLAN_0046_0053.md`.

## Resumen: implementado, probado, simulado, bloqueado

| Clase | Qué entra | Cómo se probó |
|---|---|---|
| **Implementado y probado contra la base real con RLS** | Plataforma (empresas, roles, permisos, aislamiento), clientes / CRM (incl. CSV), ventas y documentos, cobros, gastos y cuentas por pagar, banca por archivo, contabilidad (incl. costo de ventas del inventario, 0051), inventario, punto de venta propio, workforce y nómina (sin impuestos), Studio, asistente (lecturas y las acciones de borrador / escritura con confirmación, 0046–0049), programador y sus controles (0048 / 0050), avisos, registro de actividad, estado de integraciones, verificación en dos pasos (0052) | Arnés SQL completo + E2E con navegador real + unitarias |
| **Implementado, probado solo con un simulador local del proveedor** | Envío de correo (Resend), asistente con IA (Messages API), Plaid, OCR de recibos (Azure), POS externos (Square, Shopify, Clover, Lightspeed X); suscripciones con Stripe (checkout, portal y webhook probados con pruebas unitarias y firmas locales) | Dobles locales o pruebas unitarias que reproducen la API del proveedor; nunca se llamó al proveedor real |
| **Bloqueado por un servicio externo** | Los mismos del renglón anterior en real: faltan cuentas y claves (lista exacta en `/settings/integrations` y en cada fila de abajo) | — |
| **Decisión del propietario / contador** | Aplicar 0046–0052 en Staging / Production, activar el inventario contable y su cuenta de apertura, impuestos de nómina, hacer MFA obligatorio por rol, recordatorios automáticos por correo | — |
| **No implementado** | Ver las filas «No implementado» de cada módulo (p. ej. Toast / ATH Móvil / terminal de tarjetas, apps iOS / Android) | — |

Compatibilidad de los borradores: 0046 → 0052 se aplican en orden y se reaplican sin cambios; sus rollbacks se
ejecutan en orden inverso dejando el catálogo idéntico paso a paso, y un rollback fuera de orden (p. ej. 0048 con
0050 aplicado) se niega sin cambiar nada (arnés, escenarios 62 y 63).

Pruebas SQL: `supabase/tests/local/<n>_*.test.sql` (arnés `npm run test:db`). E2E: `e2e/<nombre>.auth.e2e.mjs`.
Unit: `tests/<nombre>.test.ts`.

## Plataforma

| Función | Estado | Evidencia |
|---|---|---|
| Registro, inicio de sesión, recuperación, plantillas de correo de Auth | Hecho (código) · Bloqueado para correo real: SMTP / dominio | unit `auth-*`, E2E `public` |
| Empresas, cambio de empresa activa, onboarding con datos reales | Hecho | SQL `126` §A, E2E `sweep` |
| Miembros, invitaciones, roles, suspensión, transferencia de propiedad | Hecho | SQL `78_team`, `73_permission_foundation` |
| Permisos por rol (matriz `role_permissions`) y alcance por sucursal | Hecho | SQL `73`, `126` §G (alcance por sucursal) |
| Aislamiento entre empresas en **todas** las tablas con `company_id`; nada legible sin sesión; RLS en todas las tablas | Hecho | SQL `126` §G (>120 tablas), `10_rls_business` |
| Superficie sin sesión: solo 14 funciones revisadas (quiosco, invitación, llamadas firmadas de banca / POS); llamadas basura no devuelven ni escriben nada; sin vistas con derechos del dueño | **Hecho (nuevo)** | SQL `132_security_surface`, escenario 58 (con y sin 0046–0048) |
| Módulos juntos (todos los borradores 0046–0051): inventario → contabilidad, campanita → programador → campanita, registro de actividad por permisos, pago normal de una factura vencida, aislamiento | **Hecho (nuevo)** | E2E `platform-integration` (17/0) |
| Avisos en la campanita: trabajo pendiente del usuario (facturas por aprobar con las reglas reales de aprobación, facturas vencidas, recordatorios fallidos, aprobaciones de inventario, solicitudes de personal, acciones del asistente, fallos del programador) | **Hecho (nuevo)** | unit `notifications-activity`, E2E `activity-notices` (18/0) |
| Registro central de actividad (`/settings/activity`): 16 tablas de auditoría + programador, filtrado por la RLS de cada módulo, solo lectura | **Hecho (nuevo)** | unit `notifications-activity`, E2E `activity-notices` |
| Programador (gastos recurrentes, seguimiento de cobros, alertas de comida, recordatorios automáticos opcionales) | **Hecho (borrador 0048, nuevo)** · activación = Decisión | SQL `131`, escenario 57, E2E `scheduler` (24/0), `docs/SCHEDULER.md` |
| Controles del programador (`/settings/automation`): pausar / reanudar cada tarea por empresa, «ejecutar ahora» con límite de 5 min y permiso de cada tarea, facturas vencidas marcadas automáticamente, historial con quién y cómo | **Hecho (borrador 0050, nuevo)** | SQL `134` (34/0), escenario 60, E2E `scheduler-controls` (18/0) |
| Estado de integraciones externas (`/settings/integrations`): qué variable falta, qué habilita y qué hace la app sin ella; solo presencia, nunca valores; «configurada» = no verificada | **Hecho (nuevo)** | unit `integrations-readiness` (5), E2E `scheduler-controls` |
| Verificación en dos pasos (TOTP): activar / desactivar en Mi cuenta, paso del código al entrar, y la base de datos niega datos de empresa a una sesión sin el código | **Hecho (borrador 0052)** · revisión de seguridad hecha: 6 vías corregidas (funciones de cuenta, autoservicio del empleado, sesiones antiguas) + política restrictiva en todas las tablas · opcional por usuario; obligatorio por rol y códigos de recuperación = **Decisión** | SQL `136` (37/0), escenario 63, unit `mfa` (4), E2E `mfa` (30/0), `docs/MFA.md` |
| Integraciones en producción nunca contra el sandbox del proveedor (Plaid, Square, Clover); el sandbox se muestra como tal fuera de producción | **Hecho (corregido en la validación)** | unit `banking`, `pos`, `integrations-readiness` |
| Plan de Staging 0046 → 0053 ensayado con el script real (una por ejecución, respaldo, rollback y restauración) | **Hecho (solo local)** · aplicar = **Decisión** | `scripts/staging/rehearse-0046-0053.sh` (83/0), `docs/STAGING_PLAN_0046_0053.md` |
| Funciones auxiliares (`invoice_paid`, `bill_status`, `inventory_on_hand`, `ledger_base_currency`, `payroll_run_published` + 7) responden solo dentro de los permisos de quien llama; a otra empresa, lo mismo que para un id inexistente | **Hecho (borrador 0053, corrección de seguridad)** | SQL `137` (53/0; sin 0053 fallan 21), escenario 64, todas las suites SQL y las 30 suites E2E con 0053 (30/30, 3,776/0, 2026-12-08) |
| Activación del programador: cron diario en `vercel.json` (Production), workflow manual de Staging, script de disparo; comparación del secreto por bytes (**corregido** un 500 con encabezado no ASCII) | **Hecho (preparado)** · activar = **Decisión** + `CRON_SECRET` | unit `cron-route`, `scheduler-trigger`; E2E `scheduler` (24/0); `docs/SCHEDULER.md` §4 |
| Recuperación de MFA por soporte (sin códigos de recuperación): procedimiento y script `scripts/ops/mfa-reset.mjs` (simulación por defecto, confirmación, registro de soporte) | **Hecho (local, doble de la API de administración de Auth)** · probar en Staging (M-9) | E2E `mfa` (30/0), unit `mfa-reset`, `docs/MFA.md` § «Recuperación» |
| Eliminación de cuenta (tiendas) | Hecho (solicitud) · Decisión / operador (completar con la clave de servicio) | SQL escenario 52 |

## Suscripciones (Stripe)

| Función | Estado | Evidencia |
|---|---|---|
| Planes Basic / Pro / Premium, catálogo de precios y funciones por plan | Hecho | unit `billing-catalog`, SQL `77_plan_features` |
| Checkout con prueba gratuita, portal del cliente | Hecho (código) | unit `billing-*` |
| Webhook idempotente (firma, eventos repetidos, orden), estados de la suscripción | Hecho (código) | unit `billing-webhook`, `billing-sync`, SQL `50_billing`, `76_billing_hardening` |
| Límites del plan (clientes, documentos, miembros incluidas invitaciones, empleados, sucursales) y avisos de uso | Hecho | SQL `60_usage`, `126` §E, unit `billing-usage` |
| Bloqueo de funciones según el estado (vencida, cancelada) | Hecho | SQL `76`, `77` |
| Stripe real (modo TEST / LIVE) | **Bloqueado**: precios creados en Stripe, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` y el endpoint del webhook registrado en el entorno real | — |

## Clientes y CRM

| Función | Estado | Evidencia |
|---|---|---|
| Clientes (crear, editar, archivar, restaurar, historial) | Hecho | SQL `79_crm`, E2E `crm` |
| Importar / exportar clientes por CSV (revisión sin guardar, duplicados omitidos, RLS y límite del plan) | **Hecho (nuevo)** | unit `client-csv` (5), E2E `clients-csv` (12/0) |
| Contactos, etiquetas, etapas, oportunidades, actividades, conversión, sucursales | Hecho | SQL `106_crm`, E2E `crm` |

## Ventas y documentos

| Función | Estado | Evidencia |
|---|---|---|
| Cotización → factura, ciclo de vida, anulación con motivo, numeración | Hecho | SQL `74_documents_lifecycle`, E2E `finance-flows` |
| Factura emitida con datos históricos (líneas, cliente y emisor congelados) | Hecho | SQL `126` §A |
| Document Studio (plantillas, marca, firmas, versiones, sucursales, finanzas) | Hecho | SQL `94`, `110`, `112`, `118`; E2E `studio*` |
| Envío de documentos por correo (pantalla y asistente) con historial y límite diario | Hecho (borrador 0047) · Bloqueado para envío real: `RESEND_API_KEY`, `EMAIL_FROM` con dominio verificado | SQL `130`, E2E `document-email` (18/0) con doble local de Resend |
| Catálogo (productos, variantes, códigos de barras, precios) | Hecho | SQL `114_catalog`, E2E `catalog` |

## Finanzas y contabilidad

| Función | Estado | Evidencia |
|---|---|---|
| Libro mayor, catálogo de cuentas, asientos, cierres de periodo, integridad | Hecho | SQL `84_ledger` |
| Estados financieros y presupuestos | Hecho | SQL `92_statements`, E2E `finance` |
| Cuentas por cobrar: saldos, antigüedad, pagos, promesas, recordatorios | Hecho | SQL `88_receivables`, E2E `finance-flows` |
| Recordatorios de cobro automáticos por correo | Hecho (borrador 0048, opcional por empresa, desactivado por defecto) | SQL `131`, E2E `scheduler` |
| Cuentas por pagar: suplidores, facturas, aprobación con límites, pagos, recurrentes | Hecho | SQL `86_payables`, E2E `finance-flows` |
| Gastos recurrentes generados sin intervención | Hecho (borrador 0048) | SQL `131`, E2E `scheduler` |
| Conciliación bancaria con estados importados (CSV) | Hecho | SQL `90_bank`, `101`, E2E `banking` |
| Conexión bancaria automática (Plaid) | Dobles · **Bloqueado**: cuenta Plaid (producción), `PLAID_*`, `BANK_SERVER_KEYS`, `BANK_TOKEN_KEYS` | SQL `120_banking`, E2E `banking` (doble Plaid) |
| Recibos con OCR | Dobles · **Bloqueado**: proveedor OCR (`OCR_PROVIDER`, `AZURE_DOCINTEL_*`) | E2E con doble OCR |
| Costo de ventas del inventario en el mayor (inventario perpetuo a costo promedio; desactivado por defecto; asiento de apertura contra la cuenta que elija el contador) | **Hecho (borrador 0051, nuevo)** · activarlo y la cuenta de apertura = **Decisión** del contador; FIFO no ofrecido | SQL `135` (35/0), escenario 61, E2E `inventory-ledger` (12/0), `docs/INVENTORY.md` §4 |

## Inventario y punto de venta

| Función | Estado | Evidencia |
|---|---|---|
| Inventario: existencias por sucursal / ubicación, compras, recepciones, transferencias, conteos, ajustes, reposición | Hecho | SQL `122_inventory`, E2E `inventory` |
| POS nativo: venta, cobro, cambio, devolución, anulación, turnos, arqueo, informes | Hecho | SQL `124_pos`, E2E `pos` |
| Escáner HID / cámara | Hecho en navegador simulado · Bloqueado: hardware físico | E2E `pos` |
| Integraciones Square, Clover, Shopify POS, Lightspeed X; CSV y puente local | Dobles · **Bloqueado**: cuentas de desarrollador y claves de cada proveedor | SQL `124`, unit `pos` |
| Lightspeed R, Toast, ATH Móvil Business API, terminal de tarjetas, recibo por correo / SMS, POS sin conexión, impresora térmica y cajón | **No implementado** | — |

## Workforce y nómina

| Función | Estado | Evidencia |
|---|---|---|
| Empleados, departamentos, horarios, ponche, quiosco, correcciones, licencias, cambios de turno, reglas laborales, RR. HH., acceso de empleados | Hecho | SQL `80`, `82`, `83`, `102`, `108`; E2E `workforce`, `employee-link` |
| Alertas de periodo de comida sin intervención | Hecho (borrador 0048) | SQL `131` |
| Nómina: cálculo, aprobación, asientos, pago, reversión | Hecho | SQL `104_payroll`, E2E `payroll` |
| Impuestos y retenciones de nómina | **Decisión** del contador (desactivados por diseño) | — |

## Asistente BusinessAI

| Función | Estado | Evidencia |
|---|---|---|
| 18 módulos de herramientas, 45 herramientas de lectura con permisos por módulo | Hecho | SQL `129`, E2E `assistant-reads`, unit `assistant-*` |
| Niveles 0–2 (consulta, recomendación, borradores: notas CRM, cartas, comprobantes, Studio) | Hecho | SQL `128`, E2E `assistant`, `assistant-s4` |
| Nivel 3 (escritura: cliente, catálogo, oportunidad) y 4 (emitir documento, enviar por correo) con tarjeta reforzada | Hecho (borradores 0046 + 0047) | SQL `130`, E2E `assistant-writes` (27/0) |
| Nivel 5: mover dinero, pagos, nóminas, roles, eliminar — **solo en pantalla**, la IA no puede | Hecho (no existe el tipo de acción; verificado) | E2E `assistant-writes` |
| Voz (pulsar para hablar y conversación con interrupción) | Hecho con micrófono simulado · Bloqueado: prueba en dispositivos reales | E2E `voice-conversation` (17/0) |
| Proveedor real de IA | **Bloqueado**: `ANTHROPIC_API_KEY`, `ASSISTANT_SERVER_KEYS` en Vercel; clave `stg1` de Staging pendiente de verificación del propietario | — |
| Acciones de escritura en inventario, workforce y cuentas por pagar (8 tipos: borradores y solicitudes con confirmación; aprobar / pagar sigue siendo solo en pantalla) | **Hecho (borrador 0049, nuevo)** | SQL `133`, escenario 59, E2E `assistant-operations` (28/0), `docs/ASSISTANT.md` |

## Entornos y entrega

| Elemento | Estado |
|---|---|
| Migraciones 0037–0045 en Staging; borradores 0046–0052 | **Decisión / autorización** del propietario |
| CI: 30 suites E2E en la matriz (nuevas: `assistant-operations`, `scheduler-controls`, `inventory-ledger`, `clients-csv`, `platform-integration`, `mfa`) | Hecho en el archivo; solo verificable en GitHub tras un push autorizado |
| Apps iOS / Android | No creadas (cuentas, equipos y autorización) |
| `npm audit fix` (solo desarrollo: `cross-spawn`, `minimatch`, cambia solo el lockfile) | **Decisión**; producción: 0 vulnerabilidades |
