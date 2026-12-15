# Validación real en Staging · plan de ejecución

Estado (2026-12-08): **preparado, nada ejecutado.** Ningún paso externo se hace sin la autorización escrita del
propietario, uno por uno. Production (`rugqcumiuqrjbfwpuslm`) y BusinessAI Create quedan fuera.
**BusinessAI no está listo para producción.**

Documentos que este plan ordena (no los sustituye):
- Migraciones 0046–0053 (orden `0053 → 0046 … 0051 → 0052`, igual que la fase 3 de Production), verificaciones, recuperación y lista de pasos externos E0…E15:
  `docs/STAGING_PLAN_0046_0053.md` (§1, §4, §6, §8).
- Detalle de cada prueba de aceptación (pasos → resultado esperado) y protocolo de evidencia:
  `docs/LAUNCH_VALIDATION.md` §3.
- Programador: `docs/SCHEDULER.md` §4 · MFA y recuperación: `docs/MFA.md`.

---

## 1. Variables y credenciales por grupo

Solo nombres. Los valores los pone el propietario en Vercel (destino **Preview**, que es la app de Staging) o en
GitHub; nunca en el repositorio ni en el chat. «Hoy» = lo que consta en `docs/STAGING_STATUS.md` (no se puede ver
desde aquí; la pantalla Configuración → Integraciones de la Preview lo confirma sin mostrar valores).

### 1.0 Base (sin ellas no hay validación)
| Variable / ajuste | Dónde | Hoy | Notas |
|---|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Vercel Preview | Configuradas (Supabase Staging) | — |
| `SUPABASE_SERVICE_ROLE_KEY` | Vercel Preview | Configurada | La usan webhook de Stripe y programador |
| `APP_ENV=staging`, `NEXT_PUBLIC_APP_URL` | Vercel Preview | Configuradas | `staging` = solo claves TEST / sandbox |
| SMTP de Supabase Auth | Panel de Supabase Staging | Configurado (Resend SMTP, secreto `STAGING_RESEND_SMTP_KEY`) | Registro y recuperación de contraseña |
| MFA TOTP | Supabase Staging → Authentication → Multi-Factor | Habilitado por defecto; **verificar** | 0052 se niega sin `auth.mfa_factors` |
| Secretos de GitHub de Staging | GitHub | Existentes | `STAGING_DB_URL`, `STAGING_BACKUP_PASSPHRASE`, `STAGING_SUPABASE_SERVICE_ROLE_KEY`, `VERCEL_*` |

### 1.1 IA (asistente y voz)
| Variable | Dónde | Hoy |
|---|---|---|
| `ANTHROPIC_API_KEY` | Vercel Preview | **Falta** (el asistente dice «no configurado») |
| `ASSISTANT_SERVER_KEYS` + registro `assistant_set_server_key` en Staging | Vercel Preview + Staging | Clave `stg1` registrada con **34 bytes** (sobran 2): pendiente de la verificación del propietario; ningún UPDATE sin autorización |
| Opcionales: `ASSISTANT_MODEL`, `ASSISTANT_ROUTER`, `ASSISTANT_TURN_DEADLINE_MS`, `ASSISTANT_DISABLED` | Vercel Preview | Sin definir (valores por defecto) |

La voz usa el reconocimiento y la síntesis del navegador (Safari / Chrome) más el asistente: no necesita otra cuenta.

### 1.2 Correo (documentos, recordatorios, invitaciones)
| Variable | Dónde | Hoy |
|---|---|---|
| `RESEND_API_KEY` (`re_…`) | Vercel Preview | **Falta** |
| `EMAIL_FROM` (dominio verificado en Resend, p. ej. `mail.mybusinessai.site`: registros DNS) | Vercel Preview + DNS | **Falta** |

Sin ellas no se envía nada ni se marca nada como enviado; las invitaciones se comparten por enlace.

### 1.3 Stripe (planes)
| Variable | Dónde | Hoy |
|---|---|---|
| `STRIPE_SECRET_KEY` (`sk_test_…`), `STRIPE_WEBHOOK_SECRET` (endpoint TEST de Staging) | Vercel Preview | Configuradas (TEST) |
| `STRIPE_TEST_SECRET_KEY` | GitHub (para `staging:test`) | Existente |

### 1.4 Bancos
| Variable | Dónde | Hoy |
|---|---|---|
| `PLAID_CLIENT_ID`, `PLAID_SECRET`, `PLAID_ENV=sandbox` | Vercel Preview | **Falta** (cuenta de Plaid) |
| `BANK_SERVER_KEYS`, `BANK_TOKEN_KEYS` + `bank_set_server_key` en Staging | Vercel Preview + Staging | **Falta** |
| Opcionales: `PLAID_WEBHOOK_URL`, `PLAID_COUNTRY_CODES`, `BANKING_DISABLED`; OCR: `OCR_PROVIDER=azure`, `AZURE_DOCINTEL_ENDPOINT`, `AZURE_DOCINTEL_KEY` | Vercel Preview | Sin definir |

Sin Plaid: importación de estados de cuenta CSV / OFX y conciliación funcionan igual.

### 1.5 POS
| Variable | Dónde | Hoy |
|---|---|---|
| `POS_SERVER_KEYS`, `POS_TOKEN_KEYS` + `pos_set_server_key`; `POS_CRON_SECRET` (≥ 32), `POS_BRIDGE_ENABLED` | Vercel Preview + Staging | **Falta** |
| Square sandbox: `SQUARE_APPLICATION_ID`, `SQUARE_APPLICATION_SECRET`, `SQUARE_ENV=sandbox`, `SQUARE_WEBHOOK_SIGNATURE_KEY`, `SQUARE_WEBHOOK_URL` | Vercel Preview | **Falta** (cuenta de desarrollador de Square) |
| `SHOPIFY_API_SECRET`, `CLOVER_WEBHOOK_AUTH_CODE` (+ `CLOVER_BASE_URL` sandbox), `LIGHTSPEED_CLIENT_SECRET` | Vercel Preview | **Falta**; sin cuentas, solo dobles locales |

Sin ellas: la caja propia y la importación CSV de ventas funcionan igual.

### 1.6 Programador
| Variable | Dónde | Hoy |
|---|---|---|
| `CRON_SECRET` (≥ 32 caracteres aleatorios, distinto de Production) | Vercel Preview | **Falta** (la ruta responde 401 y no ejecuta nada) |
| `STAGING_CRON_SECRET` (mismo valor) | GitHub, secreto | **Falta** |
| `STAGING_URL` (origen de la Preview, sin ruta) | GitHub, variable | **Falta** |

Disparo en Staging: etiqueta `staging:scheduler-pass` en el PR (`staging-scheduler.yml`). Vercel no ejecuta crons en
Preview; el cron diario de `vercel.json` solo actuará en Production tras un merge (fuera de este plan).

### 1.7 Deben estar vacías en Staging
`ANTHROPIC_BASE_URL`, `RESEND_BASE_URL`, `PLAID_BASE_URL`, `SQUARE_BASE_URL`, `SHOPIFY_BASE_URL`,
`LIGHTSPEED_BASE_URL`, `RLS_TEST_PROJECT_REF`. Configuración → Integraciones marca cualquier doble local.

---

## 2. Recorrido de aceptación

En la Preview contra Staging, con 0046–0053 aplicadas y las cuentas QA de `docs/LAUNCH_VALIDATION.md` §3.0
(correos propios del equipo). Cada paso remite a sus pruebas de §3; las marcadas **nuevo** se añadieron aquí.
Una falla en P-4, M-3 o H-1 detiene la ronda.

| # | Área | Recorrido | Pruebas | Necesita |
|---|---|---|---|---|
| 1 | Registro | QA-Dueño se registra, confirma el correo y crea la empresa A (onboarding) | P-1, **E-1** | SMTP de Auth |
| 2 | Inicio de sesión | Cerrar sesión, entrar, «¿Olvidaste tu contraseña?», contraseña nueva | P-2, **L-1** | SMTP de Auth |
| 3 | MFA | Activar con una app real, entrar con código, sesión sin código contra la API, sesión antigua, desactivar | M-1 … M-8, A-9 | App autenticadora |
| 4 | Empresas | Datos y logo de A, sucursales, invitar QA-Admin / QA-Miembro / QA-Sucursal / QA-Empleado; QA-Otra crea B; cambio entre empresas | **E-1**, P-3, P-5, P-6, P-4 | — |
| 5 | Clientes | Alta, edición, exportar / importar CSV | C-1, C-2 | — |
| 6 | CRM | Contacto, oportunidad, etapas, actividad | C-1 | — |
| 7 | Ventas | Cotización → factura → emitir → PDF; enviar por correo; cobro parcial y total; antigüedad y recordatorio; caja: turno, venta, devolución | D-1, D-2, $-1, R-1, V-1 | D-2 / R-1 envío: Resend |
| 8 | Inventario | Artículo, entrada, transferencia, conteo, alcance por sucursal, orden de compra | I-1, I-2 | — |
| 9 | Contabilidad | Estados, asiento manual, periodos, balance de comprobación; inventario contable (0051); cuentas por pagar con aprobación; banca CSV / OFX y conciliación | F-1, **F-2**, I-4, B-1, K-1 | — |
| 10 | Workforce | Empleado, horario, marcaje en quiosco, corrección; nómina, aprobación, recibo; autoservicio | W-1, N-1, N-2 | — |
| 11 | Documentos | Studio: carta de cobro, comprobante, plantilla con marca, versiones | T-1, D-1 | — |
| 12 | Asistente | Lecturas, escritura con confirmación, acción importante, operaciones, permisos, prohibiciones, aislamiento, voz | A-1 … A-8 | Anthropic (+ Resend para A-3) |
| 13 | Notificaciones | Campana de cada cuenta tras los pasos anteriores; Configuración → Actividad | X-1, **X-2** | — |
| 14 | Automatizaciones | Configuración → Automatización: activar «facturas vencidas», «Ejecutar ahora»; pasada por el disparador; recordatorios; gastos recurrentes | S-1, S-0, S-3, S-4, S-2 | `CRON_SECRET` (S-0, S-2); Resend (S-3) |
| 15 | Seguridad final | Funciones auxiliares por la API con cada cuenta; simulacro de dispositivo perdido | H-1 … H-3, M-9 | Clave service-role en el equipo del operador (M-9) |
| 16 | Planes | Alta, cambio, fallo de pago, cancelación con Stripe TEST | $-2, `staging:test` | Stripe TEST |
| 17 | Integraciones externas | Plaid sandbox, Square sandbox | K-2, V-2 | Cuentas de Plaid / Square |

### Pruebas nuevas
| ID | Pasos | Resultado esperado | Local |
|---|---|---|---|
| E-1 | Onboarding de la empresa A (nombre, datos fiscales, logo); crear una segunda sucursal; QA-Dueño crea también una empresa C y cambia entre A y C | Cada empresa con sus datos; el logo aparece en los PDF de A; al cambiar de empresa, ninguna pantalla mezcla datos | `sweep`, `studio-branches` |
| L-1 | Entrar con contraseña errónea 5 veces; entrar bien; cerrar sesión y usar «atrás» del navegador | Mensaje de error sin revelar si el correo existe; tras cerrar sesión ninguna página muestra datos | `public`, `sweep` |
| F-2 | Asiento manual cuadrado y uno descuadrado; cerrar un periodo e intentar registrar en él; balance de comprobación | El descuadrado se rechaza; el periodo cerrado rechaza asientos; el balance cuadra | `finance`, `finance-flows` |
| X-2 | Tras B-1 y S-1: QA-Admin ve «facturas por aprobar» solo si puede aprobarlas (no las suyas); QA-Miembro no ve avisos de módulos sin permiso | Avisos según las reglas reales de aprobación y permisos | `activity-notices` |

---

## 3. Qué se puede probar de verdad y qué depende de terceros

| Se prueba de verdad en Staging (solo Supabase Staging + la Preview + cuentas QA) | Depende de una cuenta o servicio externo |
|---|---|
| Registro, confirmación y recuperación (SMTP de Auth ya configurado) | **Asistente y voz:** `ANTHROPIC_API_KEY` + clave `stg1` corregida |
| MFA completo con una app autenticadora real (M-1 … M-8, A-9) | **Correo de documentos, recordatorios e invitaciones por correo:** Resend + dominio verificado (D-2, A-3, R-1 envío, S-3) |
| Recuperación de MFA M-9 (clave service-role que ya existe, en el equipo del operador) | **Banca conectada:** Plaid sandbox (K-2); OCR de recibos: Azure |
| Empresas, sucursales, roles, invitaciones por enlace, aislamiento (E-1, P-3…P-6) | **POS externos:** Square sandbox (V-2); Shopify, Clover y Lightspeed sin cuentas: **no verificables** todavía |
| Clientes, CSV, CRM, documentos y PDF, Studio | **Planes:** Stripe TEST (ya configurado; se reverifica con `staging:test`) |
| Cobros manuales, cuentas por cobrar (sin envío), cuentas por pagar con aprobación | **Programador automático:** `CRON_SECRET` + `STAGING_CRON_SECRET` / `STAGING_URL` (S-0, S-2); sin ellos, solo «Ejecutar ahora» (S-1) |
| Banca por archivo CSV / OFX y conciliación | **Production:** cron de Vercel, Stripe LIVE, Plaid / Square de producción — fuera de esta etapa |
| Inventario, alcance por sucursal, inventario contable, caja propia | |
| Contabilidad completa, Workforce, nómina (sin impuestos: limitación conocida) | |
| Notificaciones, actividad, «Ejecutar ahora», facturas vencidas | |
| Funciones auxiliares de 0053 por la API (H-1 … H-3) | |

**Límites conocidos que la validación no resuelve:** nómina sin impuestos ni retenciones; MFA sin códigos de
recuperación; moneda y zona horaria fijas (USD, Puerto Rico); adaptadores POS probados solo con dobles locales.

---

## 4. Protección de los cambios locales y de Production (comprobado 2026-12-08)

| Comprobación | Resultado |
|---|---|
| Rama local | `claude/businessai-platform-audit-vjjcoc`, `HEAD` = `origin` (398b327); nada commiteado ni enviado en esta etapa |
| Cambios locales | 56 archivos modificados y 85 nuevos sin seguimiento: borradores 0046–0053, app, pruebas, scripts y documentación |
| **Riesgo real** | Viven solo en este contenedor efímero: si se recicla antes del commit, se pierden. La única protección duradera es el commit + push (E0), que requiere autorización. Se generó además una copia (parche + archivo) en el directorio temporal de la sesión, que también es efímero |
| Production | Ningún archivo de `scripts/production/`, `supabase/migrations/`, `supabase/rollback/` ni `production-*.yml` cambió. `rugqcumiuqrjbfwpuslm` no aparece en ningún cambio salvo como guarda (el ensayo y este plan lo nombran para rechazarlo) |
| Scripts de verificación compartidos con Production (`verify_after_migrations.sql`, `verify_0014a.sql`) | Salida **idéntica** a la versión de `HEAD` sobre una base 0001–0045 (`10\|0\|2\|0\|f\|0\|2\|3\|t\|t\|t\|` y `OK`): los valores esperados de Staging y Production no cambian |
| Workflows | Solo `e2e-auth.yml` (paso 0053) y el nuevo `staging-scheduler.yml` (etiqueta `staging:scheduler-pass`, `EXPECT_ENV=staging`, sin programación activa; prueba unitaria nueva). Ningún workflow de Production tocado |
| Qué dispara un push (E0) | Solo `ci.yml` y `e2e-auth.yml` (PR) y el despliegue de la **Preview** en Vercel. Ninguna migración: `staging.yml` y los de Production solo arrancan con su etiqueta; `staging-backup.yml` solo con la etiqueta `staging:backup-NN` puesta por el propietario (desde 2026-12-13; antes, con un cambio en `backup-request.txt`) |
| `vercel.json` | Cron diario solo para despliegues de Production: no actúa en la Preview. Un merge a `main` lo activaría en Production (401 sin `CRON_SECRET`): decisión aparte |
| BusinessAI Create | Sin cambios |
