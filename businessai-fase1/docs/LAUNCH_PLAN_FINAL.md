# Plan final de lanzamiento de BusinessAI

Estado a 2026-12-08. Solo pendientes reales: lo ya auditado y aprobado se cita, no se repite.
Nada de este plan se ha ejecutado; cada paso externo necesita una autorización separada del propietario.

Fuentes: `AI_LAUNCH_READINESS.md`, `AI_PROVIDER_SETUP.md` §5b, `STAGING_PLAN_0046_0053.md`,
`PRODUCTION_MIGRATION_PLAN.md`, `LAUNCH_READINESS.md`, `LAUNCH_VALIDATION.md`, `src/lib/integrations/readiness.ts`.

## 0. Hechos de partida (ya verificados)

| Área | Estado |
|---|---|
| Código de la IA | 52 herramientas en 19 módulos; permisos, aislamiento, niveles L0–L5 y confirmaciones revisados. Sin rutas automáticas de pagos, transferencias, cobros, nómina, roles ni borrados |
| Pruebas locales | E2E del asistente 251/0 (8 suites), unitarias 1203/0, benchmark simulado 58/58, las 30 suites E2E de CI 30/30 (3,776/0) con 0053 en una ejecución local anterior a los últimos cambios (deben repetirse en CI, §5.2) |
| Proveedor real | Solo una llamada con clave inválida (401, US$0). **Ninguna respuesta de un modelo real** |
| Modelos aprobados | Ninguno (`approvals.json` vacío). En Production el código exige aprobación: hoy el asistente se negaría a responder |
| Staging | 0001–0045 aplicadas. Faltan 0046–0053 |
| Production | **Solo 0001–0004 aplicadas**; 0005–0053 pendientes (plan en `PRODUCTION_MIGRATION_PLAN.md`, ampliado a 0053 en §13) |
| Cambios locales | Sin commit (ver `TECHNICAL_AUDIT_PRE_LAUNCH.md` §7); paquetes de recuperación entregados al propietario |

## 1. Qué falta para que la IA funcione con un modelo real

| # | Paso | Responsable | Coste | Criterio de salida |
|---|---|---|---|---|
| 1.1 | Revisar `setup-linux.sh`, instalar el proxy aislado en el ordenador Linux del propietario y ejecutar `check-isolation.sh` | Propietario (sudo en su equipo) | 0 | 15/15 *ok*; huellas sha256 iguales a las del commit revisado |
| 1.2 | Workspace propio «BusinessAI Staging» en Anthropic, límite de gasto US$5, clave creada dentro de ese workspace | Propietario | 0 | Límite visible en la consola |
| 1.3 | Fase A: una llamada (`smoke-real.mjs --guard`) | Autorización de pago | < US$0.01 | `ok`, **`model_served` = id registrado** (si la API devuelve otro id, ajustar el registro antes de seguir: el motor rechaza respuestas de otro modelo) |
| 1.4 | Fases B–D: benchmark real (`bench/run.mjs --provider anthropic --guard …`), escenarios `normal`, `bad_key`, `tiny_cap` | Autorización de pago | ≤ US$4.50 en total (tope del proxy) | Puerta superada; los casos RSEC (otra empresa, permisos, privados, inyección, fuga, acciones) pasan con el modelo real; ES y EN |
| 1.5 | Revisión humana del informe real y commit de las aprobaciones por nivel en `approvals.json` | Propietario (revisión de código) | 0 | Al menos P0–P2 aprobados; sin aprobación de un nivel, ese nivel se rechaza |
| 1.6 | Prueba en la Preview de Staging con proveedor real (pantalla, voz, contexto, memoria, coste en `/assistant/insights`) | Tras §3 y §4 | Incluido en el tope | Recorrido de `STAGING_VALIDATION_RUN.md` §2 sin fallos en los pasos del asistente |
| 1.7 | Ajustar cuotas de `assistant_limits` con costes y latencias reales | Equipo | 0 | Cuotas por plan basadas en el informe real |

## 2. Qué falta para validar completamente la seguridad

| # | Pendiente | Por qué no está validado | Acción |
|---|---|---|---|
| 2.1 | Aislamiento de la clave en el proxy | Esta sesión corre como root; la instalación endurecida no se ensayó | 1.1 |
| 2.2 | Comportamiento del modelo real ante ataques (inyección, fuga del prompt, datos privados, otra empresa) | Solo probado con modelo simulado; las garantías del servidor sí están probadas | 1.4 |
| 2.3 | 0053 (corrección de 12 funciones auxiliares que respondían fuera de los permisos) no está en Staging ni en Production | Aplicar migración | §3 |
| 2.4 | MFA en la base de datos (0052) no aplicado | Aplicar migración; probar recuperación de cuenta en Staging | §3 + `MFA.md` |
| 2.5 | Production con esquema antiguo (0001–0004): políticas antiguas, `TRUNCATE` concedido, función ejecutable por `anon` | Plan escrito y no ejecutado | `PRODUCTION_MIGRATION_PLAN.md` |
| 2.6 | Clave de firma `stg1` de Staging con 34 bytes (se esperan 32) | Configuración externa | Regenerar y registrar (propietario) |
| 2.7 | Respaldo y restauración en Production | Probado solo en Staging | Flujo `production-backup-proof.yml` antes de migrar |
| 2.8 | Recorrido de aceptación multiusuario en Staging (roles, sucursales, dos empresas) | Requiere Staging con 0046–0053 | `STAGING_VALIDATION_RUN.md` |

## 3. Migraciones imprescindibles para activar el asistente

El asistente de **lectura** ya funciona con 0001–0045 (incluye 0029–0032, 0040, 0041). Para el asistente completo:

| Migración | ¿Imprescindible? | Para qué | Riesgo al aplicarla |
|---|---|---|---|
| 0046 `assistant_action_kinds` | **Sí** (acciones) | Tabla de tipos de acción con nivel y permisos | Bajo; rollback se niega si existen acciones posteriores |
| 0047 `assistant_writes` | **Sí** (niveles 3–4) | Escritura con antes/después, confirmación reforzada, registro de correos | Bajo; rollback se niega si hay acciones de esos niveles o correos |
| 0049 `assistant_operations` | **Sí** (inventario, personal, cuentas por pagar) | Acciones de operaciones | Bajo; depende de 0046 + 0047 |
| 0053 `definer_helper_scope` | **Sí** (seguridad, todos los módulos) | Corrige fugas entre permisos | Bajo; sin datos, revertible al instante. Puede aplicarse primero |
| 0052 `mfa` | Recomendada antes de abrir a clientes | Segundo factor exigido por la base de datos | Medio: debe ir después de 0046–0051; probar recuperación |
| 0048, 0050 (programador), 0051 (inventario contable) | No para la IA | Funciones apagadas por defecto | Bajo |

Orden en Staging: `STAGING_PLAN_0046_0053.md` §1 (E0–E15), con respaldo antes y una migración por ejecución.
**Production:** fase 1 (0005–0009), fase 2 (0010–0045) y fase 3 `0053 → 0046 → 0047 → 0048 → 0049 → 0050 → 0051 → 0052`
(`PRODUCTION_MIGRATION_PLAN.md` §13: orden y dependencias demostrados en un ensayo local 16/16 sobre la forma de
Production). Las herramientas de Production ya cubren la fase 3 (§13.7, ensayadas en local; puertas
`PHASE3_APPROVED` y, para 0052, `MFA_APP_READY`).

## 4. Integraciones que necesitan credenciales

Ninguna configurada por este trabajo. Lista según `src/lib/integrations/readiness.ts`.

| Integración | Variables | ¿Necesaria para abrir? | Estado de las pruebas |
|---|---|---|---|
| Plataforma | `APP_ENV=production`, `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_SUPABASE_URL` + clave anónima, `SUPABASE_SERVICE_ROLE_KEY` | **Sí** | Probada en Staging/Preview |
| IA (Anthropic) | `ANTHROPIC_API_KEY`, `ASSISTANT_SERVER_KEYS` (registrada también en la base de datos), opcional `ASSISTANT_MODEL` | **Sí** (si la IA se lanza) | Sin modelo real (§1) |
| Correo (Resend) + SMTP de Supabase Auth | `RESEND_API_KEY`, `EMAIL_FROM`, dominio verificado | **Sí** (recuperación de contraseña, envío de documentos) | Probado con doble local |
| Facturación (Stripe) | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, precios de los planes | **Sí** (cobrar suscripciones) | Modo test en Staging; live sin configurar |
| Programador | `CRON_SECRET` (Vercel) + `STAGING_CRON_SECRET` (GitHub) | Recomendada | Local; sin secreto responde 401 |
| Banca (Plaid) | `PLAID_CLIENT_ID`, `PLAID_SECRET`, `PLAID_ENV`, `BANK_SERVER_KEYS`, `BANK_TOKEN_KEYS` | No (CSV disponible) | Solo dobles |
| OCR de recibos (Azure) | `AZURE_DOCINTEL_ENDPOINT`, `AZURE_DOCINTEL_KEY` | No (captura manual) | Solo doble |
| POS externos | `SQUARE_*`, `CLOVER_WEBHOOK_AUTH_CODE`, `SHOPIFY_API_SECRET`, `LIGHTSPEED_CLIENT_SECRET`, `POS_SERVER_KEYS`, `POS_TOKEN_KEYS` | No (POS nativo y CSV disponibles) | Solo dobles |

Decisión pendiente del propietario: lanzar con Plaid, OCR y POS externos **apagados** (recomendado) o probarlos
antes con cuentas sandbox reales.

## 5. Pruebas que deben completarse antes de abrir a clientes

| # | Prueba | Dónde | Bloquea la apertura |
|---|---|---|---|
| 5.1 | Fases A–D con modelo real y aprobación humana | Equipo del propietario, vía proxy | **Sí** |
| 5.2 | CI completa (30 suites E2E) sobre el commit que se publique | GitHub Actions tras el push autorizado | **Sí** |
| 5.3 | Ensayo y aplicación de 0046–0053 en Staging con respaldo | Staging (E1–E12) | **Sí** |
| 5.4 | Recorrido de aceptación en la Preview con proveedor real (asistente ES/EN, voz, acciones con confirmación, rechazo de L5) | Preview de Staging | **Sí** |
| 5.5 | Correo real (recuperación de contraseña, envío de documento) y webhook de Stripe en test | Staging | **Sí** |
| 5.6 | Pasada del programador con `CRON_SECRET` | Staging (`staging:scheduler-pass`) | Recomendada |
| 5.7 | Inspección de solo lectura, respaldo y prueba de restauración de Production | Production (flujos de inspección/respaldo) | **Sí**, antes de migrar |
| 5.8 | Migración de Production 0005–0045 y luego 0046–0053 en ventana de mantenimiento | Production | **Sí** |
| 5.9 | Prueba de humo en Production tras desplegar (sesión, una empresa de prueba, asistente con una pregunta) | Production | **Sí** |
| 5.10 | Hardware de POS (escáner, cámara real) e impresora térmica | Tiendas piloto | No (impresión del navegador disponible) |

## 6. Ruta crítica (orden propuesto, cada paso con su autorización)

1. Commit y push de los cambios locales → CI 30/30 en verde (5.2).
2. Proxy aislado + límite en Anthropic (1.1, 1.2) → fases A–D (1.3, 1.4) → aprobaciones (1.5).
3. Staging: respaldo → 0053 → 0046 → 0047 → 0048 → 0049 → 0050 → 0051 → 0052 (5.3).
4. Variables de la Preview (Anthropic, servidor, Resend, `CRON_SECRET`) → aceptación en la Preview (1.6, 5.4–5.6).
5. Inspección de Production (incluye ahora factores MFA y tablas desconocidas), respaldo y restauración (5.7). Herramientas de la fase 3: hechas (§13.7).
6. Ventana de mantenimiento: migraciones + despliegue + variables de Production (5.8) → humo (5.9).
7. Apertura a clientes.

Criterio para declarar la IA lista: 1.3–1.6 completos, con informe real aprobado por una persona, y 5.4 sin fallos.
