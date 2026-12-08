# Plan de aplicación en Staging · borradores 0046 → 0053

Estado: **plan preparado y ensayado solo en local** (revisado 2026-12-08: dependencias reales comprobadas en el
código de cada borrador; E2E 30/30 con 0053). Nada de esto se ha ejecutado en Staging ni en Production.
Cada paso necesita la autorización escrita del propietario. Production (`rugqcumiuqrjbfwpuslm`) queda fuera de este plan.

## 0. Punto de partida

| | Estado |
|---|---|
| Staging | 0001–0045 aplicadas (0045: Staging #48, run 44214925217). `ba_meta.applied_migrations` = **43** filas. Matriz `role_permissions` = **153**. |
| Borradores | `supabase/drafts/0046…0053` + sus rollbacks. Ningún script de Staging ni de Production los ve. |
| Ensayo local | `scripts/staging/rehearse-0046-0053.sh` (`npm run staging:rehearse:0046`) → **83 aprobadas, 0 fallidas** (ver §6). |
| Arnés SQL | `npm run test:db`: escenarios 62 (cadena 0046–0051 + rollbacks), 63 (0052) y 64 (0053). |

## 1. Orden exacto y dependencias

Una migración por ejecución, en este orden. Ningún borrador añade permisos: la matriz sigue en 153 en todos los pasos.

| # | Borrador | Necesita | Qué añade | Rollback (se niega si…) |
|---|---|---|---|---|
| 1 | `0046_assistant_action_kinds` | 0029/0030/0041, 0014a | Tabla `assistant_action_kinds`: el asistente propone acciones según una tabla, no una lista fija | …0047 o 0049 siguen aplicadas, o existen acciones de tipos posteriores |
| 2 | `0047_assistant_writes` | 0046, 0015 | Niveles «escritura» e «importante», confirmación reforzada (`assistant_decide_strong`), registro `document_emails` | …0049 sigue aplicada, existen acciones de esos niveles o hay correos registrados |
| 3 | `0048_scheduler` | 0024, 0025, 0014a | `scheduler_run`, `scheduler_runs`, gastos recurrentes, seguimiento de cobros, recordatorios (todo apagado por defecto) | …0050 sigue aplicada, o el envío automático está encendido o hay una pasada enviando |
| 4 | `0049_assistant_operations` | 0046 + 0047 | Acciones del asistente para inventario (borrador de OC), personal y cuentas por pagar | …existen acciones de esos tipos |
| 5 | `0050_scheduler_controls` | 0048 | `scheduler_settings` por empresa (tareas apagadas por defecto), «Ejecutar ahora», facturas vencidas | — |
| 6 | `0051_inventory_ledger` | 0023, 0043, 0044 | Contabilidad del inventario (asientos de costo de ventas), apagada por empresa hasta activarla | …hay asientos de inventario en el libro (en ese caso se apaga la función en vez de revertir) |
| 7 | `0052_mfa` | 0014a, 0045, `auth.mfa_factors`; **después de 0046–0051** (ver abajo) | La base de datos exige el segundo factor a quien lo activó (helpers, funciones de cuenta y una política RESTRICTIVA `ba_mfa_required` por tabla) | — (los factores quedan en Supabase Auth) |
| 8 | `0053_definer_helper_scope` | 0001–0045 (lo comprueba al empezar); independiente de 0046–0052 | **Corrección de seguridad:** 12 funciones auxiliares (`invoice_paid`, `bill_status`, `inventory_on_hand`, `ledger_base_currency`, `payroll_run_published` y 7 más) responden solo dentro de los permisos de quien llama; a otra empresa, lo mismo que para un id inexistente | — (sin datos; restaura los cuerpos anteriores) |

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

0048 → 0050 y 0046 → 0047 → 0049 son cadenas. 0051, 0052 y 0053 son independientes, pero se aplican al final para
mantener un único orden. 0053 corrige un defecto de seguridad: si el propietario lo prefiere puede aplicarse
**antes** que el resto (solo cambia su posición en `ORDER`; el ensayo y el arnés lo prueban también solo sobre 0045). Aplicar una etiqueta posterior antes de tiempo no aplica nada: el ensayo lo comprueba.

## 2. Precondiciones (todas antes del paso 1)

1. **Autorización escrita por migración**, una por ejecución y en el orden de §1.
2. **Commit de promoción** (no hecho; requiere autorización para commit/push). Contenido exacto, el mismo que
   simula el ensayo:
   - mover `supabase/drafts/00NN_*.sql` → `supabase/migrations/` y `00NN_rollback.sql` → `supabase/rollback/`;
   - añadir los ocho nombres a `ORDER` en `scripts/staging/apply-migrations.sh`, después de `0045_platform_stabilization`;
   - añadir las etiquetas `staging:migrate-0046` … `staging:migrate-0053` a `.github/workflows/staging.yml`
     (las mismas cuatro listas que 0037–0045: condición del job, `MODE`, `DO_STRIPE/DO_VERCEL/DO_TESTS` apagados,
     `SINGLE_RUN` y `SINGLE_DRAFT` con el nombre exacto);
   - añadir los ocho casos a `scripts/staging/verify-step.sh` (matriz 153 + los objetos de la tabla del ensayo);
   - en `supabase/tests/local/run.sh`, cambiar las comprobaciones «0046–0053 no están en ningún script» por
     «están en ORDER y en migrations», como se hizo con 0037–0045 (escenarios 62–64).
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

## 3. Respaldo (antes del paso 1)

1. Supabase → Database → Backups: anotar la hora de la última copia y si hay PITR.
2. `staging-backup.yml` (cambiar `scripts/staging/backup-request.txt`): `backup.sh` en solo lectura. **Esperado:**
   guardas OK, marca `staging`, `ba_meta.applied_migrations` = **43** (última `0045_platform_stabilization`),
   restauración real en el runner con todas las tablas con el mismo número de filas, artefacto cifrado presente.
   El número esperado se indica en la nueva línea de la solicitud: `… before 0046 expect_applied=43` (sin él, el
   workflow espera 34 y falla). Después de cada paso, una línea con `expect_applied=44` … `51`.
3. Volcado lógico propio del propietario, fuera del repositorio y cifrado (`supabase/RUNBOOK.md` §1).

## 4. Ejecución, paso a paso

**Antes:** etiqueta `staging:check` (solo lectura). Salida esperada exacta tras la promoción:
`No pending migrations.` · `Held (draft not approved …): 0046_assistant_action_kinds 0047_assistant_writes
0048_scheduler 0049_assistant_operations 0050_scheduler_controls 0051_inventory_ledger 0052_mfa 0053_definer_helper_scope` · 43 filas `✓` ·
`verify_after_migrations: 10,0,2,0,f,0,2,3,t,t,t,` · `verify_0014a: OK`.
Cualquier `~ <migración> changed since it was applied` o una migración ≤ 0045 en `Pending` = **parar**.

**Cada paso** (etiqueta `staging:migrate-00NN`, nunca «Run workflow» manual):

| Paso | Salida esperada del run | Registros | Comprobación adicional (verify-step) |
|---|---|---|---|
| 0046 | `OK: dry run lists exactly 0046_…` · `→ applying 0046_assistant_action_kinds` · `up to date and verified` · `verify_0014a: OK` | 44 | tabla `assistant_action_kinds` |
| 0047 | ídem | 45 | `document_emails`, `assistant_decide_strong` |
| 0048 | ídem | 46 | `scheduler_runs`, `scheduler_run` |
| 0049 | ídem | 47 | tipo `inventory_po_draft` en `assistant_action_kinds` |
| 0050 | ídem | 48 | `scheduler_settings`, `scheduler_set_job`; ninguna empresa con tareas encendidas |
| 0051 | ídem | 49 | `inventory_ledger_settings`, `inventory_ledger_status` |
| 0052 | ídem | 50 | `mfa_session_status`; `ba_mfa_required` en cada tabla con `company_id` / `user_id` |
| 0053 | ídem | 51 | `ba_private.helper_trusted`, `ba_private.inv_on_hand`; ninguna función auxiliar ejecutable por `anon` |

En todos: matriz `role_permissions` = 153; recuentos de empresas / clientes / documentos / membresías sin cambios.

**Entre pasos:** si una salida no coincide exactamente, **parar** y no poner la siguiente etiqueta.

## 5. Comprobaciones posteriores (después de 0053)

1. `staging:check`: `No pending migrations.`, 51 `✓`, `verify_after_migrations` igual que antes, `verify_0014a: OK`.
2. `staging-backup.yml` otra vez (`expect_applied=51`) y conservar el artefacto.
3. `staging:test` (humo, Stripe TEST, RLS contra Staging, capturas, enlaces de Auth).
4. Pruebas de aceptación de `docs/LAUNCH_VALIDATION.md` §3, como mínimo: asistente (A-1…A-8), programador (S-1…S-4),
   MFA (M-1…M-9), alcance de las funciones auxiliares (H-1…H-3) e inventario contable (I-4).

## 6. Recuperación ante errores

| Situación | Qué hacer |
|---|---|
| Un paso falla **antes** de escribir (guardas, plan distinto) | Nada que revertir: el script se detiene sin cambios. Revisar la salida y repetir con autorización. |
| Falla dentro de la migración | Cada borrador es una transacción (`begin … commit`): no queda nada a medias. El registro no se escribe. |
| Aplicado, pero `verify-step` o la app fallan | **A. Rollback**, en orden inverso, solo de lo aplicado: `psql -f supabase/rollback/00NN_rollback.sql` y luego `delete from ba_meta.applied_migrations where name = '<00NN_…>'`. Los rollbacks se niegan (sin cambiar nada) si una migración posterior sigue aplicada o si ya hay datos del módulo; en ese caso, apagar la función desde la app en lugar de revertir. |
| Daño mayor o datos afectados | **B. Restaurar** el volcado del §3 en una base vacía (`pg_restore --no-owner --no-acl`), o la copia / PITR de la plataforma. |
| 0053 rechaza algo legítimo (una pantalla muestra vacío un saldo o una existencia que el usuario sí puede ver) | Revertir solo 0053 (`0053_rollback.sql`, sin datos, inmediato) y reportar el caso; ningún otro borrador depende de 0053. |
| Usuarios bloqueados por MFA tras 0052 | Revertir 0052 es inmediato (sin datos) y deja la app pidiendo el código, pero sin que la base de datos lo exija. Para una sola persona, tras verificar su identidad: `scripts/ops/mfa-reset.mjs` (simulación primero; `--apply --confirm`) o Supabase → Authentication → usuario → borrar su factor (`docs/MFA.md` § «Recuperación»). |

**Ensayado en local** (`scripts/staging/rehearse-0046-0053.sh`, 83 / 0): Staging 0001–0045 reconstruido con el
`apply-migrations.sh` real y los refs fijados; promoción en una copia temporal; los ocho borradores aplicados uno
por ejecución (dry run exacto, nada escrito en el dry run, aplicación sola, `verify_0014a` OK, registros +1,
matriz 153, objetos presentes, datos intactos); aprobar 0049 o 0052 solos no aplica nada; estado final (RLS, MFA
`aal1` / `aal2`, programador apagado); **recuperación A** 0053 → 0046 con huella del catálogo idéntica a 0045 y los
ocho retenidos otra vez; rollback fuera de orden rechazado; **recuperación B** con `pg_restore`: catálogo y datos
idénticos.

Ejecutar: `PSQL_ADMIN="runuser -u postgres -- psql -h <socket> -p 5432 -U postgres" PG_HOST=<socket> bash scripts/staging/rehearse-0046-0053.sh`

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
| E1 | Etiqueta `staging:check` | Nada (solo lectura) | Salida de §4 «Antes» con 43 filas; si Staging difiere de lo registrado (2026-11-18), parar |
| E2 | Respaldo `staging-backup.yml` (`expect_applied=43`) + volcado propio del propietario | Artefacto cifrado | §3 |
| E3 | Commit de promoción (§2.2) y push | Repositorio; la Preview se redespliega (sin cambio funcional) | CI en verde; `staging:check` lista los 8 como `Held` |
| E4…E11 | `staging:migrate-0046` … `staging:migrate-0053`, uno por vez (o 0053 primero si el propietario lo decide) | **Base de datos de Staging** | Tabla de §4 en cada paso; registros 44 → 51 |
| E12 | `staging:check` + respaldo `expect_applied=51` | Artefacto | §5.1–5.2 |
| E13 | Variables de la Preview (Vercel, destino `preview`): `CRON_SECRET`; opcionales Resend / Anthropic | Vercel (solo Preview) + redeploy | Configuración → Integraciones las muestra «configuradas» |
| E14 | Secreto `STAGING_CRON_SECRET` y variable `STAGING_URL` en GitHub | GitHub | etiqueta `staging:scheduler-pass` → `HTTP 200`, `ok: true` |
| E15 | Recorrido de aceptación (`docs/STAGING_VALIDATION_RUN.md`) | Datos de prueba en Staging (cuentas QA) | Criterio de salida de `docs/LAUNCH_VALIDATION.md` §3.0 |

**Fuera de esta lista:** merge a `main` (despliega Production y activaría el cron diario de `vercel.json` sobre
Production: sin `CRON_SECRET` responde 401 y no ejecuta nada, pero es una decisión aparte), cualquier paso en
Production (`rugqcumiuqrjbfwpuslm`) y BusinessAI Create.
