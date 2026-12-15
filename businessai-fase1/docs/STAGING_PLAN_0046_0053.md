# Plan de aplicación en Staging · borradores 0046–0053 (orden 0053 → 0046 … 0051 → 0052)

Estado: **plan preparado y ensayado solo en local** (revisado 2026-12-08: dependencias reales comprobadas en el
código de cada borrador; E2E 30/30 con 0053; **2026-12-11: orden de Staging alineado con la fase 3 de Production,
`0053 → 0046 → 0047 → 0048 → 0049 → 0050 → 0051 → 0052`**, ver §1). Nada de esto se ha ejecutado en Staging ni en Production.
Cada paso necesita la autorización escrita del propietario. Production (`rugqcumiuqrjbfwpuslm`) queda fuera de este plan.

> **Actualización 2026-12-11 — 0054 va primero.** Por decisión del propietario, la migración exclusiva de Staging
> `0054_ai_spend_guard` (control de gasto de IA de la Preview, tope US$4.50) se aplica **antes** que este plan, justo
> después de 0045, con su propia etiqueta `staging:migrate-0054` y su autorización. El orden de Staging tras 0045 es
> `0054 → 0053 → 0046 → 0047 → 0048 → 0049 → 0050 → 0051 → 0052`; los pasos de este plan no cambian, pero el primero
> (0053) solo puede aplicarse con 0054 ya aplicada (la guarda del workflow exige que el pendiente sea exactamente el
> aprobado). 0054 no forma parte del plan de Production. Ensayo: `scripts/staging/rehearse-0046-0053.sh` (incluye
> 0054 como primer paso y en la recuperación A como último rollback). Detalle: `docs/MIGRATIONS.md` (fila 0054) y
> `docs/ASSISTANT.md` (control de gasto).

> **Actualización 2026-12-13 — punto de partida real: 44 registros, y respaldos por etiqueta.** 0054 ya está aplicada
> en Staging (run 49035002096; respaldo posterior run 49036167393). `staging:check` del 2026-12-13 (run 49081036996,
> commit `0dfcd5e`) lo confirma: `No pending migrations.` y los 8 borradores retenidos en el orden de §1. Por eso los
> números de este plan son: punto de partida **44**, respaldo previo `staging:backup-44`, registros **45 → 52** en los
> pasos 0053 … 0052 y **52** al final. El respaldo ya no se pide con un push a `scripts/staging/backup-request.txt`
> (cada push despliega la Preview): lo inicia **solo el propietario** con la etiqueta `staging:backup-NN` (§3).

## 0. Punto de partida

| | Estado |
|---|---|
| Staging | 0001–0045 y **0054** aplicadas (0045: Staging #48, run 44214925217; 0054: run 49035002096). `ba_meta.applied_migrations` = **44** filas. Matriz `role_permissions` = **153**. |
| Migraciones | `supabase/migrations/0046…0053` + `supabase/rollback/0046…0053_rollback.sql` (promovidas en E3, ver §2). Todas llevan `STAGING-GATE`: Staging no aplica ninguna sin su etiqueta; el plan de Production termina en 0045 (`PROD_LAST`). |
| Ensayo local | `scripts/staging/rehearse-0046-0053.sh` (`npm run staging:rehearse:0046`) → **134 aprobadas, 0 fallidas** en el orden de §1 (2026-12-11, ver §6). |
| Arnés SQL | `npm run test:db`: escenarios 62 (cadena 0046–0051 + rollbacks), 63 (0052) y 64 (0053). |

## 1. Orden exacto y dependencias

Una migración por ejecución, en este orden — **el mismo que la fase 3 de Production** (`scripts/production/lib.sh`
`PHASE3`; el bloque `STAGING_ONLY` de `scripts/staging/apply-migrations.sh` lo sigue y una prueba exige que sean
iguales), de modo que Staging ensaya exactamente la secuencia que se usará en Production. Ningún borrador añade
permisos: la matriz sigue en 153 en todos los pasos.

| # | Borrador | Necesita | Qué añade | Rollback (se niega si…) |
|---|---|---|---|---|
| 1 | `0053_definer_helper_scope` | 0001–0045 (lo comprueba al empezar); independiente de 0046–0052 → **primero** | **Corrección de seguridad:** 12 funciones auxiliares (`invoice_paid`, `bill_status`, `inventory_on_hand`, `ledger_base_currency`, `payroll_run_published` y 7 más) responden solo dentro de los permisos de quien llama; a otra empresa, lo mismo que para un id inexistente | — (sin datos; restaura los cuerpos anteriores) |
| 2 | `0046_assistant_action_kinds` | 0029/0030/0041, 0014a | Tabla `assistant_action_kinds`: el asistente propone acciones según una tabla, no una lista fija | …0047 o 0049 siguen aplicadas, o existen acciones de tipos posteriores |
| 3 | `0047_assistant_writes` | 0046, 0015 | Niveles «escritura» e «importante», confirmación reforzada (`assistant_decide_strong`), registro `document_emails` | …0049 sigue aplicada, existen acciones de esos niveles o hay correos registrados |
| 4 | `0048_scheduler` | 0024, 0025, 0014a | `scheduler_run`, `scheduler_runs`, gastos recurrentes, seguimiento de cobros, recordatorios (todo apagado por defecto) | …0050 sigue aplicada, o el envío automático está encendido o hay una pasada enviando |
| 5 | `0049_assistant_operations` | 0046 + 0047 | Acciones del asistente para inventario (borrador de OC), personal y cuentas por pagar | …existen acciones de esos tipos |
| 6 | `0050_scheduler_controls` | 0048 | `scheduler_settings` por empresa (tareas apagadas por defecto), «Ejecutar ahora», facturas vencidas | — |
| 7 | `0051_inventory_ledger` | 0023, 0043, 0044 | Contabilidad del inventario (asientos de costo de ventas), apagada por empresa hasta activarla | …hay asientos de inventario en el libro (en ese caso se apaga la función en vez de revertir) |
| 8 | `0052_mfa` | 0014a, 0045, `auth.mfa_factors`; **después de 0046–0051** (ver abajo) | La base de datos exige el segundo factor a quien lo activó (helpers, funciones de cuenta y una política RESTRICTIVA `ba_mfa_required` por tabla) | — (los factores quedan en Supabase Auth) |

**Dependencias comprobadas en el código (2026-12-08):**
- Cadenas: 0046 → 0047 → 0049 y 0048 → 0050. Cada borrador lo comprueba al empezar (`raise exception 'BA00NN: requires …'`)
  y no cambia nada si falta su base.
- **0052 debe ir después de 0046–0051:** su política RESTRICTIVA `ba_mfa_required` se crea en las tablas con
  `company_id` / `user_id` que **existen al aplicarla** (y su autochequeo lo exige). Una tabla creada por un borrador
  aplicado después quedaría sin esa capa (seguiría protegida por los helpers con `mfa_ok`, pero sin la defensa en
  profundidad). Por eso el orden de §1 no se altera salvo para 0053.
- **0053 no crea tablas ni redefine nada que otro borrador redefina:** ninguna de sus 15 funciones (12 públicas +
  `ba_private.pos_available`, `inv_on_hand`, `helper_trusted`) aparece en 0046–0052, así que su posición no cambia el
  resultado y ningún rollback de otro borrador deshace su corrección.
- La app (Preview) funciona **con y sin** cada borrador: las suites E2E sin borradores pasan contra 0001–0045.

**Por qué este orden (análisis de dependencias, 2026-12-11):**
- **0053 primero:** solo depende de 0001–0045 (su precondición comprueba `account_deletion_requests` de 0045) y no
  comparte ninguna función redefinida con 0046–0052, así que conmuta con todas (ensayo C1 de
  `scripts/production/rehearse-0005-0053.sh`: estado final idéntico al del orden numérico). Al ir primero, la
  corrección de seguridad llega antes y no depende de que se apliquen las demás.
- **0046 → 0047:** las dos redefinen `assistant_propose`; 0047 exige 0046. **0049** exige 0046 y 0047.
- **0048 → 0050:** las dos redefinen `scheduler_run`; 0050 exige 0048. **0051** depende solo de 0023/0043/0044.
- **0052 al final:** su política RESTRICTIVA `ba_mfa_required` solo cubre las tablas que existen al aplicarla; 0046,
  0047, 0048, 0050 y 0051 crean tablas, así que van antes (ensayo C2: con 0052 antes, el resultado difiere).
- Las llamadas a `has_permission` / `is_company_member` que 0052 redefine se resuelven al ejecutarse (mismo oid,
  `create or replace`): no imponen orden.

**Rollback:** el orden inverso exacto, `0052 → 0051 → 0050 → 0049 → 0048 → 0047 → 0046 → 0053`. Aplicar una etiqueta
posterior antes de tiempo no aplica nada (por ejemplo `staging:migrate-0046` antes de 0053): el ensayo lo comprueba.

## 2. Precondiciones (todas antes del paso 1)

1. **Autorización escrita por migración**, una por ejecución y en el orden de §1.
2. **Commit de promoción (E3): preparado y verificado en local, SIN commit ni push** (requiere autorización). Contenido:
   - `supabase/drafts/00NN_*.sql` → `supabase/migrations/`, `00NN_rollback.sql` → `supabase/rollback/`; `supabase/drafts/` desaparece;
   - los ocho nombres, en el orden de §1, en un bloque **`STAGING_ONLY=( … )`** de `scripts/staging/apply-migrations.sh`, añadido a `ORDER`
     al ejecutarse (`ORDER+=("${STAGING_ONLY[@]}")`). El bloque `ORDER=( … )` sigue terminando en 0045 y es lo único que
     lee el plan de Production (`scripts/production/lib.sh`), que añade 0046–0053 como su propia fase 3 (`PHASE3`, mismo orden);
   - etiquetas `staging:migrate-0046` … `staging:migrate-0053` en `.github/workflows/staging.yml` (condición del job,
     `MODE`, `DO_STRIPE/DO_VERCEL/DO_TESTS` apagados, `SINGLE_RUN`, `SINGLE_DRAFT` con el nombre exacto); su guarda lee
     `ORDER` y `STAGING_ONLY`;
   - los ocho casos en `scripts/staging/verify-step.sh` (matriz 153, objetos, nada posterior **en el orden de Staging** registrado, programador
     apagado, `ba_mfa_required` en cada tabla, 12 ayudantes sin `anon`);
   - **`supabase/inspect/inspect_migration_state_staging.sql`** (nuevo, solo Staging): copia de la consulta de Production
     con tres detecciones corregidas. **Hallado por el ensayo:** con la consulta de Production, después de 0046 Staging
     vería 0040 «not applied» y 0041 «PARTIAL» (0046 sustituye la comprobación de tipos por una clave foránea), y después
     de 0052 vería 0005 «PARTIAL» (cuenta la política `ba_mfa_required`); el paso `1·verify` fallaría justo después de
     aplicar 0046. Solo el paso `1·verify` de Staging y el ensayo usan la copia; Production sigue con
     `inspect_migration_state.sql` **sin cambios**. Una prueba exige que la copia sea exactamente el archivo de Production
     más esos tres cambios, y la salida es idéntica en la base vacía y tras cada migración 0001→0045 (43/43 estados);
   - **hallado por los tests** — 0048 no tenía `begin;`/`commit;` (un fallo a mitad dejaría un estado parcial): ahora es
     una transacción; 0048, 0052 y 0053 llevan `set local lock_timeout = '5s'` como el resto; los rollbacks de 0048 y
     0049 también son una transacción;
   - `supabase/tests/local/run.sh`, `tests/staging-scripts.test.ts`, `tests/migrations-sequence.test.ts`,
     `tests/assistant-actions.test.ts`, `tests/scheduler-controls.test.ts`, `.github/workflows/e2e-auth.yml` (solo rutas:
     la base de cada suite sigue siendo `ORDER`, hasta 0045, y cada suite añade sus migraciones como antes) y rutas en
     comentarios y documentación.
   - **Production intacto:** ningún archivo de `scripts/production/`, ni `inspect_migration_state.sql`, ni ningún
     workflow `production-*.yml` cambia.
3. **Ya corregido en esta rama** (necesario para que la promoción funcione; ver §7): cabecera `STAGING-GATE` de 0048,
   `verify_after_migrations.sql` y `verify_0014a.sql` compatibles con la política restrictiva de 0052.
4. **Verde con el commit a usar:** CI, `e2e-auth.yml` (30 suites; todas con 0053), `npm run test:db` y
   `npm run staging:rehearse:0046` (este ensayo).
5. **Supabase Auth de Staging:** Authentication → Multi-Factor → TOTP habilitado (por defecto lo está). La tabla
   `auth.mfa_factors` existe en todo proyecto de Supabase; 0052 se niega a aplicarse si no la encuentra.
6. **App:** la Preview desplegada es la versión de esta rama. La app funciona con y sin los borradores (las suites
   E2E corren casi todas sin ellos); aun así, desplegar la app **antes** del paso 1 y no revertirla mientras haya
   borradores aplicados.
7. Variables opcionales (no las necesita ninguna migración): `RESEND_API_KEY` + `EMAIL_FROM` (correos de 0047/0048),
   `CRON_SECRET` + programación de `/api/cron/run` (0048/0050). Ver `docs/LAUNCH_VALIDATION.md` §1.

### Environment staging (propuesta evaluada, no aplicada)

**Hoy:** los secretos de Staging (`STAGING_DB_URL`, la clave de servicio, los tokens de configuración, etc.) son
secretos **de repositorio**. Cualquier workflow de cualquier rama de este repositorio puede leerlos, aunque los 14
workflows de Staging sean solo del propietario (`docs/STAGING_STATUS.md` §8 A.4). Quien pueda subir un workflow
nuevo a una rama podría leerlos.

**Propuesta:** el mismo modelo que `production`:
1. **El propietario** crea en *Settings → Environments* dos entornos:
   - **`staging`**, con revisor obligatorio (el propietario). Recibe los secretos que escriben o leen datos:
     `STAGING_DB_URL`, `STAGING_SUPABASE_SERVICE_ROLE_KEY`, `STAGING_SUPABASE_CONFIG_WRITE_TOKEN`,
     `STAGING_BACKUP_PASSPHRASE`, `STRIPE_TEST_SECRET_KEY`, `VERCEL_TOKEN` y los demás que usan esos workflows.
   - **`staging-read`**, sin revisor y con ramas restringidas. Recibe solo los tokens de lectura que usa la
     comprobación semanal (`staging-auth-health.yml`), para que la ejecución programada no espere una aprobación.

   Los valores se pegan de nuevo en cada entorno: GitHub no copia secretos, y nunca pasan por el chat.
2. Los workflows declaran `environment: staging` (o `staging-read`) y tienen **un job previo sin secretos** que
   comprueba con `gh api …/environments/staging` que el entorno existe y exige un revisor. Si no, se detiene
   (`production-inspect.yml` ya lo hace). Ese job previo es necesario porque GitHub **crea sin protección** un
   entorno que un workflow nombra y que no existe.
3. Se comprueba con `staging:check` (aprobación en *Actions → Review deployments*).
4. **El propietario** borra los secretos de repositorio equivalentes.

**Qué gana:** los secretos solo llegan a un job que declara el entorno y pasa su aprobación. Un workflow ajeno ya
no los ve, y cada ejecución con escritura exige un segundo clic del propietario, fuera de las etiquetas.

**Costes y límites:**
- Cada ejecución de `staging` (también `staging:check` y los respaldos) espera una aprobación.
- En un repositorio de una sola persona, el propietario aprueba sus propias ejecuciones. *Prevent self-review* debe
  quedar **desactivado**, o nadie podría aprobar.
- La aprobación también puede darse por API con la cuenta del propietario. Por tanto, frente a una sesión que actúe
  con esa cuenta, el control sigue siendo la autorización escrita.
- Hasta que se cumplan los pasos 1 y 4, el cambio de workflows no aporta protección. Por eso se prepara **después**
  de que el entorno exista, en un paso aparte.
- La regla de ramas para eventos `pull_request` (rama de cabecera o `refs/pull/N/merge`) se debe comprobar en
  GitHub antes de confiar en ella.

## 3. Respaldo (antes del paso 1)

1. Supabase → Database → Backups: anotar la hora de la última copia y si hay PITR.
2. `staging-backup.yml`: etiqueta **`staging:backup-44`** en el PR, puesta **por el propietario** (cualquier otra
   etiqueta, persona, fork o PR cerrado no inicia nada; un push tampoco). `backup.sh` en solo lectura. **Esperado:**
   guardas OK, marca `staging`, `ba_meta.applied_migrations` = **44** (última `0054_ai_spend_guard`), restauración
   real en el runner con todas las tablas con el mismo número de filas, y artefacto con **solo** archivos cifrados
   (`*.dump.enc`, `details.tar.enc` con `manifest.txt` + `counts-live.tsv`) y `checksums.txt`. El número esperado
   lo da la etiqueta (`backup.sh` se niega a correr sin él). Después de cada paso, `staging:backup-45` … `52`.
3. Volcado lógico propio del propietario, fuera del repositorio y cifrado (`supabase/RUNBOOK.md` §1).

## 4. Ejecución, paso a paso

**Antes:** etiqueta `staging:check` (solo lectura: `DRY_RUN=1 VERIFY_0014A=1`). Salida esperada exacta tras la
promoción: `Environment marker: staging` · `No pending migrations.` · `Held (draft not approved …): 0053_definer_helper_scope 0046_assistant_action_kinds
0047_assistant_writes 0048_scheduler 0049_assistant_operations 0050_scheduler_controls 0051_inventory_ledger 0052_mfa` ·
las 16 políticas de Storage · `verify_0014a: OK` · `DRY_RUN=1: nothing applied.`
`staging:check` **no** imprime el número de registros, la matriz `role_permissions` ni `verify_after_migrations`
(eso lo hace el paso `1·verify`, solo en modo `migrate`). «No pending» sin `~ … changed` sí prueba que las 44
migraciones de `ORDER` hasta 0054 están registradas con el mismo SHA-256. El número exacto de registros (44) lo
confirma el respaldo de §3 (`staging:backup-44`); la matriz (153), el primer `verify-step` (0053).

**Resultado real (E1, 2026-12-08, Staging run #95, `47969482896`, commit 68183b1, antes de la promoción):**
`Environment marker: staging` · `No pending migrations.` · sin `Held` ni `~ changed` · 16 políticas de Storage
(incluidas las 3 de `Banking-evidence`) · `verify_0014a: OK` · `DRY_RUN=1: nothing applied.` Preview aislada en
Staging (variables propias, no compartidas con Production; `/login` 200); Auth: hay al menos un usuario confirmado (la cifra no se publica). Stripe y
Vercel: solo plan (nada escrito).
**Resultado real (E1, 2026-12-13, Staging run #98, `49081036996`, commit `0dfcd5e`, con 0054 aplicada):**
`Environment marker: staging` · `No pending migrations.` · `Held: 0053_definer_helper_scope 0046_assistant_action_kinds
0047_assistant_writes 0048_scheduler 0049_assistant_operations 0050_scheduler_controls 0051_inventory_ledger 0052_mfa`
· 16 políticas de Storage · `verify_0014a: OK` · `DRY_RUN=1: nothing applied.` Preview aislada en Staging (`/login`
200); Auth: hay al menos un usuario confirmado (la cifra no se publica). Stripe y Vercel: solo plan (nada escrito).
Cualquier `~ <migración> changed since it was applied` o una migración ≤ 0045 (o 0054) en `Pending` = **parar**.

**Cada paso** (etiqueta `staging:migrate-00NN`, nunca «Run workflow» manual). Desde 2026-12-13 `staging.yml` solo arranca
cuando el remitente del evento es **el propietario** del repositorio (condición del job y primer paso de guarda): una
etiqueta puesta por otra persona o por un bot no inicia nada; lo mismo para una ejecución manual.

| Paso | Salida esperada del run | Registros | Comprobación adicional (verify-step) |
|---|---|---|---|
| 0053 | `OK: dry run lists exactly 0053_…` · `→ applying 0053_definer_helper_scope` · `up to date and verified` · `verify_0014a: OK` | 45 | `ba_private.helper_trusted`, `ba_private.inv_on_hand`; ninguna función auxiliar ejecutable por `anon` |
| 0046 | ídem | 46 | tabla `assistant_action_kinds` |
| 0047 | ídem | 47 | `document_emails`, `assistant_decide_strong` |
| 0048 | ídem | 48 | `scheduler_runs`, `scheduler_run` |
| 0049 | ídem | 49 | tipo `inventory_po_draft` en `assistant_action_kinds` |
| 0050 | ídem | 50 | `scheduler_settings`, `scheduler_set_job`; ninguna empresa con tareas encendidas |
| 0051 | ídem | 51 | `inventory_ledger_settings`, `inventory_ledger_status` |
| 0052 | ídem | 52 | `mfa_session_status`; `ba_mfa_required` en cada tabla con `company_id` / `user_id` |

En todos: matriz `role_permissions` = 153; recuentos de empresas / membresías / clientes / documentos / pagos sin cambios:
el workflow los lee (solo lectura) antes de aplicar, los guarda en el directorio temporal del runner y `verify-step.sh`
los **compara** después; el log solo muestra `PASS: business row counts unchanged` o `FAIL` con el nombre de la tabla,
**nunca las cifras** (el repositorio y sus logs son públicos).

**Entre pasos:** si una salida no coincide exactamente, **parar** y no poner la siguiente etiqueta.

## 5. Comprobaciones posteriores (después de 0052, el último paso)

1. `staging:check`: `No pending migrations.`, 52 `✓`, `verify_after_migrations` igual que antes, `verify_0014a: OK`.
2. `staging-backup.yml` otra vez (etiqueta `staging:backup-52`) y conservar el artefacto.
3. `staging:test` (humo, Stripe TEST, RLS contra Staging, capturas, enlaces de Auth).
4. Pruebas de aceptación de `docs/LAUNCH_VALIDATION.md` §3, como mínimo: asistente (A-1…A-8), programador (S-1…S-4),
   MFA (M-1…M-9), alcance de las funciones auxiliares (H-1…H-3) e inventario contable (I-4).

## 6. Recuperación ante errores

| Situación | Qué hacer |
|---|---|
| Un paso falla **antes** de escribir (guardas, plan distinto) | Nada que revertir: el script se detiene sin cambios. Revisar la salida y repetir con autorización. |
| Falla dentro de la migración | Cada borrador es una transacción (`begin … commit`): no queda nada a medias. El registro no se escribe. |
| Aplicado, pero `verify-step` o la app fallan | **A. Rollback** con el procedimiento de §6.1 (un paso por etiqueta, en orden inverso `0052 → … → 0046 → 0053 → 0054`, solo de lo aplicado). Los rollbacks se niegan (sin cambiar nada) si una migración posterior sigue registrada o si ya hay datos del módulo; en ese caso, apagar la función desde la app en lugar de revertir. **Nunca** `psql -f` a mano seguido de un `delete` aparte: si el segundo paso falla, el registro queda desalineado. |
| Daño mayor o datos afectados | **B. Restaurar** el volcado del §3 en una base vacía (`pg_restore --no-owner --no-acl`), o la copia / PITR de la plataforma. |
| 0053 rechaza algo legítimo (una pantalla muestra vacío un saldo o una existencia que el usuario sí puede ver) | Revertir solo 0053 (`0053_rollback.sql`, sin datos, inmediato) y reportar el caso; ningún otro borrador depende de 0053. |
| Usuarios bloqueados por MFA tras 0052 | Revertir 0052 es inmediato (sin datos) y deja la app pidiendo el código, pero sin que la base de datos lo exija. Para una sola persona, tras verificar su identidad: `scripts/ops/mfa-reset.mjs` (simulación primero; `--apply --confirm`) o Supabase → Authentication → usuario → borrar su factor (`docs/MFA.md` § «Recuperación»). |

**Ensayado en local** (`scripts/staging/rehearse-0046-0053.sh`, 134 / 0, 2026-12-11, orden de §1): Staging 0001–0045 reconstruido con el
`apply-migrations.sh` real y los refs fijados; promoción en una copia temporal; los ocho borradores aplicados uno
por ejecución (dry run exacto, nada escrito en el dry run, aplicación sola, `verify_0014a` OK, registros +1,
matriz 153, objetos presentes, datos intactos); aprobar 0049 o 0052 solos no aplica nada; la etiqueta de 0046 antes
de 0053 se detiene sin escribir; el orden de Staging es igual a `PHASE3` de Production; estado final (RLS, MFA
`aal1` / `aal2`, programador apagado); **recuperación A** 0052 → … → 0046 → 0053 con huella del catálogo idéntica a 0045 y los
ocho retenidos otra vez; rollback fuera de orden rechazado; **recuperación B** con `pg_restore`: catálogo y datos
idénticos.

Ejecutar: `PSQL_ADMIN="runuser -u postgres -- psql -h <socket> -p 5432 -U postgres" PG_HOST=<socket> bash scripts/staging/rehearse-0046-0053.sh`

### 6.1 Procedimiento de reversión en Staging (una migración, con su registro)

Script `scripts/staging/rollback-migration.sh <migración>`; en Staging solo lo arranca
`.github/workflows/staging-rollback.yml`, y solo cuando **el propietario** del repositorio añade la etiqueta a un
pull request abierto del propio repositorio (otro remitente, un bot, un fork o un PR cerrado no arrancan nada; un
push tampoco).

| Paso | Etiqueta (propietario) | Qué hace | Escribe |
|---|---|---|---|
| 1 | `staging:backup-NN` (NN = registros actuales) | Respaldo cifrado verificado por restauración (§3). Debe terminar en PASS. | No |
| 2 | `staging:rollback-check-00NN` | Guardas + plan: proyecto fijado, nunca Production (ref, usuario, huella), marcador `staging`, la migración es *Staging-only*, su rollback es una sola transacción, está registrada **con el mismo sha256 que el archivo**, ninguna posterior del orden de Staging registrada. Imprime `registros N → N-1`. | No |
| 3 | `staging:rollback-00NN` | Repite el paso 2 y, en **una sola transacción** (`lock_timeout 5s`): el cuerpo del rollback **y** `delete from ba_meta.applied_migrations where name = … and sha256 = …` (si no borra exactamente esa fila, excepción y nada queda). Después, comprobaciones de solo lectura. | Sí |

Comprobaciones tras el paso 3 (solo PASS / FAIL, sin cifras de negocio): el registro ya no está y hay uno menos;
`apply-migrations.sh` en simulación muestra «No pending migrations» y la migración como **primera retenida** (volver a
aplicarla exige otra vez su etiqueta `staging:migrate-00NN`); matriz de permisos 153; los objetos propios de la
migración ya no existen (para 0053: `helper_trusted`, `inv_on_hand` y ninguna función pública que los llame);
recuentos de empresas, membresías, clientes, documentos y pagos **idénticos** (comparados, nunca impresos).
Si una comprobación posterior falla, el rollback ya está confirmado: restaurar el respaldo del paso 1 (fila
«Daño mayor»). Si falla la transacción, PostgreSQL la deshace entera: ni objetos ni registro cambian.

Etiquetas: `staging:rollback-check-0046` … `0054` y `staging:rollback-0046` … `0054`. Ninguna otra.

**Ensayado en local** (`scripts/staging/rehearse-rollback.sh`, 43 / 0, 2026-12-13): Staging 0001–0045 + 0054 + 0053
con el `apply-migrations.sh` real; 15 rechazos sin ningún cambio (objetivo vacío o inválido, 0045 no es *Staging-only*,
sin confirmación o confirmando otra, URL de Production, sin ref de Production, otro usuario, otro ref de Staging, huella
de Production, sin marcador, 0046 no registrada, 0054 con 0053 registrada, sha256 distinto, rollback que falla
dentro de la transacción, archivo con dos transacciones); simulación sin cambios; rollback de 0053 → registro
idéntico al de antes de 0053 (44, mismos nombres y sha256), huella del catálogo idéntica, los 12 *helpers* y
`pos_available` con su cuerpo anterior exacto, 0053 retenida de nuevo; reaplicación de 0053 con su aprobación
(registro y catálogo idénticos a la primera vez); orden inverso 0053 → 0054 hasta el estado 0045 (43 registros,
catálogo idéntico); ninguna cifra de negocio en la salida.

Ejecutar: `PSQL_ADMIN="runuser -u postgres -- psql -h <socket> -p 5432 -U postgres" PG_HOST=<socket> bash scripts/staging/rehearse-rollback.sh`

## 7. Defectos encontrados al preparar el plan (corregidos y probados)

1. **0048 sin la línea `STAGING-GATE`.** Promovido así, cualquier ejecución de `staging:migrate` lo habría aplicado
   sin aprobación y la etiqueta de un solo borrador lo habría rechazado. Añadida la cabecera (solo comentario).
2. **`verify_after_migrations.sql` fallaba después de 0052:** contaba la nueva política restrictiva como una
   política de 0005 más y como «política de edición de pagos». Ahora los contadores de políticas cuentan solo las
   PERMISIVAS (una restrictiva nunca concede nada). En Staging y Production hoy todas son permisivas: los valores
   esperados de `RUNBOOK §3` y de los scripts de Production no cambian.
3. **`verify_0014a.sql` rechazaba la política restrictiva** como «no creada por el repositorio». Ahora acepta
   exactamente `ba_mfa_required` RESTRICTIVA, `ALL`, `{authenticated}`, con la condición exacta de 0052.
4. **Defecto de seguridad (0053):** doce funciones auxiliares `SECURITY DEFINER`, ejecutables por cualquier usuario
   con sesión, respondían para un registro de **cualquier** empresa si se conocía su id exacto (importe cobrado de una
   factura, estado de una factura de proveedor, existencias, moneda base, nómina publicada, conciliación cerrada,
   categoría activa, clase contable, si una empresa existe, y las rutas de archivos de facturas y de personal).
   Corregido en el borrador 0053 y probado (§6, `docs/LAUNCH_VALIDATION.md` §4).

## 8. Pasos externos, en orden, cada uno con su autorización

Nada de esta lista se ha ejecutado. Cada fila es una autorización separada del propietario; si una salida no es la
esperada, se para y se informa.

| # | Paso externo | Qué cambia fuera | Esperado / criterio para seguir |
|---|---|---|---|
| E0 | Commit de los cambios locales en la rama `claude/businessai-platform-audit-vjjcoc` (sin promoción todavía) y push | GitHub; **Vercel despliega la Preview** de la rama automáticamente (sigue apuntando a Supabase Staging 0001–0045) | CI y `e2e-auth.yml` (30 suites) en verde; la Preview arranca y Configuración → Integraciones no muestra «Doble de pruebas local» |
| E1 | Etiqueta `staging:check` | Nada (solo lectura) | Salida de §4 «Antes» (44 registradas con 0054); **hecho el 2026-12-13, run 49081036996, sin discrepancias** |
| E2 | Respaldo: etiqueta `staging:backup-44` (solo el propietario) + volcado propio del propietario | Artefacto cifrado (sin push ni despliegue) | §3 |
| E3 | Commit de promoción (§2.2) y push | Repositorio; la Preview se redespliega (sin cambio funcional) | CI en verde; `staging:check` lista los 8 como `Held` |
| E4…E11 | `staging:migrate-0053`, luego `staging:migrate-0046` … `staging:migrate-0052`, uno por vez (orden de §1) | **Base de datos de Staging** | Tabla de §4 en cada paso; registros 45 → 52 |
| E12 | `staging:check` + respaldo `staging:backup-52` | Artefacto | §5.1–5.2 |
| E13 | Variables de la Preview (Vercel, destino `preview`): `CRON_SECRET`; opcionales Resend / Anthropic | Vercel (solo Preview) + redeploy | Configuración → Integraciones las muestra «configuradas» |
| E14 | Secreto `STAGING_CRON_SECRET` y variable `STAGING_URL` en GitHub | GitHub | etiqueta `staging:scheduler-pass` → `HTTP 200`, `ok: true` |
| E15 | Recorrido de aceptación (`docs/STAGING_VALIDATION_RUN.md`) | Datos de prueba en Staging (cuentas QA) | Criterio de salida de `docs/LAUNCH_VALIDATION.md` §3.0 |

**Fuera de esta lista:** merge a `main` (despliega Production y activaría el cron diario de `vercel.json` sobre
Production: sin `CRON_SECRET` responde 401 y no ejecuta nada, pero es una decisión aparte), cualquier paso en
Production (`rugqcumiuqrjbfwpuslm`) y BusinessAI Create.
