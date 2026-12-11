# Plan de migración de Production — documento de revisión (2026-11-18)

> **Solo revisión. Nada de este plan se ha ejecutado ni se ejecutará sin una autorización escrita
> por cada paso.** No se ha conectado a Production, no se ha leído ni escrito su base de datos, y
> ningún workflow del repositorio puede hacerlo hoy (todos rechazan el ref de Production por diseño).

Proyecto Production: `businessai-dev`, ref `rugqcumiuqrjbfwpuslm` (Supabase, PostgreSQL 17.11), app en
Vercel Production (`main`), usuarios y datos reales. Procedimientos detallados ya existentes que este plan
ordena y completa: `supabase/RUNBOOK.md` §1–§9 (respaldo, comprobaciones, 0005–0011, decisión de 0010) y §10
(rollbacks 0005–0045); `docs/STAGING_STATUS.md` §8 (procedimiento seguido en Staging).

## 1. Punto de partida

| | Production (inspección del 2026-11-08) | Staging (hoy) |
|---|---|---|
| Migraciones | 0001–0004 aplicadas; **0005–0045 no** (39 archivos); 0046–0053 tampoco (§13) | 0001–0045 (43 registradas); 0046–0053 no |
| Forma | Políticas antiguas (12 de tabla, 11 de Storage), `TRUNCATE` concedido, `can_edit_company_profile` ejecutable por `anon`, FK de pagos en cascada | Construida desde el repositorio |
| Registro de migraciones | No existe (`ba_meta` solo lo crea el flujo de Staging) | `ba_meta.applied_migrations` |
| Datos | Reales | De prueba |
| App | Código de `main` (anterior a PR #1) | PR #1 en la Preview |

**La inspección tiene 10 días.** Lo primero es repetirla (solo lectura, §4) y parar si algo difiere.

## 2. Evidencia disponible

- **Ensayo local del camino completo de Production** (escenario 53 de `supabase/tests/local/run.sh`, nuevo hoy):
  sobre la forma inspeccionada **con datos escritos por la app actual**, las 39 migraciones aplican en el orden
  `ORDER`; todas se detectan como aplicadas; `verify_0014a` OK; matriz de 153 filas; empresas, miembros,
  clientes, documentos, pagos, totales y numeración sin cambios; repetir la secuencia completa no cambia nada
  (reintento seguro); una empresa sin suscripción lee pero no crea (decisión §5.1); aislamiento; suites RLS
  (75) y de flujos de la plataforma (75) en verde. **14 / 0**.
- Staging: 0037–0045 aplicadas una a una con respaldo cifrado y restauración verificada tras cada una.
- Escenarios 8, 12, 13 y 21 (forma inspeccionada): orden seguro 0005–0008, compatibilidad de la app antigua y
  nueva en cada paso, rollbacks exactos, inspecciones de solo lectura.
- **Lo que no se ha probado**: una copia real de los datos de Production (volumen, filas atípicas) y la app de
  `main` (antigua) funcionando sobre 0010–0045 (ver riesgo R2).

## 3. Decisiones previas (del propietario, antes de cualquier ejecución)

1. **Empresas existentes sin suscripción** (`RUNBOOK.md` §9.0): con 0010 dejan de poder crear clientes y
   documentos (leen, editan, imprimen y registran pagos). Opciones: (a) aplicar 0010/0011 solo cuando Stripe LIVE
   y el alta estén listos y comunicados; (b) migración de datos revisada que les dé un periodo de gracia;
   (c) posponer 0010/0011. `inspect_0010_impact.sql` da los recuentos (sin nombres ni importes).
2. **Forma de ejecución** (§6): manual en el SQL Editor (procedimiento actual) o un flujo de Production nuevo con
   aprobación obligatoria. Recomendado: el flujo nuevo (39 archivos a mano es propenso a errores).
3. **Ventana de mantenimiento** y aviso a los usuarios actuales.
4. **Stripe LIVE**: productos y precios `businessai_{basic,pro,premium}_monthly`, webhook de Production,
   Customer Portal. Autorización independiente (no forma parte de este plan).
5. Variables de Vercel Production: `APP_ENV=production`, `NEXT_PUBLIC_APP_URL` (obligatoria), Supabase de
   Production, `STRIPE_*` LIVE, `SUPABASE_SERVICE_ROLE_KEY`; SMTP propio en Supabase Auth (§8).

## 4. Comprobaciones previas (solo lectura, en Production)

Todas existen en `supabase/inspect/` y se han probado sobre la forma inspeccionada (escenario 21). Guardar las
salidas (CSV) con el respaldo.

| Consulta | Resultado para seguir |
|---|---|
| `inspect_migration_state.sql` | `0001–0004 applied`, el resto `not applied`, **ninguna `PARTIAL — review`**, `staging bookkeeping` = `absent` |
| `inspect_security_baseline.sql` + comparación con `inspected_expectations.json` | Igual a la inspección del 2026-11-08 (si no, revisar antes de seguir) |
| `inspect_0007_preview.sql` | `dropped=11, guard_failures=0, kept_non_ba=0, ba=0, stop=0` |
| `inspect_relationship_integrity.sql` | `0` en las 4 primeras columnas |
| `inspect_storage_policies.sql` | Guardado (lo necesita el rollback de 0007) |
| `inspect_0010_impact.sql` | `plans_breaking_0010_fk = 0`; `BLOCKED_after_0010` cubierto por la decisión 3.1 |
| `inspect_definer_functions.sql` | Código de `can_edit_company_profile` guardado (0008) |
| `verify_after_migrations.sql` | Línea base `0,12,4,2,t,12,11,0,,,f,t` |

## 5. Respaldo y punto de restauración

1. Copia de la plataforma Supabase (o PITR) inmediatamente antes; anotar la hora.
2. Volcado lógico propio **cifrado**, con restauración real verificada tabla por tabla (como `backup.sh` en
   Staging). Hoy `backup.sh` rechaza Production a propósito: requiere una versión de Production autorizada
   (secretos `PRODUCTION_DB_URL` y una clave de cifrado distinta de la de Staging) o hacerlo en el equipo del
   propietario (`RUNBOOK.md` §1b).
3. **Ensayo con la copia**: restaurar el volcado en una base desechable y ejecutar la secuencia completa
   (como el escenario 53, pero con los datos reales). Es la única forma de descartar filas atípicas.
4. Respaldo de Storage: no necesario (las migraciones cambian políticas, no archivos).

## 6. Forma de ejecución

| | A. Manual (procedimiento actual) | B. Flujo `production-migrate` (recomendado, **construido el 2026-11-21, sin ejecutar**: §12) |
|---|---|---|
| Cómo | Pegar cada archivo en el SQL Editor | Una migración por ejecución, con el nombre exacto como entrada, igual que en Staging |
| Protección | Disciplina del operador | GitHub Environment `production` con **aprobación obligatoria del propietario**, ref fijado, ensayo (dry run) que debe listar exactamente esa migración, registro en `ba_meta.applied_migrations`, comprobaciones y respaldo cifrado tras cada paso |
| Riesgo | Pegar un archivo equivocado o a medias (cada archivo es una transacción: falla sin cambios) | Configuración inicial; requiere autorización para crearlo y los secretos |

## 7. Secuencia propuesta

El orden es el de `ORDER` en `scripts/staging/apply-migrations.sh` (el mismo usado en Staging y en el escenario 53).

**Fase 1 · Seguridad** (compatible con el código actual de `main`, escenario 12): `0005` → `0007` → `0009` →
`0006` → `0008`, con `verify_after_migrations.sql` tras cada paso (valores de `RUNBOOK.md` §3). Puede hacerse
antes y por separado.

**Fase 2 · Plataforma** (una ventana de mantenimiento): `0010` → `0011` → `0014a` → `0015` … `0045`, y a
continuación **desplegar el código de PR #1** (merge a `main`, autorización aparte). El código nuevo necesita el
esquema completo; el antiguo no se ha probado sobre 0010–0045 (R2), por eso migraciones y despliegue van en la
misma ventana, con la app en mantenimiento.

Tras cada migración: `inspect_migration_state.sql` (aplicada hasta ese paso, el resto no), comprobaciones del
paso (como `scripts/staging/verify-step.sh`: matriz 130 tras 0037–0038, 135 tras 0039–0042, 143 tras 0043, 153
tras 0044–0045; objetos creados; buckets privados), recuento de filas de negocio sin cambios. Al final:
`verify_0014a` OK y matriz de 153.

**Fase 3 · Verificación** (con la app nueva desplegada): prueba de humo con una empresa de prueba propia
(registro, confirmación de correo, empresa, factura, pago, suscripción LIVE con importe mínimo y reembolso si
se autoriza), revisión de registros de Vercel / Supabase y del webhook de Stripe.

## 8. Correo de autenticación en Production

Supabase solo envía correos a direcciones externas con **SMTP propio** (el servidor por defecto está limitado
al equipo del proyecto y a pocos envíos por hora). Antes de abrir el registro: configurar SMTP, la URL del sitio
y las URL de redirección permitidas (dominio de Production) en Auth, y las plantillas de confirmación y
recuperación con el enlace `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=…` (la app admite
también el enlace por defecto en el mismo navegador). La verificación equivalente en Staging está en
`scripts/staging/e2e-auth-email.mjs`.

## 9. Recuperación

| Situación | Acción |
|---|---|
| Una migración falla | Nada cambió (transacción). Guardar el mensaje `BA…`, parar, revisar. |
| La app falla tras una migración, sin datos nuevos todavía | Rollback de esa migración (`supabase/rollback/NNNN_rollback.sql`) y, si hace falta, las anteriores en orden inverso. Los rollbacks se niegan si sus tablas ya tienen datos (protección deliberada). |
| Falla tras el despliegue | Revertir el despliegue en Vercel (instantáneo); la base se queda. |
| Datos dañados o rollback imposible | Restaurar el respaldo del paso 5 (pérdida = lo escrito después del respaldo). |

## 10. Riesgos

| # | Riesgo | Mitigación |
|---|---|---|
| R1 | Empresas actuales sin suscripción quedan sin crear clientes / documentos (0010) | Decisión 3.1 antes de la fase 2; comunicación |
| R2 | El código antiguo de `main` no se ha probado sobre 0010–0045 | Misma ventana para migrar y desplegar; app en mantenimiento |
| R3 | Filas atípicas en los datos reales (no presentes en la forma inspeccionada) | Ensayo con una copia restaurada (5.3); cada migración aborta sin cambios si sus comprobaciones fallan |
| R4 | Tablas ocupadas | `lock_timeout` 5 s: aborta sin cambios y se reintenta |
| R5 | Correos de Auth no llegan | SMTP propio y prueba de humo antes de abrir el registro |
| R6 | Stripe LIVE mal configurado | Autorización y verificación propias, con el mismo flujo probado en TEST |

## 11. Autorizaciones necesarias (cada una por separado)

1. Repetir las inspecciones de solo lectura en Production (§4).
2. Respaldo de Production (plataforma + volcado cifrado) y, si se elige, construir la versión de Production de
   `backup.sh` con sus secretos.
3. Ensayo de la secuencia sobre una copia restaurada de Production (base desechable).
4. Forma de ejecución (§6) y, si es B, construir el flujo y su Environment con aprobación.
5. Fase 1, migración por migración.
6. Decisión 3.1 y fase 2, migración por migración, con la ventana y el despliegue de PR #1.
7. Stripe LIVE, SMTP y variables de Vercel Production.

## 12. Preparado el 2026-11-21 (nada ejecutado; ninguna conexión a Production)

| Pieza | Qué hace | Estado |
|---|---|---|
| `.github/workflows/production-inspect.yml` (etiqueta `production:inspect`) | Reinspección **de solo lectura** del §4 con `scripts/production/inspect.sh`: estado (siguiente = 0005), línea base de seguridad idéntica a la inspección del 2026-11-08, vista previa de 0007, integridad de relaciones, impacto de 0010, `verify_after_migrations`; guarda las políticas de Storage y las funciones para los rollbacks. Salidas solo **cifradas** | Listo, sin ejecutar |
| `.github/workflows/production-migrate.yml` (etiquetas `production:plan:<migración>` y `production:migrate:<migración>`) | **Una migración por ejecución**: plan de solo lectura (la pedida debe ser exactamente la siguiente) → respaldo ANTES verificado y cifrado (subido antes de tocar nada) → solo esa migración (una transacción) → verificación → respaldo DESPUÉS | Listo, sin ejecutar |
| Protección | Un primer trabajo **sin secretos ni conexión** comprueba que el Environment `production` existe y exige un revisor; si no, no empieza nada (así ninguna ejecución crea un Environment sin protección). Todo trabajo que conecta con Production espera su **aprobación** en ese Environment | Requiere crear el Environment |
| Proyecto fijado | `PRODUCTION_REF=rugqcumiuqrjbfwpuslm` está **en el código** (`scripts/production/lib.sh`), no en una variable; la URL debe ser exactamente `postgres.rugqcumiuqrjbfwpuslm` (pooler) o `db.rugqcumiuqrjbfwpuslm.supabase.co`; cualquier URL con el ref de Staging se rechaza; una base con el marcador de Staging (`ba_meta.environment`) también | Probado (sin conexión) |
| Estado sin tabla de registro | El siguiente paso se decide por el catálogo (`inspect_migration_state.sql`): todo lo anterior aplicado, todo lo posterior no, nada `PARTIAL`. No se crea `ba_meta` en Production | Probado |
| Fase 2 | Rechazada sin `PRODUCTION_PHASE2_DECISION` = `a` o `b` (`docs/PRODUCTION_GRACE_OPTIONS.md`); `b` exige además la migración de gracia revisada | Probado |
| Ensayo local `scripts/production/rehearse-local.sh` | Forma inspeccionada + datos de la app actual: guardia de URL (7 casos), orden de 39, **prueba de restauración** (volcado → restauración → mismas filas y mismas sumas de contenido; un cambio de un céntimo en un pago se detecta), las **39 migraciones una a una** (cada una era la siguiente, se aplicó, se detecta, deja un prefijo limpio y **no cambia ningún dato existente**), matriz de 153, sin `ba_meta`, y los rechazos | **24 / 24** |

### Qué demuestra que un respaldo sirve (criterio de `scripts/production/backup.sh`)

Un respaldo **solo cuenta** si pasan todas estas comprobaciones; si no, la ejecución se detiene antes de la migración:

1. Volcado `pg_dump -Fc` de `public`, `auth` y `storage` (sesión de solo lectura), legible por `pg_restore --list`,
   con una entrada de datos por cada tabla existente.
2. **Restauración real** en una base desechable de un servidor local del runner (nunca en Supabase).
3. **Mismo número de filas en cada tabla** que en Production en ese momento.
4. **Misma suma de contenido** (md5 de todas las filas, en orden fijo) en empresas, miembros, perfiles,
   suscripciones, clientes, documentos, pagos, auditoría de borrado, eventos de Stripe y usuarios: demuestra que
   los datos son los mismos, no solo que hay las mismas filas.
5. Mismo estado de migraciones en la copia.
6. Paquete **cifrado** (AES-256, PBKDF2 600 000) que se descifra de nuevo y coincide (sha256); el texto en claro se
   borra. El paquete incluye además el CSV de políticas de Storage y el código de las funciones (rollbacks de
   0007 / 0008).

Fuera del alcance del volcado (decirlo para no suponerlo): los **archivos** de Storage (ninguna migración los
toca), la configuración de Auth (SMTP, plantillas, URL) y los roles/ajustes propios de Supabase. **Respaldo de la
plataforma**: en el plan gratuito de Supabase no hay copias diarias descargables ni PITR (llegan con Pro / el
complemento PITR); confirme qué plan tiene Production. Si es gratuito, el volcado cifrado es el único respaldo y
conviene descargar el artefacto y guardarlo también fuera de GitHub.

### Lo que solo puede hacer el propietario (antes de la primera ejecución)

1. **GitHub → Settings → Environments → New environment `production`** → *Required reviewers*: usted. Opcional:
   *Deployment branches* limitado a la rama autorizada.
2. En ese Environment, **secretos** (nunca en la conversación):
   - `PRODUCTION_DB_URL`: cadena de conexión de Production (Supabase → Project Settings → Database → *Session
     pooler*, usuario `postgres.rugqcumiuqrjbfwpuslm`).
   - `PRODUCTION_BACKUP_PASSPHRASE`: clave nueva y **distinta** de la de Staging; guárdela fuera de GitHub (sin
     ella los respaldos no se pueden abrir).
3. Variable del Environment `PRODUCTION_PHASE2_DECISION` (`a` / `b`) solo cuando decida la fase 2.
4. Confirmar el plan de Supabase de Production (copias de la plataforma / PITR).
5. Aprobar cada ejecución: primero `production:inspect`; después, migración por migración.

Nota: el repositorio es público; los artefactos (siempre cifrados) pueden descargarlos usuarios de GitHub con
sesión. Por eso la clave debe ser larga y aleatoria, y los registros no muestran recuentos ni datos.

### 12.1 Separación (2026-11-23)

| Etiqueta | Workflow | Qué hace en Production |
|---|---|---|
| `production:inspect` | `production-inspect.yml` | Solo consultas `supabase/inspect/*.sql` en sesiones de solo lectura. Sin volcado, sin restauración, sin migración |
| `production:backup-proof` | `production-backup-proof.yml` | Volcado en sesión de solo lectura; restauración y comparación en un servidor **local** del runner; paquete cifrado |
| `production:plan:<m>` / `production:migrate:<m>` | `production-migrate.yml` | Plan de solo lectura / una migración con respaldo antes y después |

Cada una espera su propia aprobación en el Environment `production`.


## 13. Ampliación a 0046–0053 (2026-12-08) — plan, sin ejecutar

Hasta hoy este plan terminaba en 0045 (`PROD_LAST`). La IA completa y dos correcciones de seguridad necesitan
además 0046–0053. Esta sección amplía el plan con **evidencia local**; nada se ha ejecutado en Production ni en
Staging.

### 13.1 Evidencia: `scripts/production/rehearse-0005-0053.sh` → **16 / 16**

Servidor PostgreSQL desechable y local, **forma inspeccionada de Production** (0001–0004 + objetos antiguos) con datos
escritos por la app actual (la misma base que el escenario 53). Sin conexión a Supabase.

| Parte | Qué se demuestra |
|---|---|
| A | Las **47** migraciones (39 de `ORDER` + 0046–0053) aplican una a una; tras cada una se toma una fotografía del catálogo (tablas, columnas, funciones con su definición y permisos, políticas, triggers, restricciones, índices, esquemas) y del **contenido de cada tabla**. Los datos de hoy (8 tablas) quedan idénticos; matriz de permisos 153; 19 tipos de acción, todos de nivel borrador / escritura / importante |
| B | Mapa de dependencias: cada borrador aplicado **solo** sobre 0045 (copia nueva cada vez) |
| C | Variantes de orden comparadas con el estado final canónico, línea a línea (5 348 líneas de catálogo y datos) |
| D | Rollbacks 0053 → 0046 en orden inverso: vuelve **exactamente** al estado de 0045 (catálogo y datos); datos de hoy intactos |

Límite: la base es una **reproducción** de la inspección del 2026-11-08 con datos de prueba. No sustituye el ensayo con
una copia real de Production (§5.3) ni la reinspección (§4).

### 13.2 Dependencias y orden (demostrados, no supuestos)

| Borrador | Solo sobre 0045 | Mensaje / base necesaria |
|---|---|---|
| 0046 `assistant_action_kinds` | aplica | 0001–0045 |
| 0047 `assistant_writes` | **se niega** sin cambios | `BA0047: requires 0046` |
| 0048 `scheduler` | aplica | 0001–0045 |
| 0049 `assistant_operations` | **se niega** sin cambios | `BA0049: requires 0046 and 0047` |
| 0050 `scheduler_controls` | **se niega** sin cambios | `BA0050: requires 0048` |
| 0051 `inventory_ledger` | aplica | 0001–0045 |
| 0052 `mfa` | aplica, **pero** ver C2 | 0001–0045; debe ir después de 0046–0051 |
| 0053 `definer_helper_scope` | aplica | 0001–0045 (lo comprueba al empezar) |

- Las cadenas 0046 → 0047 → 0049 y 0048 → 0050 son suficientes (comprobado).
- **C1 — 0053 primero** (0053, 0046, 0047, 0048, 0049, 0050, 0051, 0052): estado final **idéntico** al canónico en
  catálogo, permisos, políticas, funciones y datos. La única diferencia es `assistant_action_kinds.created_at` (hora de
  aplicación); sus filas (tipo, módulo, nivel, permisos, activo) son iguales.
- **C2 — 0052 antes de 0046–0051**: el resultado **difiere**. Cuatro tablas creadas después quedan sin la política
  RESTRICTIVA `ba_mfa_required`: `document_emails`, `scheduler_runs`, `scheduler_settings`, `inventory_ledger_settings`.
  Confirma la restricción de orden.
- 0053 **no** puede adelantarse a la fase 2: necesita 0001–0045.

**Orden propuesto para Production**

1. Fase 1 · Seguridad: `0005 → 0007 → 0009 → 0006 → 0008` (sin cambios respecto a §7).
2. Fase 2 · Plataforma: `0010 → 0011 → 0014a → 0015 … 0045` (sin cambios respecto a §7).
3. **Fase 3 · Asistente y seguridad adicional**: `0053 → 0046 → 0047 → 0048 → 0049 → 0050 → 0051 → 0052`.
   0053 primero (corrección de seguridad, equivalente demostrado); 0052 siempre el último.

Fases 2 y 3 pueden ir en la misma ventana (el código nuevo funciona con y sin cada borrador: las suites E2E pasan
contra 0001–0045). Si se separan, la app nueva funciona entre ambas sin las funciones de 0046–0052.

### 13.3 Qué modifica cada migración (medido en el ensayo)

Columnas: tablas creadas; funciones que **ya existían** y se redefinen (comportamiento que cambia); políticas RLS;
permisos (ACL) de tablas existentes; contenido de tablas que ya existían.

| Migración | Tablas nuevas | Funciones existentes reemplazadas | Políticas RLS +nuevas / ~cambiadas / −eliminadas | Permisos (ACL) de tablas existentes | Contenido de tablas existentes |
|---|---|---|---|---|---|
| 0005_security_baseline | — | — | +10 / ~0 / −14 | public.clients, public.companies, public.company_profiles, public.company_subscriptions, public.document_deletion_audit, public.documents, public.memberships, public.payments | — |
| 0007_storage_company_assets | — | — | +2 / ~0 / −11 | — | — |
| 0009_private_signatures | — | — | +3 / ~0 / −0 | — | storage.buckets 1→2 filas |
| 0006_payments_document_fk | — | — | +0 / ~0 / −0 | — | — |
| 0008_definer_function_grants | — | public.can_edit_company_profile | +0 / ~0 / −0 | — | — |
| 0010_billing | 2 | — | +1 / ~0 / −0 | — | public.company_subscriptions (+9 col.) |
| 0011_usage_limits | — | public.company_billing_state | +0 / ~0 / −0 | — | public.billing_config (+2 col.) |
| 0014a_permissions | 2 | public.has_company_role, public.is_company_member | +2 / ~24 / −0 | — | public.memberships (+1 col.) |
| 0015_documents_lifecycle | 3 | — | +1 / ~0 / −0 | — | public.payments (+1 col.); public.permissions 18→19 filas; public.role_permissions 49→50 filas |
| 0016_billing_hardening | 1 | public.company_billing_state, public.enforce_billing_limits | +0 / ~0 / −0 | — | — |
| 0017_plan_features | 1 | — | +1 / ~0 / −0 | — | — |
| 0018_team | 3 | public.enforce_member_limit | +2 / ~0 / −0 | — | public.permissions 19→21 filas; public.role_permissions 50→53 filas |
| 0019_crm | 2 | — | +1 / ~0 / −0 | — | public.clients (+2 col.); public.documents (+1 col.); public.permissions 21→22 filas; public.role_permissions 53→55 filas |
| 0020_workforce | 10 | — | +20 / ~0 / −0 | — | public.permissions 22→23 filas; public.role_permissions 55→57 filas |
| 0021_workforce_kiosk | 2 | public.cancel_punch_correction | +1 / ~0 / −0 | — | — |
| 0022_workforce_rules | 3 | — | +5 / ~0 / −0 | — | — |
| 0023_ledger | 9 | — | +9 / ~0 / −0 | — | public.permissions 23→28 filas; public.role_permissions 57→66 filas |
| 0024_payables | 12 | public.ledger_line_before_insert | +28 / ~0 / −0 | — | public.permissions 28→34 filas; public.role_permissions 66→79 filas; storage.buckets 2→3 filas |
| 0025_receivables | 8 | 6: public.check_payment, public.check_receipt, public.document_transition_allowed, public.ledger_integrity… | +6 / ~0 / −0 | — | public.payments (+3 col.); public.permissions 34→37 filas; public.role_permissions 79→85 filas |
| 0026_bank_reconciliation | 9 | public.ledger_post_payment | +7 / ~0 / −0 | — | public.payments (+1 col.); public.permissions 37→42 filas; public.role_permissions 85→93 filas |
| 0027_statements_budgets | 6 | — | +4 / ~0 / −0 | — | public.permissions 42→44 filas; public.role_permissions 93→96 filas |
| 0028_document_studio | 9 | — | +8 / ~0 / −0 | — | public.permissions 44→49 filas; public.role_permissions 96→108 filas; storage.buckets 3→4 filas |
| 0029_assistant | 8 | — | +6 / ~0 / −0 | — | public.permissions 49→51 filas; public.role_permissions 108→113 filas |
| 0030_intelligence_core | 3 | 7: public.assistant_add_message, public.assistant_consume, public.assistant_decide_action, public.assistant_finish_action… | +1 / ~0 / −0 | — | public.assistant_limits (+2 col.) |
| 0031_intelligence_insights | — | — | +0 / ~0 / −0 | — | — |
| 0032_assistant_bank_summary | — | — | +0 / ~0 / −0 | — | — |
| 0033_workforce_hr | 8 | 6: public.request_leave, public.wf_log_row, public.wf_meal_alert_guard, public.wf_rules… | +15 / ~1 / −0 | — | public.labor_jurisdictions (+2 col.); storage.buckets 4→5 filas |
| 0034_payroll | 11 | — | +10 / ~0 / −0 | — | public.permissions 51→54 filas; public.role_permissions 113→118 filas |
| 0035_crm | 14 | public.assistant_propose | +13 / ~1 / −0 | — | public.clients (+7 col.); public.permissions 54→59 filas; public.role_permissions 118→130 filas |
| 0036_workforce_access_check | 1 | public.claim_employee_access, public.create_employee_access, public.revoke_employee_access | +0 / ~0 / −0 | — | — |
| 0037_studio_branches | — | public.studio_data, public.studio_finalize | +0 / ~0 / −0 | — | — |
| 0038_studio_finance | — | 5: public.studio_check_refs, public.studio_data, public.studio_finalize, public.studio_record… | +0 / ~0 / −0 | — | — |
| 0039_catalog | 3 | — | +2 / ~0 / −0 | — | public.permissions 59→61 filas; public.role_permissions 130→135 filas |
| 0040_assistant_finance | — | public.assistant_propose | +0 / ~0 / −0 | — | — |
| 0041_studio_advanced | — | public.assistant_propose, public.studio_valid_page | +0 / ~0 / −0 | — | — |
| 0042_banking | 10 | public.bank_record_guard | +9 / ~0 / −0 | — | public.payments (+3 col.); storage.buckets 5→6 filas |
| 0043_inventory | 30 | ba_private.bank_verify | +23 / ~0 / −0 | — | public.permissions 61→64 filas; public.role_permissions 135→143 filas |
| 0044_pos | 32 | — | +20 / ~0 / −0 | — | public.permissions 64→68 filas; public.role_permissions 143→153 filas |
| 0045_platform_stabilization | 2 | — | +1 / ~0 / −0 | — | — |
| 0046_assistant_action_kinds | 1 | public.assistant_propose | +0 / ~0 / −0 | — | — |
| 0047_assistant_writes | 1 | public.assistant_decide, public.assistant_propose | +1 / ~0 / −0 | — | public.assistant_action_kinds 6→11 filas |
| 0048_scheduler | 2 | public.recurring_generate | +1 / ~0 / −0 | — | — |
| 0049_assistant_operations | — | — | +0 / ~0 / −0 | — | public.assistant_action_kinds 11→19 filas |
| 0050_scheduler_controls | 1 | public.scheduler_run | +1 / ~0 / −0 | — | — |
| 0051_inventory_ledger | 1 | — | +1 / ~0 / −0 | — | — |
| 0052_mfa | — | 12: public.accept_invitation, public.account_deletion_cancel, public.account_deletion_request, public.claim_employee_access… | +162 / ~0 / −0 | — | — |
| 0053_definer_helper_scope | — | 13: ba_private.pos_available, public.bank_rec_closed, public.bill_status, public.category_active… | +0 / ~0 / −0 | — | — |

Resumen:

- **Valores de datos existentes**: ninguna migración cambia valores de filas existentes. El contenido cambia por
  (a) **columnas nuevas** con su valor por defecto (p. ej. `memberships.status`, 9 columnas de suscripción, 7 de
  clientes), (b) filas nuevas en catálogos (`permissions`, `role_permissions`, planes, `assistant_action_kinds`) y
  (c) buckets de Storage. Las sentencias de nivel superior que escriben (revisión estática) solo tocan esos catálogos o
  tablas creadas por migraciones anteriores (vacías en Production: POS en 0045, tipos de acción en 0049). El ensayo
  solo cubre las filas del fixture: el ensayo con la **copia real** (§5.3) sigue siendo obligatorio.
- **Permisos**: 0005 cambia el ACL de las 8 tablas existentes (quita `TRUNCATE` y privilegios sobrantes); 0008 limita
  `can_edit_company_profile`; la matriz `role_permissions` crece hasta 153 en 0044 y **no cambia** en 0045–0053.
- **RLS**: 0005 sustituye 14 políticas antiguas por 10; 0007 sustituye 11 de Storage por 2; 0014a redefine 24;
  0052 añade **162 políticas RESTRICTIVAS** (`ba_mfa_required`).
- **Funciones existentes redefinidas** con impacto directo en los módulos: 0052 (12, entre ellas `has_permission`,
  `is_company_member`, `has_company_role`, `create_company`, `accept_invitation`, `transfer_ownership`) y 0053 (13
  auxiliares: `invoice_paid`, `bill_status`, `inventory_on_hand`, `ledger_base_currency`, `payroll_run_published`…).
- **Restricciones**: 0006 cambia la FK de pagos → documentos (sin cascada); 0015 redefine `documents_status_check`;
  0045 elimina las FK `payments.created_by` y `companies.created_by` (borrar un usuario no borra registros financieros).

### 13.4 Esquema actual de Production frente al esquema final esperado

Forma inspeccionada (reproducción local) frente al final tras 0053, en los esquemas `public`, `ba_private`, `ba_meta`,
`storage` y `auth`:

| Objeto | Hoy | Final | Nuevos | Cambiados | Eliminados |
|---|---|---|---|---|---|
| Tablas / vistas / secuencias | 13 | 223 | 210 | 8 (ACL) | 0 |
| Columnas | 119 | 2 035 | 1 916 | 0 | 0 |
| Funciones | 8 | 526 | 518 | 4 | 0 |
| Políticas RLS | 34 | 386 | 377 | 9 | 25 |
| Triggers | 0 | 189 | 189 | 0 | 0 |
| Restricciones | 52 | 1 322 | 1 272 | 2 | 2 |
| Índices | 34 | 476 | 442 | 0 | 0 |
| Esquemas | 3 | 4 (`ba_private`) | 1 | 0 | 0 |

- **Eliminado de lo actual**: las 25 políticas antiguas — 14 de tabla (12 `*_own_company` de clientes, documentos y
  pagos, y 2 de la auditoría de borrado) y 11 de Storage (`kgntv7_*`, `company_assets_*` y otras) —, sustituidas por
  las de 0005 / 0007; las FK
  `payments_created_by_fkey` y `companies_created_by_fkey` (0045). Ninguna columna ni tabla actual se elimina.
- **Cambiado de lo actual**: ACL de las 8 tablas; `can_edit_company_profile`, `create_company`, `has_company_role` e
  `is_company_member`; `documents_status_check` y la FK de pagos → documentos.
- No existe todavía una fotografía real del catálogo de Production con este nivel de detalle: la inspección §4 compara
  una línea base resumida. **Pendiente**: ejecutar la misma fotografía (solo lectura) en Production y compararla con
  `snap_0004.tsv` del ensayo antes de empezar.

### 13.5 Respaldo, restauración y validación

**Antes de la fase 3** (además de §4 y §5, que siguen vigentes):

1. Respaldo verificado con `backup.sh` (restauración real, mismas filas, mismas sumas de contenido, cifrado).
2. `inspect_migration_state.sql`: 0005–0045 `applied`, nada `PARTIAL`.
3. Recuento de factores MFA ya inscritos (`auth.mfa_factors` verificados): si algún usuario tiene un factor y la app
   de ese momento no pide el segundo paso, 0052 le cerraría el acceso → la app con MFA debe estar desplegada antes de
   0052.
4. Ensayo de la fase 3 sobre la copia restaurada de Production (como el escenario 53 + `rehearse-0005-0053.sh`).

**Tras cada migración de la fase 3** (valores medidos en el ensayo, todos los esquemas anteriores):

| Tras | Tablas | Funciones | Políticas | `ba_mfa_required` | Tipos de acción | Matriz |
|---|---|---|---|---|---|---|
| 0045 (punto de partida) | 217 | 499 | 220 | 0 | — | 153 |
| 0053 | 217 | 501 | 220 | 0 | — | 153 |
| 0046 | 218 | 502 | 220 | 0 | 6 | 153 |
| 0047 | 219 | 505 | 221 | 0 | 11 | 153 |
| 0048 | 221 | 510 | 222 | 0 | 11 | 153 |
| 0049 | 221 | 511 | 222 | 0 | 19 | 153 |
| 0050 | 222 | 516 | 223 | 0 | 19 | 153 |
| 0051 | 223 | 522 | 224 | 0 | 19 | 153 |
| 0052 | 223 | 526 | 386 | 162 | 19 | 153 |

(Recuentos en `public`, `ba_private`, `ba_meta`, `storage` y `auth`. Medidos en el ensayo con el orden canónico; con
0053 primero, cada fila posterior suma las 2 funciones nuevas de 0053 (la única diferencia: 0053 no crea tablas ni
políticas) y el estado final es idéntico (C1). En Production los de `storage` / `auth`
pueden diferir por objetos propios de Supabase: comparar **diferencias** entre pasos, no valores absolutos.)

Además en cada paso: sumas de contenido de las 8 tablas con datos de hoy **sin cambios**; ningún tipo de acción fuera
de borrador / escritura / importante; respaldo DESPUÉS.

**Recuperación**: rollback en orden inverso (demostrado en D: vuelve exactamente a 0045). Los rollbacks se niegan si el
módulo ya tiene datos (acciones, correos registrados, envío automático encendido, asientos de inventario); en ese
caso se apaga la función desde la app o se restaura el respaldo.

### 13.6 Riesgos de incompatibilidad con los módulos existentes

| # | Riesgo | Mitigación |
|---|---|---|
| R7 | 0052 + usuarios con un factor MFA y una app sin el segundo paso → acceso bloqueado | Desplegar la app con MFA antes de 0052; comprobar `auth.mfa_factors` (13.5.3) |
| R8 | 0053 cambia la respuesta de 13 funciones para otra empresa (igual que un id inexistente): un módulo que dependiera del comportamiento antiguo mostraría vacío | Las 30 suites E2E pasan con 0053; en Staging, recorrido completo; rollback de 0053 inmediato y sin datos |
| R9 | 0052 redefine `has_permission` / `is_company_member`: un error afectaría a **todos** los módulos | Probado en el arnés (escenario 63) y en las 30 suites; aplicar el último, con respaldo inmediato antes |
| R10 | `vercel.json` programa el cron diario: tras 0048/0050 y el merge, sin `CRON_SECRET` responde 401 | Las tareas están apagadas por empresa por defecto; configurar `CRON_SECRET` solo cuando se decida activarlas |
| R11 | Sin clave de Anthropic ni modelos aprobados, el asistente responde «no configurado» o se niega | Esperado: la IA se activa después (plan de lanzamiento §1) |
| R12 | El código antiguo de `main` sobre 0046–0053 no se ha probado | Igual que R2: la fase 3 va con el código nuevo desplegado |
| R13 | Los recuentos de 0052 dependen de las tablas existentes: si Production tuviera tablas propias con `company_id`, recibirían también `ba_mfa_required` | La fotografía previa (13.4) lo detecta; revisar antes de 0052 |

### 13.7 Herramientas de Production ampliadas a la fase 3 (2026-12-11, local, sin ejecutar en Production)

| # | Pieza | Qué hace ahora |
|---|---|---|
| 1 | `scripts/production/lib.sh` | `PHASE3` = `0053 → 0046 → 0047 → 0048 → 0049 → 0050 → 0051 → 0052`; `prod_order` = `ORDER` de Staging hasta 0045 + `PHASE3` (47); `prod_phase`, `is_phase3`; `KINDS_AFTER` (tipos de acción esperados tras cada paso). `apply-migrations.sh` (Staging) no cambia de comportamiento |
| 2 | `supabase/inspect/inspect_migration_state.sql` | Filas 0046–0053 (entre marcadores `[phase 3 detections]`) con estado `applied` / `not applied` / `PARTIAL`. Corrige además tres detecciones que daban `PARTIAL` falso tras 0046 / 0052 (0005, 0040, 0041), con el mismo texto que la copia de Staging |
| 3 | `scripts/production/migrate.sh` | Acepta las 8 migraciones; la fase 3 exige la decisión de la fase 2 **y** `PHASE3_APPROVED=yes`; 0052 exige además `MFA_APP_READY=yes`. Tras cada paso: tipos de acción (`KINDS_AFTER`) y matriz 153, además de las comprobaciones existentes |
| 4 | `scripts/production/rehearse-local.sh` | 47 pasos; después de 0045 la siguiente es 0053; tras 0052 nada pendiente y las 8 detectadas como aplicadas; 162 políticas MFA; rechazos de fase 3 sin aprobación y de 0052 sin `MFA_APP_READY` |
| 5 | `.github/workflows/production-migrate.yml` | Pasa `PRODUCTION_PHASE3_APPROVED` y `PRODUCTION_MFA_APP_READY` (variables del Environment `production`); las etiquetas `production:plan:<m>` / `production:migrate:<m>` aceptan las 8 nuevas |
| 6 | `supabase/inspect/inspect_catalog_snapshot.sql` | Recuentos del catálogo (relaciones, funciones, políticas, restrictivas, disparadores) y tablas públicas que **ninguna** migración crea (riesgo R13) |
| 7 | `supabase/inspect/inspect_mfa_factors.sql` + `inspect.sh` §7 | ¿Hay usuarios con un factor MFA verificado? y ¿hay tablas desconocidas? Solo sí/no (`BLOCKER`), sin recuentos en el registro público |

Defecto corregido de paso: con `pipefail`, `prod_order | grep -q` podía fallar por SIGPIPE y rechazar migraciones
válidas; ahora la comprobación lee la lista completa (`grep -qx … <<<"$(prod_order)"`), y una prueba lo impide.

Ensayos (locales, PostgreSQL desechable): procedimiento de Production 33/0 (47 pasos), camino 0005–0053 17/0,
fase 1 del propietario 80/0, Staging 0046–0053 132/0; unitarias 1209/0. Resultados: `docs/TECHNICAL_AUDIT_PRE_LAUNCH.md` §7.

Variables nuevas del Environment `production` (las crea el propietario solo cuando decida): `PRODUCTION_PHASE3_APPROVED`
(`yes`) y `PRODUCTION_MFA_APP_READY` (`yes`, cuando la app desplegada pida el segundo factor).

### 13.8 Autorizaciones adicionales (cada una por separado)

1. Revisar las herramientas de 13.7 (ampliadas y ensayadas en local el 2026-12-11) y publicarlas (commit + CI).
2. Fotografía de catálogo y recuento MFA en Production (solo lectura).
3. Ensayo de la fase 3 sobre la copia restaurada de Production.
4. Fase 3, migración por migración, con respaldo antes y después.
