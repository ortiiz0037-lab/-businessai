# Programador (tareas automáticas) — borrador 0048

Estado: **implementado y probado en local; no activado en ningún entorno.** El borrador
`supabase/migrations/0048_scheduler.sql` lleva `STAGING-GATE` (Staging solo con `staging:migrate-0048`) y no está en el plan de Production.
Activarlo es una decisión del propietario (§4).

## 0. Controles y facturas vencidas — borrador 0050 (prevalece sobre el texto de abajo)

Estado: **en local, sin commit; no aplicado en ningún entorno.** `supabase/migrations/0050_scheduler_controls.sql`
(requiere 0048; rollback `0050_rollback.sql`, que restaura el `scheduler_run` de 0048 y deja las facturas ya vencidas
en su estado real).

- **Nueva tarea `invoices_overdue`**: cada pasada marca como `overdue` las facturas emitidas (`sent`) cuya fecha de
  vencimiento ya pasó (transición que 0015 / 0025 ya permiten). No asienta nada en contabilidad, no envía correo y
  deja constancia en el historial de cobros (`marked_overdue`). Antes nada cambiaba ese estado automáticamente.
- **Pausar por empresa** (`scheduler_set_job`, solo `company.settings.manage`): gastos recurrentes, seguimiento de
  cobros y facturas vencidas. Por defecto todo activo. Cada cambio queda en `scheduler_runs` con quién lo hizo.
- **Ejecutar ahora** (`scheduler_run_company`): una empresa, quien administra la configuración; cada tarea solo si está
  activa y el usuario tiene el permiso de su módulo (gastos: `payables.manage`; cobros y vencidas:
  `receivables.manage`). Máximo una vez cada 5 minutos. No envía correos.
- **`scheduler_last_pass`**: la hora de la última pasada automática (solo una hora, sin datos de otras empresas).
- **Página `/settings/automation`** (menú «Tareas automáticas»): configuración del servidor (solo si existen
  `CRON_SECRET`, la clave de servicio y el proveedor de correo; nunca sus valores), última pasada automática, cada tarea
  con su estado, pausa / reanudar, «Ejecutar ahora» e historial. Sin 0050 muestra el historial sin controles y explica
  por qué; sin 0048 explica que no está activado. Los avisos de errores del programador enlazan aquí.

Pruebas: SQL `134_scheduler_controls` (34), escenario 60 del arnés (aplica / reaplica, 126 y 130 con 0050, rollback
idéntico a 0048, 132 con 0046–0050), E2E `npm run test:e2e:scheduler-controls` (16) y `scheduler` (20, ahora también
la página sin 0050), unit `scheduler-controls.test.ts`, `optional-tables.test.ts`. También en CI.

## 1. Qué hace una pasada

`GET|POST /api/cron/run` con `Authorization: Bearer <CRON_SECRET>`:

| Tarea | Qué hace | Qué NO hace |
|---|---|---|
| `recurring_bills` | Convierte en facturas de suplidor los gastos recurrentes vencidos (una por periodo; una segunda pasada no repite nada). Si el recurrente tiene «enviar a aprobación», queda **pendiente de aprobación** con `submitted_by` vacío y el evento `by: scheduler` | Nunca aprueba ni paga |
| `ar_refresh` | Seguimiento de cobros: resuelve promesas vencidas y pone en cola los recordatorios según la configuración de cada empresa | Nunca registra pagos |
| `wf_meal_sweep` | Alertas de periodo de comida de Workforce | No cambia ponches |
| Recordatorios automáticos | Solo empresas que **activaron** el envío automático en `/receivables/settings` (desactivado por defecto; activarlo exige una casilla de confirmación y `receivables.manage`). Cada recordatorio se reclama con un arriendo de 10 min (`skip locked`), se envía una vez con la plantilla de la empresa por Resend, y se marca `sent` o `failed`; máximo 3 intentos; si la factura ya se pagó, se cancela | Sin correo configurado no reclama nada (nada se marca fallido por falta de proveedor) |

Cada tarea y empresa corre en su propio bloque: el fallo de una empresa no detiene a las demás y queda en
`scheduler_runs` (visible para `company.settings.manage`, en `/settings/activity` y como aviso en la campanita si
hubo errores en las últimas 24 h). Un candado consultivo impide dos pasadas a la vez.

## 2. Seguridad

- `scheduler_run`, `scheduler_claim_reminders` y `scheduler_reminder_result` solo son ejecutables por `service_role`,
  y además rechazan cualquier llamada con usuario (`auth.uid()` no nulo → `FORBIDDEN`).
- La ruta exige `CRON_SECRET` de ≥ 32 caracteres, comparado en tiempo constante; sin él responde 401 a todo. No usa
  sesión de usuario (está en `MACHINE_ROUTES` del proxy). Sin `SUPABASE_SERVICE_ROLE_KEY` responde 503 `not_configured`.
- Nada en el programador mueve dinero: verificado en SQL (pagos, pagos a suplidores y asientos de gasto / nómina sin
  cambios) y en la E2E.

## 3. Pruebas (en este entorno)

| Prueba | Resultado |
|---|---|
| SQL `131_scheduler.test.sql` | 47 / 0 |
| Arnés escenario 57 (aplica y reaplica, 131 + 116 / 126 / 130 con 0048, rollback idéntico a 0047, rollback rechazado con envío automático activo) | ver `docs/IMPLEMENTATION_REGISTER.md` §4 |
| E2E `scheduler.auth.e2e.mjs` (pila local, doble local de Resend) | 19 / 0 |
| Unit `scheduler.test.ts`, `cron-route.test.ts` | 6 / 0 |

## 4. Activación (preparada; decisión del propietario — no hecha)

Nada de esto se ha hecho en Staging ni en Production.

### 4.1 Lo que ya está preparado (local, sin commit)

| Pieza | Dónde | Qué hace |
|---|---|---|
| Cron de Production | `vercel.json` | `GET /api/cron/run` **una vez al día a las 10:41 UTC** (6:41 en Puerto Rico). Diario porque es lo que acepta cualquier plan de Vercel (Hobby rechaza el despliegue con un cron más frecuente). Vercel envía `Authorization: Bearer $CRON_SECRET` por sí mismo. Vercel solo ejecuta crons en **Production**, nunca en Preview |
| Disparo de Staging | `.github/workflows/staging-scheduler.yml` | Etiqueta `staging:scheduler-pass` en el PR (funciona desde la rama, como los demás workflows de Staging) o `workflow_dispatch` una vez fusionado; la línea `schedule` (cada hora) está comentada hasta que el propietario lo decida. Usa la variable `STAGING_URL` y el secreto `STAGING_CRON_SECRET`; rechaza los dominios de producción |
| Script de disparo | `scripts/scheduler/trigger-pass.mjs` | Una pasada desde fuera (el workflow lo usa; también a mano). Exige https (http solo localhost), secreto ≥ 32, origen sin ruta; con `EXPECT_ENV=staging` rechaza los hosts de producción. Imprime estado HTTP y conteos por tarea, nunca el secreto; explica 401 / 503 |
| Protección de la ruta | `src/app/api/cron/run/route.ts` | Sin `CRON_SECRET` de ≥ 32 bytes responde 401 a todo; comparación en tiempo constante **por bytes**. **Corregido:** un encabezado con caracteres no ASCII de la misma longitud que el secreto provocaba un error 500 (excepción de `timingSafeEqual`) en vez de 401 |

Pruebas: unit `cron-route.test.ts` (incluye el caso no ASCII y `bearer` en minúsculas), `scheduler-trigger.test.ts`
(reglas del script y de `vercel.json`); E2E `scheduler` (el script contra la app real local: secreto erróneo → 401 y
exit 1; correcto → una pasada, exit 0, solo conteos; host de producción con `EXPECT_ENV=staging` → rechazado sin
llamar; encabezado no ASCII → 401).

### 4.2 Pasos de activación, en orden

1. Aplicar 0048 y 0050 en Staging (`docs/STAGING_PLAN_0046_0053.md`). Sin ellos la ruta responde 503
   `scheduler_unavailable` y no hace nada.
2. Generar un secreto por entorno en la máquina del propietario (`openssl rand -hex 32`, 64 caracteres) y guardarlo
   como `CRON_SECRET` en Vercel (Preview de Staging; luego Production, con otro valor) y, para Staging, el mismo valor
   como secreto `STAGING_CRON_SECRET` de GitHub. Nunca en el repositorio ni en el chat. `SUPABASE_SERVICE_ROLE_KEY`
   debe existir en ese entorno.
3. Redesplegar la Preview (las variables se leen al arrancar) y comprobar en Configuración → Tareas automáticas que
   el programador aparece «configurado».
4. Staging: poner la etiqueta `staging:scheduler-pass` (ejecuta `staging-scheduler.yml`) → `HTTP 200`, `ok: true`, conteos; repetir con un secreto
   erróneo (prueba S-0). Revisar `/settings/activity` y `scheduler_runs`.
5. Decidir si Staging corre solo: descomentar `schedule` en `staging-scheduler.yml` (una vez fusionado en la rama
   principal, GitHub lo ejecuta cada hora).
6. Production (solo con su plan aprobado): fusionar `vercel.json`; en Vercel → Settings → Cron Jobs aparece la
   tarea. Si hace falta más de una pasada al día, cambiar `schedule` (p. ej. `17 * * * *`) y tener plan Pro.
7. Rotar el secreto: cambiarlo en Vercel (y en GitHub para Staging) y redesplegar; el anterior deja de funcionar.

**Desactivar:** borrar `CRON_SECRET` del entorno (la ruta responde 401 a todo) o pausar las tareas por empresa en
Configuración → Tareas automáticas. Los envíos automáticos de recordatorios siguen apagados por empresa hasta que
cada una los active.
