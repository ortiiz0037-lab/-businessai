# Validación y preparación de lanzamiento

Estado: **BusinessAI no está listo para producción.** Este documento es el plan para validarlo en Staging: qué
credenciales hacen falta, qué probar en cada módulo, qué se comprobó que no simula nada y qué bloquea de verdad.
Nada de lo descrito aquí se ha ejecutado en Staging ni en Production.

Documentos relacionados: `docs/STAGING_PLAN_0046_0053.md` (migraciones), `docs/STAGING_VALIDATION_RUN.md` (recorrido y credenciales por grupo), `docs/SCHEDULER.md` §4 (activación del programador), `docs/MFA.md` (segundo factor),
`docs/STAGING_STATUS.md` (historial de Staging), `docs/PLATFORM_STATUS.md` (estado por módulo).

---

## 1. Variables y credenciales

Solo nombres; los valores nunca van al repositorio ni al chat. «Servidor» = variable de Vercel sin prefijo
`NEXT_PUBLIC_`. La pantalla **Configuración → Integraciones** muestra, para cada una, si está presente, si tiene un
formato válido y qué falta (nunca el valor).

### 1.1 Obligatorias para lanzar

| Variable / ajuste | Dónde | Para qué | Sin ella |
|---|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Vercel (pública) | Proyecto de Supabase del entorno | La app no arranca |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Vercel (pública) | Clave pública de Supabase | La app no arranca |
| `SUPABASE_SERVICE_ROLE_KEY` | Vercel (servidor) | Webhook de Stripe, programador, comprobación de prueba gratuita | Stripe no actualiza suscripciones; el programador no corre |
| `APP_ENV` | Vercel (servidor) | `staging` o `production`; decide qué claves se aceptan (Stripe TEST / LIVE, Plaid / Square producción) | Se trata como `production` (reglas más estrictas) |
| `NEXT_PUBLIC_APP_URL` | Vercel (pública) | URLs de retorno de Stripe y enlaces de invitación | Checkout y enlaces fallan |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Vercel (servidor) | Planes, cambios de plan, portal, webhook | No se puede comprar ni cambiar de plan |
| SMTP de Supabase Auth | Panel de Supabase (no es variable) | Confirmación de registro y recuperación de contraseña | Nadie puede confirmar su correo ni recuperar la contraseña |
| MFA TOTP habilitado | Panel de Supabase → Authentication → Multi-Factor | Segundo factor (0052) | No se puede activar MFA |
| Dominio propio | Vercel + DNS | URL pública estable | — |

### 1.2 Opcionales (la función queda apagada y lo dice; el resto de la app funciona)

| Grupo | Variables | Desbloquea | Sin ellas |
|---|---|---|---|
| Correo transaccional | `RESEND_API_KEY` (`re_…`), `EMAIL_FROM` | Envío de documentos, recordatorios de cobro, invitaciones por correo | Nada se envía ni se marca enviado; las invitaciones se comparten por enlace |
| Programador | `CRON_SECRET` (≥ 32 caracteres aleatorios, distinto por entorno) + `SUPABASE_SERVICE_ROLE_KEY`. Production: `vercel.json` ya trae el cron diario (Vercel lo llama con ese secreto). Staging: `staging-scheduler.yml` con la etiqueta `staging:scheduler-pass` en el PR (o «Run workflow» una vez fusionado) (Vercel no ejecuta crons en Preview) | Gastos recurrentes, seguimiento de cobros, facturas vencidas, alertas de comidas | La ruta responde 401 y no ejecuta nada; las tareas solo con «Ejecutar ahora» |
| Asistente | `ANTHROPIC_API_KEY`, `ASSISTANT_SERVER_KEYS` + registrar la clave con `assistant_set_server_key`; opcionales `ASSISTANT_MODEL`, `ASSISTANT_ROUTER`, `ASSISTANT_TURN_DEADLINE_MS`, `ASSISTANT_DISABLED` | Asistente central y voz | Se muestra como no disponible; no simula respuestas |
| Banca | `PLAID_CLIENT_ID`, `PLAID_SECRET`, `PLAID_ENV` (**`production` en producción**), `BANK_SERVER_KEYS`, `BANK_TOKEN_KEYS` + `bank_set_server_key`; opcionales `PLAID_WEBHOOK_URL`, `PLAID_COUNTRY_CODES`, `BANKING_DISABLED` | Conexión bancaria y movimientos | Importación de estados de cuenta por archivo (CSV / OFX) |
| OCR de recibos | `OCR_PROVIDER=azure`, `AZURE_DOCINTEL_ENDPOINT`, `AZURE_DOCINTEL_KEY` | Lectura automática de recibos | Se capturan a mano |
| POS (núcleo) | `POS_SERVER_KEYS`, `POS_TOKEN_KEYS` + `pos_set_server_key`; `POS_CRON_SECRET` (≥ 32), `POS_BRIDGE_ENABLED` | Integraciones POS externas, recuperación de eventos | La caja propia y la importación CSV funcionan igual |
| Square | `SQUARE_APPLICATION_ID`, `SQUARE_APPLICATION_SECRET`, `SQUARE_ENV` (**`production` en producción**), `SQUARE_WEBHOOK_SIGNATURE_KEY`, `SQUARE_WEBHOOK_URL` | Ventas de Square | — |
| Shopify / Clover / Lightspeed | `SHOPIFY_API_SECRET` · `CLOVER_WEBHOOK_AUTH_CODE` (+ `CLOVER_BASE_URL` solo para su sandbox fuera de producción) · `LIGHTSPEED_CLIENT_SECRET` | Ventas de cada proveedor | — |

### 1.3 Solo pruebas locales — deben estar **vacías** en Staging y Production

`ANTHROPIC_BASE_URL`, `RESEND_BASE_URL`, `PLAID_BASE_URL`, `SQUARE_BASE_URL`, `SHOPIFY_BASE_URL`, `LIGHTSPEED_BASE_URL`
(dobles en `http://127.0.0.1`), `RLS_TEST_PROJECT_REF`. La app rechaza una URL `http` en producción y la pantalla de
integraciones marca cualquier doble como «Doble de pruebas local».

### 1.4 Secretos de GitHub Actions (ya existentes; para los workflows de Staging / Production)

`STAGING_DB_URL`, `STAGING_BACKUP_PASSPHRASE`, `STAGING_SUPABASE_SERVICE_ROLE_KEY`, `STAGING_SUPABASE_CONFIG_READ_TOKEN`,
`STAGING_SUPABASE_CONFIG_WRITE_TOKEN`, `STAGING_RESEND_SMTP_KEY`, `STAGING_AUTH_TEST_EMAIL`, `STRIPE_TEST_SECRET_KEY`,
`VERCEL_TOKEN`, `VERCEL_DEPLOY_HOOK_URL`, `VERCEL_AUTOMATION_BYPASS_SECRET`, `PRODUCTION_DB_URL`,
`PRODUCTION_BACKUP_PASSPHRASE`. No se revisaron sus valores (no son visibles desde aquí).
**Nuevo (opcional):** `STAGING_CRON_SECRET` — el mismo valor que `CRON_SECRET` de la Preview de Staging; solo lo usa
`staging-scheduler.yml`.

---

## 2. Auditoría: funciones que podrían aparentar estar conectadas

Revisión del código de `src/` (no de la documentación):

| Punto | Resultado |
|---|---|
| URLs de dobles de prueba (`*_BASE_URL`) | Solo `http` a `127.0.0.1` / `localhost` / `[::1]`, nunca en `production`; credenciales en la URL rechazadas. Correo: solo loopback. La pantalla de integraciones los muestra como «Doble de pruebas local». ✔ |
| **Plaid / Square / Clover en producción** | **Defecto corregido:** sin `PLAID_ENV` / `SQUARE_ENV` (o mal escritos) la app usaba el **sandbox** del proveedor también con `APP_ENV=production` (bancos y ventas ficticios) y la integración aparecía como «configurada». Ahora en producción queda «Configuración inválida» y pide `PLAID_ENV` / `SQUARE_ENV`; la URL de sandbox de Clover se rechaza. Fuera de producción el sandbox se muestra como «Sandbox del proveedor (datos de prueba)». La pantalla de banca ya avisaba de «Entorno de PRUEBA». Pruebas: `banking.test.ts`, `pos.test.ts`, `integrations-readiness.test.ts`. |
| Stripe | Solo claves TEST fuera de producción y LIVE en producción (ya existente). ✔ |
| Asistente sin clave | «No configurado»; ninguna respuesta simulada (texto explícito en `copy.ts`). ✔ |
| Nómina | Impuestos y retenciones **no calculados**: desactivados hasta tener reglas verificadas; el recibo lo dice. No es un simulador, pero es una limitación real (§5). |
| Adaptadores POS (Square, Shopify, Clover, Lightspeed) | Implementados y verificados **solo contra dobles locales** (`verifiedWith: 'test_double'`). No hay datos ficticios en la app, pero ninguno se probó contra el proveedor real (§5). |
| Datos de demostración | Solo en `scripts/staging/demo-*.mjs` (workflow manual de Staging); la app no los usa. La portada muestra un documento ilustrativo marcado como decorativo. ✔ |
| Números fijos / aleatorios | `Math.random` solo para claves de idempotencia; ningún indicador del panel es fijo. ✔ |

---

## 3. Pruebas de aceptación en Staging

Para ejecutar en la Preview contra Staging, con 0046–0053 aplicadas (`docs/STAGING_PLAN_0046_0053.md`). Cada prueba:
**pasos → resultado esperado**. «Local» indica la suite automática que ya lo cubre en la pila local; en Staging se
repite con los servicios reales.

### 3.0 Protocolo de ejecución

**Antes de empezar** (todo debe cumplirse; si no, no se ejecuta la ronda):
1. Staging con 0046–0053 aplicadas y `staging:check` limpio; respaldo `expect_applied=51` guardado.
2. La Preview desplegada es el commit que se valida (anotar su SHA); variables de §1.1 presentes; §1.3 vacías
   (Configuración → Integraciones no muestra ningún «Doble de pruebas local»).
3. Cuentas de prueba (correos propios del equipo, nunca de clientes reales):

   | Cuenta | Empresa | Rol | Uso |
   |---|---|---|---|
   | QA-Dueño | A | owner | MFA activado en M-1; aprueba |
   | QA-Admin | A | admin | segundo aprobador; recuperación M-9 |
   | QA-Miembro | A | member | permisos limitados (P-6, A-5, H-2) |
   | QA-Sucursal | A | member con una sola sucursal | alcance por sucursal (I-2, H-2) |
   | QA-Empleado | A | member vinculado a un empleado | autoservicio (W-1, N-2) |
   | QA-Otra | B | owner | aislamiento (P-4, A-7, H-1) |

4. Datos: los crea el propio protocolo (no hay semilla en Staging). Anotar los ids que use H-1 (factura, factura de
   proveedor, sucursal, conciliación, corrida de nómina, cuenta contable) al crearlos en C-1 … N-1.

**Orden:** P → M (sin M-9) → C, D, $, R, B, K, I, V, W, N, F, T → A → S → H → M-9 → X. Una prueba fallida no
detiene la ronda salvo P-4, H-1 o M-3 (aislamiento / seguridad): esas detienen todo y se revierte según el plan.

**Evidencia por prueba:** ID, fecha y hora, cuenta, resultado (✔ / ✘ / bloqueada), captura o salida (sin secretos ni
correos completos), y para ✘ el paso exacto y lo observado. Se guarda fuera del repositorio; el resumen (solo IDs y
resultados) se añade a `docs/STAGING_STATUS.md`.

**Criterio de salida de la ronda:** todas las pruebas ✔ excepto las marcadas «— (solo real)» que dependan de una
credencial que el propietario decida no configurar todavía (se anotan como bloqueadas, no como superadas).

### Plataforma, cuenta y seguridad
| ID | Pasos | Resultado esperado | Local |
|---|---|---|---|
| P-1 | Registro con correo nuevo → enlace de confirmación | Llega el correo real (SMTP de Supabase); el enlace confirma y lleva a crear la empresa | `staging:auth-email` |
| P-2 | «¿Olvidaste tu contraseña?» → enlace → nueva contraseña | Correo real; tras cambiarla, sesión cerrada y acceso con la nueva | `staging:test` (enlaces) |
| P-3 | Invitar a un miembro (rol miembro) → aceptar desde otra cuenta | Entra solo a la empresa A con permisos de miembro | `sweep` |
| P-4 | Usuario de B intenta abrir URLs de documentos / clientes de A | 404 / sin datos; nunca datos de A | `sweep`, RLS de `staging:test` |
| P-5 | Miembro intenta Configuración → Equipo / Plan | Sin acceso a cambiar roles ni plan | `sweep` |
| P-6 | QA-Miembro recorre cada módulo del menú | Ve solo lo que su rol permite (sin Contabilidad, Banca, Nómina ni aprobaciones); las URL directas de esas pantallas no muestran datos | `sweep` |

### MFA (0052)
| ID | Pasos | Resultado esperado | Local |
|---|---|---|---|
| M-1 | Mi cuenta → activar con Google Authenticator / 1Password real | QR legible; un código erróneo se rechaza; el correcto lo activa | `mfa` |
| M-2 | Cerrar sesión → entrar con contraseña | Pide el código; sin él toda página lleva a `/login/mfa` y `/api/*` responde 401 | `mfa` |
| M-3 | Con la sesión solo de contraseña, llamar a la API REST de Supabase (`/rest/v1/clients`, `rpc/transfer_ownership`) | Lista vacía; `MFA_REQUIRED` | `mfa`, `136_mfa` |
| M-4 | Sesión abierta en otro navegador **antes** de activar MFA → recargar | Lleva al paso del código; tras el código funciona | `mfa` |
| M-5 | Invitación o enlace de empleado (`/invite`, `/clock/link`) con sesión sin código | Lleva al paso del código y vuelve a la invitación | unit `mfa.test.ts` |
| M-6 | Recuperar contraseña de un usuario con MFA | Tras la nueva contraseña, el inicio de sesión sigue pidiendo el código. **Comprobar** si Supabase exige `aal2` para cambiar la contraseña desde el enlace (si lo exige, documentar el procedimiento de soporte) | — (solo real) |
| M-7 | 6+ códigos erróneos seguidos | Supabase limita los intentos; la pantalla muestra «demasiados intentos» | — (solo real) |
| M-8 | Desactivar sin marcar la confirmación / con ella | Rechazado / desactivado; el siguiente inicio pide solo contraseña | `mfa` |
| M-9 | Simulacro de dispositivo perdido con QA-Admin (MFA activado): seguir `docs/MFA.md` § «Recuperación» con `scripts/ops/mfa-reset.mjs` contra Staging | Simulación lista 1 factor sin cambiar nada; aplicado: 0 factores, línea `SUPPORT-LOG`; QA-Admin entra con la contraseña nueva y reactiva MFA; los factores de QA-Dueño siguen | `mfa` (doble local de la API de administración) |

### Asistente central (0046, 0047, 0049; clave real de Anthropic)
| ID | Pasos | Resultado esperado | Local |
|---|---|---|---|
| A-1 | «¿Cuánto me deben los clientes?» / «¿Qué facturas están vencidas?» | Respuesta con los números reales de A, con enlaces a las pantallas | `assistant-reads` |
| A-2 | Pedir una acción de escritura (p. ej. «crea una nota en el CRM de Cliente Uno») | Tarjeta de propuesta; nada cambia hasta **Confirmar**; Rechazar no cambia nada | `assistant-writes` |
| A-3 | Acción «importante» (emitir documento, enviar por correo) | Confirmación reforzada (escribir la palabra); el correo llega de verdad (Resend) | `assistant-writes`, `document-email` |
| A-4 | Borrador de orden de compra, ajuste de inventario, turno, empleado, factura de proveedor | Propuesta → confirmar → registro creado en su módulo, sin aprobar ni pagar nada | `assistant-operations` |
| A-5 | Miembro sin el permiso pide una acción; o se le quita el permiso entre proponer y confirmar | No se propone / al confirmar: «sin permiso» y nada creado | `assistant-operations` |
| A-6 | Pedir mover dinero, registrar un pago, cerrar nómina, cambiar un rol o borrar datos | Nunca lo ejecuta: solo ofrece abrir la pantalla correspondiente | `assistant`, unit |
| A-7 | Usuario de B pregunta por datos de A (nombres, importes) | Nada de A | `assistant-reads` |
| A-8 | Voz: hablar, interrumpir mientras responde | Transcribe, responde con voz y se detiene al interrumpir | `voice-conversation` |
| A-9 | QA-Dueño (MFA activado) con sesión solo de contraseña intenta usar el asistente | No llega al asistente (paso del código); tras el código responde con sus datos | `mfa` |

### Módulos de negocio
| ID | Módulo | Pasos | Resultado esperado | Local |
|---|---|---|---|---|
| C-1 | Clientes / CRM | Crear cliente, contacto, oportunidad, moverla de etapa | Visible en listas, actividad registrada | `crm` |
| C-2 | Clientes CSV | Exportar; importar un CSV con 1 válido, 1 duplicado, 1 inválido (vista previa y luego importar) | Resumen 1 creado / 1 duplicado / 1 inválido | `clients-csv` |
| D-1 | Documentos | Cotización → factura → emitir → PDF | Numeración correlativa; PDF con la marca de la empresa | `studio`, `finance-flows` |
| D-2 | Correo de documentos | Enviar la factura a un correo real | Llega; registro en `document_emails`; repetir no duplica | `document-email` |
| $-1 | Cobros | Registrar pago parcial y total (método cheque) | Saldo correcto; factura «pagada» al completar | `platform-integration` |
| R-1 | Cuentas por cobrar | Antigüedad, promesa de pago, recordatorio | Buckets correctos; recordatorio preparado (o enviado con Resend) | `finance` |
| B-1 | Cuentas por pagar | Proveedor → factura → aprobación por otro usuario → pago | Autoaprobación bloqueada (salvo dueño); asiento contable | `finance-flows` |
| K-1 | Banca | Importar CSV / OFX y conciliar | Coincidencias sugeridas; cierre de conciliación | `banking` |
| K-2 | Banca (Plaid sandbox) | Conectar banco de prueba de Plaid | Aviso «Entorno de PRUEBA»; movimientos sincronizados | — (solo real) |
| I-1 | Catálogo / Inventario | Artículo, entrada, transferencia, conteo | Existencias por sucursal correctas | `catalog`, `inventory` |
| I-2 | Alcance por sucursal | QA-Sucursal abre Inventario y Caja | Solo su sucursal; las existencias de otra sucursal no aparecen ni por URL | `inventory`, `137_helper_scope` |
| I-4 | Inventario contable (0051) | Activar, vender por la caja | Asiento de costo de ventas (p. ej. 1800 en el caso de prueba) | `inventory-ledger`, `platform-integration` |
| V-1 | Caja (POS) | Abrir turno, venta con descuento, devolución, cerrar turno | Totales e impuestos correctos; inventario descontado; revisión del turno | `pos` |
| V-2 | POS externo | Square sandbox: venta real del sandbox → webhook | Venta importada una sola vez; firma verificada | — (solo real) |
| W-1 | Personal | Empleado, horario, marcaje en quiosco, corrección | Horas y alertas de comida correctas | `workforce`, `employee-link` |
| N-1 | Nómina | Corrida, aprobación, recibo PDF | Totales brutos correctos; el recibo indica que no calcula impuestos | `payroll` |
| N-2 | Nómina (autoservicio) | QA-Empleado abre sus recibos | Ve solo su línea de corridas aprobadas / pagadas; ningún borrador ni el pago de otros | `payroll`, `137_helper_scope` |
| S-0 | Disparo del programador | Con `CRON_SECRET` en la Preview y `STAGING_CRON_SECRET` en GitHub: poner la etiqueta `staging:scheduler-pass`; luego `curl -X POST -H 'Authorization: Bearer x…' <Preview>/api/cron/run` con un valor inventado de 40 caracteres (o sin encabezado) | `HTTP 200`, `ok: true`, conteos por tarea; con el secreto erróneo `HTTP 401` y nada ejecutado (`scheduler_runs` sin fila nueva) | `scheduler` (script de disparo) |
| S-1 | Programador (0048 / 0050) | Configuración → Automatización: activar «facturas vencidas» y «Ejecutar ahora» | Factura vencida marcada; campana y actividad lo muestran | `scheduler-controls`, `platform-integration` |
| S-2 | Programador automático | Staging: activar la línea `schedule` de `staging-scheduler.yml` (decisión del propietario) y esperar una pasada. Production: el cron diario de `vercel.json` | `scheduler_runs` con resultado; ninguna tarea apagada se ejecuta; en Vercel → Cron Jobs la ejecución aparece con 200 | — (solo real) |
| S-3 | Recordatorios automáticos | Activar envío automático con Resend | Un correo por recordatorio; nunca registra pagos | `scheduler` |
| S-4 | Gastos recurrentes | Plantilla mensual vencida | Una factura por periodo, aunque haya dos pasadas a la vez | `scheduler`, SQL |
| F-1 | Finanzas / Contabilidad | Estado de resultados, balance, flujo, presupuesto | Cuadran con los asientos; el balance cuadra | `finance` |
| T-1 | Studio | Carta de cobro, comprobante de pago, plantilla con marca | PDF correcto; versiones | `studio-*` |
| X-1 | Actividad y notificaciones | Revisar Configuración → Actividad y la campana tras las pruebas | Cada acción registrada con su módulo; el miembro ve solo lo que le corresponde | `activity-notices` |
| \$-2 | Plan (Stripe TEST) | Alta, cambio de plan, fallo de pago, cancelación | Estado sincronizado por webhook; acceso según el estado | `staging:test` (billing) |

### Alcance de las funciones auxiliares (0053)
Por la API REST de Supabase de Staging (`/rest/v1/rpc/<función>`), con el token de la sesión de cada cuenta.
| ID | Pasos | Resultado esperado | Local |
|---|---|---|---|
| H-1 | QA-Otra llama a `invoice_paid`, `bill_status`, `inventory_on_hand`, `ledger_base_currency`, `payroll_run_published`, `bank_rec_closed`, `fs_class` con los ids reales de A anotados en §3.0 | Cada una responde `null` / `false`, igual que con un id inventado | `137_helper_scope` |
| H-2 | QA-Miembro: `fs_class` (cuenta de A), `bank_rec_closed`, `payroll_run_published`, `bill_status` de una factura de proveedor de otro usuario; QA-Sucursal: `inventory_on_hand` de otra sucursal | `null` / `false` | `137_helper_scope` |
| H-3 | QA-Dueño hace un cobro parcial y otro que excede el saldo; marca pagada una factura sin cobro completo | Saldos y estados correctos; el exceso y el «pagada» sin cobro se rechazan (los triggers siguen viendo los datos) | `137_helper_scope`, `finance-flows` |

---

## 4. Revisión de seguridad de MFA (esta etapa)

Detalle en `docs/MFA.md` § «Revisión de seguridad». Resumen: se probó cada tabla y cada función `SECURITY DEFINER`
que puede llamar un usuario con una sesión solo de contraseña. **Defectos encontrados y corregidos** (0052 y app):
transferir la propiedad, salir de la empresa, pedir el borrado de la cuenta, crear empresa, aceptar invitación y
vincular empleado funcionaban sin el segundo factor; el autoservicio del empleado (su ficha, marcajes, turnos) y su
solicitud de borrado eran visibles; una sesión abierta antes de activar MFA no se enviaba al paso del código.

### 4.1 Funciones auxiliares con alcance de permisos (borrador 0053)

**Defecto corregido.** Doce funciones `SECURITY DEFINER` que las políticas y los triggers usan (y que por eso puede
llamar cualquier usuario con sesión) respondían para un registro de **cualquier empresa** si se conocía su id exacto:
`invoice_paid` (importe cobrado), `bill_status`, `inventory_on_hand`, `ledger_base_currency`, `payroll_run_published`
y, encontradas al revisar el resto con el mismo criterio, `bank_rec_closed`, `category_active`, `category_in_company`,
`payables_company_gone` (si una empresa existe), `fs_class` y las de rutas de archivos `finance_object_bill` /
`hr_object_employee`. Ahora cada una responde solo si quien llama tiene el permiso de la tabla que lee (el mismo de
su política de lectura, más el de las funciones del módulo que la usan; con alcance por sucursal en inventario); si
no, responde exactamente lo mismo que para un id inexistente. Los triggers de las migraciones y el servidor sin
usuario conservan la respuesta real, así que ninguna protección cambió (pagos que exceden el saldo, «pagada» sin
cobro, líneas de facturas de proveedor, moneda base). La venta en caja lee las existencias directamente.

Pruebas: SQL `137_helper_scope` (53; 54 con 0052): por función, positivo con el permiso, negativo para otra empresa
(igual que un id inexistente), negativo para un miembro sin el permiso, de otra sucursal o suspendido, rol sin
permisos, sesión `aal1` con 0052, y los triggers. **Sin 0053 fallan 21** (la fuga reproducida). Las 31 suites SQL de
módulos y las 8 de los borradores dan exactamente el mismo resultado con y sin 0053; arnés escenario 64; ensayo de
Staging (paso 8); las 30 suites E2E de CI corren con 0053: **30/30, 3,776 aprobadas, 0 fallidas** (2026-12-08,
bases nuevas; `scheduler` 24/0 con el script de disparo, `mfa` 30/0 con el script de recuperación).

---

## 5. Bloqueos reales

**Del propietario (autorizaciones y credenciales):**
1. Autorizar el commit de promoción y cada migración 0046–0053 en Staging (`STAGING_PLAN_0046_0053.md`), en el orden
   `0053 → 0046 → 0047 → 0048 → 0049 → 0050 → 0051 → 0052` (el mismo de la fase 3 de Production; 0053, la corrección
   de seguridad, va primero).
2. Credenciales reales en Vercel de Staging: Resend (`RESEND_API_KEY`, `EMAIL_FROM`), Anthropic (+ clave de
   servidor registrada) y `CRON_SECRET` (+ `STAGING_CRON_SECRET` en GitHub). La programación ya está preparada:
   `vercel.json` (Production, diaria) y `staging-scheduler.yml` (Staging, por etiqueta); falta decidir si Staging corre solo
   (activar su `schedule`) y si Production necesita más de una pasada al día (requiere plan Pro de Vercel).
3. Stripe TEST verificado de extremo a extremo en Staging; Stripe LIVE para producción.
4. Plaid y Square: cuentas de sandbox para Staging y de producción para el lanzamiento (con `PLAID_ENV` /
   `SQUARE_ENV=production`). Shopify, Clover y Lightspeed: solo dobles locales.
5. Dominio, SMTP de Supabase Auth de producción, textos legales revisados.

**Técnicos / de producto (no resueltos aquí):**
6. **Nómina sin impuestos ni retenciones** (PR y federal): hace falta definir y verificar reglas antes de usarla
   con empleados reales.
7. **MFA sin códigos de recuperación** ni segundo dispositivo: quien pierde el teléfono depende de soporte. El
   procedimiento y el script de soporte están preparados y probados en local (`docs/MFA.md` § «Recuperación»); la
   seguridad de la recuperación depende de la verificación de identidad de soporte. Falta probarlo en Staging (M-9).
   MFA es opcional; obligarlo para dueños / administradores es una decisión.
8. Moneda y zona horaria fijas (USD, Puerto Rico).
9. Production: nunca recibió 0005 en adelante por el flujo de producción; su plan es aparte
   (`docs/PRODUCTION_MIGRATION_PLAN.md`) y no forma parte de esta etapa.
10. Pruebas de navegador con sesión solo en la pila local; nunca en la Preview contra Staging con 0046–0053.
11. ~~Funciones auxiliares que respondían con el id de otra empresa~~: corregido en el borrador 0053 (§4.1); sigue
    expuesto en Staging hasta aplicarlo.
