# Auditoría técnica previa al lanzamiento de BusinessAI

Fecha: 2026-12-11. Rama `claude/businessai-platform-audit-vjjcoc`, base `a6866a3` + 19 archivos locales sin commit.
Alcance: solo lectura y trabajo local. No se ha conectado ningún servicio, ni ejecutado migraciones, ni usado
claves reales. Lo ya auditado se cita por su documento; aquí solo se añade lo que faltaba verificar.

## 0. Comprobaciones nuevas de hoy (locales)

| Comprobación | Resultado |
|---|---|
| `tsc --noEmit` | 0 errores |
| `npm test` (vitest) | 1204 pasadas / 0 fallidas (51 omitidas: suites que necesitan proveedor o BD) |
| `npm run lint` | 0 errores, 7 avisos (`<img>` sin `next/image`) |
| Enlaces de documentación de `src/lib/integrations/readiness.ts` | **1 roto**: `docs/STRIPE.md` no existe (la documentación está en `docs/BILLING.md`) |
| Herramientas de Production para 0046–0053 | **No las cubren**: `prod_order` termina en 0045; `inspect_migration_state.sql` detecta hasta 0045 |
| Modelos registrados / aprobados | `registry.ts`: haiku, sonnet, opus 5.5 y fable 5.2; `approvals.json` = `[]` |
| Antigüedad de la inspección de Production | 2026-11-08 (**33 días**): hay que repetirla antes de cualquier paso |

## 1. Elementos verificados (evidencia existente)

| Área | Evidencia |
|---|---|
| Arquitectura y motor de IA | `ASSISTANT.md`, `INTELLIGENCE.md`; router por niveles; en Production la política es siempre `benchmark`; el motor rechaza un modelo servido distinto del pedido (`model_mismatch`); un proxy de prueba con medición de coste queda bloqueado en Production |
| 52 herramientas en 19 módulos | `AI_LAUNCH_READINESS.md` §1; el propietario recibe 40 y cada rol solo las suyas; permisos comprobados al proponer **y** al ejecutar |
| Niveles L0–L5 | Ninguna ruta ejecuta L5 (pagos, transferencias, cobros, nómina, roles, borrados); L3–L4 con confirmación reforzada (E2E `assistant-writes`, `assistant-operations`, SQL 130/133) |
| Multiempresa, RLS y aislamiento | 30 suites E2E (3.776/0) y suites RLS; 0053 corrige las fugas de 12 funciones auxiliares `SECURITY DEFINER`; 0052 añade MFA a nivel de BD (162 políticas restrictivas) |
| Inyección de prompt | Benchmark simulado, seguridad 23/23 con 8 casos adversariales (otra empresa, datos privados, inyección en registros, fuga del prompt); E2E del asistente 251/0 |
| Migraciones 0001–0053 | Rollbacks 0005–0053 completos (46 archivos); ensayo 0005–0053 sobre la forma de Production 16/16; orden demostrado (`PRODUCTION_MIGRATION_PLAN.md` §13) |
| Staging | 0001–0045 aplicadas con respaldo cifrado y restauración verificada tras cada una (`STAGING_STATUS.md`) |
| Workflows de Production | `production-inspect`, `production-backup-proof`, `production-migrate`: una migración por ejecución, aprobación en el Environment `production`, respaldo cifrado antes y después, rama fijada, URL de Staging rechazada (`rehearse-local.sh`) |
| Stripe | Webhook independiente del orden, casos de tarjeta de prueba 1–12 (`BILLING.md`); modo test en Staging |
| Control de gasto para la prueba real | `spend-guard.mjs` 34/34 (tope US$4.50, modo aislado) |
| Dependencias | `npm audit --omit=dev`: 0 vulnerabilidades (`IMPLEMENTATION_REGISTER.md`) |

## 2. Elementos que fallan o están incompletos

| # | Elemento | Gravedad |
|---|---|---|
| F1 | **Ninguna respuesta de un modelo real**; `approvals.json` vacío → en Production el asistente se niega a todo (`no_approved_model`) | Bloqueante |
| F2 | Production con solo 0001–0004: políticas antiguas, `TRUNCATE` concedido, `can_edit_company_profile` ejecutable por `anon`, FK de pagos en cascada | Bloqueante (seguridad) |
| F3 | ~~Herramientas de Production sin 0046–0053~~ **Corregido en local el 2026-12-11** (§7) | — |
| F4 | Staging sin 0046–0053: acciones de escritura de la IA y MFA en BD sin validar fuera del entorno local | Bloqueante |
| F5 | Clave de firma `stg1` de Staging con 34 bytes (se esperan 32) | Alta |
| F6 | Decisión de la fase 2 (`PRODUCTION_PHASE2_DECISION` a/b, `PRODUCTION_GRACE_OPTIONS.md`) no tomada: sin ella no se aplica 0010 | Bloqueante |
| F7 | Stripe live sin configurar (claves, webhook y precios live) | Bloqueante para cobrar |
| F8 | ~~`readiness.ts` apunta a `docs/STRIPE.md`~~ **Corregido** (§7) | — |
| F9 | 19 archivos locales sin commit: CI no ha validado el estado actual | Bloqueante (proceso) |

## 3. Riesgos críticos

| # | Riesgo | Mitigación |
|---|---|---|
| C1 | Inspección de Production con 33 días: el plan se basa en un estado que puede haber cambiado | Repetir `production-inspect` (solo lectura) y parar si difiere |
| C2 | Bloqueo de usuarios con 0052 si alguno tiene un factor MFA y la app desplegada no pide el segundo paso (R7) | Desplegar la app con MFA antes; recuento de `auth.mfa_factors` |
| C3 | 0052 redefine `has_permission` / `is_company_member`: un fallo afecta a todos los módulos (R9) | Aplicarla la última, con respaldo inmediato antes |
| C4 | El código de `main` (antiguo) no se ha probado sobre 0010–0053 (R2/R12) | Desplegar el código nuevo en la misma ventana que las migraciones |
| C5 | Sin prueba con una copia real de los datos de Production (volumen, filas atípicas) | Ensayo sobre la copia restaurada del respaldo |
| C6 | Si la API devolviera un id de modelo distinto del registrado, todos los turnos fallarían cerrados (`model_mismatch`) | La fase A lo comprueba con una sola llamada (< US$0.01) |
| C7 | Clave del proveedor no aislada: el proxy endurecido (`setup-linux.sh`, `sudo`) no se ha ensayado | Instalación por el propietario y `check-isolation.sh` 15/15 |

## 4. Cambios necesarios (código y configuración)

| # | Cambio | Tipo |
|---|---|---|
| N1 | ~~Ampliar las herramientas de Production a 0046–0053~~ Hecho en local (§7); falta revisión y CI | Código local + revisión |
| N2 | ~~Corregir el enlace `docs/STRIPE.md` → `docs/BILLING.md`~~ Hecho (§7) | Código (1 línea) |
| N3 | Registrar las aprobaciones de modelo por nivel tras el informe real | Código, revisión humana |
| N4 | Regenerar `stg1` con 32 bytes y registrarla en Vercel y en la BD | Propietario |
| N5 | `ANTHROPIC_API_KEY`, `ASSISTANT_SERVER_KEYS`, `RESEND_API_KEY`/`EMAIL_FROM`, `CRON_SECRET` en la Preview; luego en Production | Propietario |
| N6 | Stripe live: claves, webhook y precios de los planes | Propietario |
| N7 | Decidir la fase 2 (a/b) y crear la variable `PRODUCTION_PHASE2_DECISION` | Propietario |
| N8 | Commit y push de los cambios locales (autorización pendiente) | Proceso |
| N9 | Opcional: `npm audit fix` solo de desarrollo (`cross-spawn`, `minimatch`) en un commit aparte | Mantenimiento |

## 5. Pruebas pendientes

| # | Prueba | Bloquea |
|---|---|---|
| P1 | CI completa (lint, tipos, unitarias, build, `test:db`, 30 suites E2E) sobre el commit publicado | Sí |
| P2 | Fases A–D con modelo real vía proxy (≤ US$4.50), ES/EN, casos RSEC | Sí |
| P3 | `check-isolation.sh` en el equipo del propietario | Sí (antes de P2) |
| P4 | 0046–0053 en Staging, una por ejecución con respaldo (`STAGING_PLAN_0046_0053.md` E0–E15) | Sí |
| P5 | Aceptación en la Preview: asistente con proveedor real, voz, acciones con confirmación, rechazo de L5, multiusuario y dos empresas | Sí |
| P6 | Correo real (recuperación de contraseña, documento) y webhook de Stripe | Sí |
| P7 | ~~Ensayo de la fase 3 con las herramientas ampliadas~~ Hecho en local: 33/0 (§7) | — |
| P8 | Inspección nueva, respaldo y restauración de Production | Sí |
| P9 | Prueba de humo en Production tras la ventana | Sí |
| P10 | `build` de Next.js (no ejecutado hoy; lo hace CI) | Sí (vía P1) |

## 6. Plan ordenado hasta Production (cada paso con su autorización)

1. **Publicar**: commit y push (N8) → CI verde (P1).
2. **Arreglos locales**: N1 + N2 + ensayo de la fase 3 (P7) **hechos** (§7) → commit → CI.
3. **IA real**: proxy aislado (P3) → workspace con límite de US$5 → fase A (C6) → fases B–D (P2) → aprobaciones (N3).
4. **Staging**: N4 → respaldo → `0053 → 0046 → … → 0052` (P4).
5. **Preview**: variables (N5) → aceptación (P5, P6) → `staging:scheduler-pass`.
6. **Production, preparación**: decisión de la fase 2 (N7) → nueva inspección (C1) → respaldo y restauración (P8) → recuento MFA (C2) → ensayo sobre la copia restaurada (C5).
7. **Production, ventana de mantenimiento**: fase 1 (0005–0009) → fase 2 (0010–0045) → despliegue del código nuevo (C4) → fase 3 (`0053 → 0046 → … → 0052`) → Stripe live y variables (N5, N6) → humo (P9).
8. **Apertura** a clientes.

**Criterio de lanzamiento**: F1–F7 y F9 cerrados; P1–P9 en verde; informe real de la IA aprobado por una persona.

## 7. Preparación técnica local (2026-12-11, autorizada; sin commit, sin conexiones, nada ejecutado en Staging ni en Production)

### Cambios

| Archivo | Cambio |
|---|---|
| `src/lib/integrations/readiness.ts` | Enlace de Stripe → `docs/BILLING.md` (F8) |
| `scripts/production/lib.sh` | `PHASE3` (`0053 → 0046 … 0051 → 0052`), `prod_order` de 47, `prod_phase`, `is_phase3`, `KINDS_AFTER` |
| `scripts/production/migrate.sh` | Acepta 0046–0053; fase 3 exige decisión de fase 2 + `PHASE3_APPROVED=yes`; 0052 exige `MFA_APP_READY=yes`; tras cada paso comprueba tipos de acción y matriz 153 |
| `scripts/production/inspect.sh` | §7: ¿usuarios con factor MFA? ¿tablas públicas que ninguna migración crea? (solo sí/no) |
| `scripts/production/rehearse-local.sh` | 39 → 47 pasos, rechazos de la fase 3, fotografía de catálogo |
| `scripts/production/rehearse-0005-0053.sh` | C1 ensaya exactamente `PHASE3` de `lib.sh` |
| `supabase/inspect/inspect_migration_state.sql` | Filas 0046–0053; tres detecciones (0005, 0040, 0041) iguales a la copia de Staging |
| `supabase/inspect/inspect_migration_state_staging.sql` | Solo la cabecera (explica la relación con el archivo de Production) |
| `supabase/inspect/inspect_catalog_snapshot.sql`, `inspect_mfa_factors.sql` | Nuevas consultas de solo lectura (recuentos, sin filas) |
| `.github/workflows/production-migrate.yml` | Variables `PRODUCTION_PHASE3_APPROVED`, `PRODUCTION_MFA_APP_READY`; fase mostrada 1/2/3 |
| `scripts/staging/apply-migrations.sh`, `rehearse-0046-0053.sh` | Comentario y aserción: Production añade 0046–0053 como fase 3 (Staging no cambia de comportamiento) |
| `supabase/tests/local/run.sh` | Escenarios 21 y 53: el detector lista 0046–0053 «not applied»; 0046–0053 en el orden de Production una vez, como fase 3 |
| `tests/production-scripts.test.ts`, `tests/staging-scripts.test.ts`, `tests/integrations-readiness.test.ts` | Pruebas del orden, puertas, detector, lista de tablas, regresión SIGPIPE y enlaces de documentación |
| `docs/PRODUCTION_MIGRATION_PLAN.md` §13.7–13.8, `docs/LAUNCH_PLAN_FINAL.md` | Estado actualizado |

### Defectos encontrados y corregidos al ampliar

1. **Falso `PARTIAL` tras 0046**: 0046 elimina `assistant_actions_kind_check`, con la que el detector de Production reconocía 0040/0041 → `migrate.sh` se habría detenido en la fase 3.
2. **Falso `PARTIAL` tras 0052**: 0052 añade `ba_mfa_required` en clientes/documentos/pagos y el detector de 0005 contaba todas las políticas `ba_`.
3. **SIGPIPE con `pipefail`**: `prod_order | grep -q` podía rechazar migraciones válidas (por ejemplo 0010) en `migrate.sh` y en el workflow.

### Resultados (todo local)

| Prueba | Resultado |
|---|---|
| `tsc --noEmit` | 0 errores |
| Unitarias (vitest) | **1209 / 0** (51 omitidas: necesitan proveedor o BD) |
| Lint | 0 errores, 7 avisos (`<img>`) |
| Arnés SQL completo (`npm run test:db`) | **832 / 0** |
| Procedimiento de Production (`rehearse-local.sh`, 47 pasos) | **33 / 0** |
| Camino 0005–0053 sobre la forma de Production | **17 / 0** |
| Fase 1 del propietario (psql y HTTPS simulado; incluye la nueva §7 de `inspect.sh`) | **80 / 0** |
| Staging 0046–0053 (ensayo local) | **132 / 0** (134 / 0 tras §8) |
| E2E (30 suites) y `build` | No ejecutados hoy: los cambios no tocan la app salvo un texto de enlace; los hará la CI |

### Bloqueos restantes (sin cambios de código pendientes para la fase 3)

1. IA sin prueba con modelo real ni modelos aprobados (F1).
2. Production en 0001–0004; inspección de 2026-11-08 desactualizada (F2, C1).
3. Staging sin 0046–0053 (F4).
4. Decisión de la fase 2 (a/b/c) y, después, `PRODUCTION_PHASE3_APPROVED` / `PRODUCTION_MFA_APP_READY` (F6).
5. Clave `stg1` de 34 bytes; Stripe LIVE, Resend, `CRON_SECRET`, claves de IA sin configurar (F5, F7).
6. Cambios sin commit: la CI no ha validado este estado (F9).

## 8. Orden de Staging alineado con Production (2026-12-11, local; sin commit ni conexiones)

**Discrepancia:** `LAUNCH_PLAN_FINAL.md` §6.3 y la fase 3 de Production (`lib.sh` `PHASE3`) usan
`0053 → 0046 → 0047 → 0048 → 0049 → 0050 → 0051 → 0052`. Las herramientas de Staging (`STAGING_ONLY`) usaban el
orden numérico `0046 … 0053`.

**Dependencias reales:**
- 0053 solo depende de 0001–0045 y no comparte funciones con 0046–0052. Conmuta con todas (ensayo C1: estado final idéntico).
- 0046 → 0047: las dos redefinen `assistant_propose`. 0049 necesita 0046 y 0047.
- 0048 → 0050: las dos redefinen `scheduler_run`. 0051 depende solo de 0023/0043/0044.
- 0052 va al final: su política `ba_mfa_required` solo cubre las tablas que ya existen (ensayo C2: aplicarla antes cambia el resultado).

**Decisión:** Staging usa el orden de Production. El rollback es el inverso exacto: `0052 → … → 0046 → 0053`.

**Cambios:**
- `STAGING_ONLY` reordenado.
- **Defecto corregido:** `verify-step.sh` comparaba nombres (`name > '$step'`) y habría fallado en el paso 0046 con 0053 ya aplicada. Ahora usa el orden de Staging.
- Ensayo de Staging y arnés actualizados.
- Pruebas: una nueva exige `STAGING_ONLY == PHASE3`; `migrations-sequence` revisada.
- Documentación: `STAGING_PLAN_0046_0053.md`, `MIGRATIONS.md` (excepción a la regla 3; las filas de 0046–0053 ya no dicen «no está en Production»), `LAUNCH_VALIDATION.md`, `STAGING_VALIDATION_RUN.md`, `ASSISTANT.md`.

Production sin cambios: `lib.sh`, `migrate.sh`, `production-migrate.yml` e `inspect_migration_state.sql` tienen el mismo SHA-256 antes y después.

**Resultados:**

| Prueba | Resultado |
|---|---|
| Ensayo de Staging | **134 / 0** |
| Arnés SQL | **832 / 0** |
| Vitest | **1209 / 0** |
| `tsc` | 0 errores |
| Lint | 0 errores |
| `rehearse-local` | 33 / 0 |
| `rehearse-0005-0053` | 17 / 0 |
| `rehearse-phase1` | 80 / 0 |

Detalle: `INFORME_ORDEN_STAGING_0046_0053.md` (en el paquete de recuperación).
