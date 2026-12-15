# Credenciales de Supabase para la automatización (arquitectura estable)

Objetivo: que ningún workflow dependa de un token personal de acceso completo que caduca cada semana.
Los permisos citados son los de la especificación OpenAPI oficial de la Management API
(`x-fga-permissions`, consultada el 2026-12-04).

## 1. Qué necesita realmente un token de la Management API

| Workflow / script | Operación | Endpoint | Permiso mínimo |
|---|---|---|---|
| `staging-auth-smtp.yml` · etiqueta `…-plan` | Leer SMTP, Site URL, límite y plantilla | `GET /v1/projects/{ref}/config/auth` | `auth_config_read` |
| `staging-auth-smtp.yml` · etiqueta `…-apply` | Escribir solo los campos `smtp_*` | `PATCH …/config/auth` | `auth_config_write` **+** `project_admin_write` |
| `staging-auth-templates.yml` · `…-plan` / `…-apply` | Leer / reemplazar el enlace de 2 plantillas | igual que arriba | igual que arriba |
| `staging-auth-health.yml` (nuevo, semanal) | Detectar desviaciones, solo lectura | `GET …/config/auth` | `auth_config_read` |
| `scripts/production/sql-https.mjs` | Inspección de Production, solo lectura | `POST …/database/query/read-only` | `database_read` |
| `scripts/production/auth-email.mjs` | SMTP y plantillas de Production | `GET` / `PATCH …/config/auth` | igual que Staging |

**Nada más lo necesita.** Migraciones, respaldos, pruebas, demo y la URL de la app usan credenciales propias del
proyecto, que no caducan: `STAGING_DB_URL`, `PRODUCTION_DB_URL` y `STAGING_SUPABASE_SERVICE_ROLE_KEY`.

## 2. Tres niveles

| Nivel | Qué hace | Credencial | ¿Automático? |
|---|---|---|---|
| **A. Lectura** | Plan de SMTP y plantillas; control semanal; inspección de Production | Token de **solo lectura**, limitado a **un proyecto**, caducidad **≤ 1 año** | Sí: etiquetas `…-plan` y cron semanal |
| **B. Configuración** | Escribir SMTP o plantillas de Auth (pocas veces al año) | Token de escritura, limitado a un proyecto, **caducidad corta** | No: etiqueta `…-apply`, que solo tiene efecto si la pone el **propietario del repositorio** |
| **C. Mantenimiento** | Migraciones y respaldos | `*_DB_URL` (sin Management API) | No: una etiqueta por migración (ya existente) |

### Por qué el token de escritura no debe guardarse un año

`PATCH /config/auth` exige también `project_admin_write`, el mismo permiso que permite **borrar el proyecto**
(`DELETE /v1/projects/{ref}`). Un token así guardado durante un año en un secreto de GitHub es un riesgo
desproporcionado para una operación que se hace pocas veces. Por eso:
- **Lectura (A):** token de larga duración. Es lo único que se usa de forma recurrente, así que con él desaparece el
  problema semanal.
- **Escritura (B):** se crea cuando se va a aplicar un cambio, con caducidad de 1 a 7 días, y se borra después.
  Mientras no exista, las etiquetas `…-apply` se detienen con un error claro y no escriben nada.

## 3. Secretos y variables de GitHub (nombres, nunca valores)

| Nombre | Tipo | Contenido |
|---|---|---|
| `STAGING_SUPABASE_CONFIG_READ_TOKEN` | Secreto | Token fine-grained: solo el proyecto `wbfpvxptoujgvflljasc`, permiso **Auth config: read**. Nada más. |
| `STAGING_SUPABASE_CONFIG_READ_TOKEN_EXPIRES` | Variable | Fecha de caducidad `AAAA-MM-DD`; el control semanal avisa 30 días antes |
| `STAGING_SUPABASE_CONFIG_WRITE_TOKEN` | Secreto, **temporal** | Solo el proyecto de Staging, **Auth config: write** (y el permiso de administración que exige la API), caducidad corta |
| `STAGING_SUPABASE_CONFIG_WRITE_TOKEN_EXPIRES` | Variable | Su fecha, si existe |
| `STAGING_RESEND_SMTP_KEY` / `…_EXPIRES` | Secreto / variable | Clave de Resend «Sending access» solo para `mail.mybusinessai.site` (ya existe y Resend la acepta) |
| `SUPABASE_ACCESS_TOKEN` | Secreto **a retirar** | Token antiguo de cuenta completa: ya ningún workflow lo usa. Bórrelo después de crear el de lectura. |

Production seguirá el mismo esquema cuando se autorice. **No se crea ahora:**
`PRODUCTION_SUPABASE_READ_TOKEN`, con solo el proyecto `rugqcumiuqrjbfwpuslm` y los permisos **Database read** (para
`sql-https.mjs`) y **Auth config: read**. La escritura sigue la misma regla de token temporal.

## 4. Lo que ya está en el código (sin credenciales nuevas)

- Los dos workflows de Auth de Staging usan el **token de lectura en el plan** y el **de escritura solo en el
  apply**. El plan nunca recibe el token de escritura.
- El apply solo se ejecuta si la etiqueta la pone el **propietario del repositorio**
  (`github.event.sender.login == github.repository_owner`).
- `staging-auth-health.yml` se ejecuta los lunes a las 13:17 UTC y también a mano (`workflow_dispatch`). Comprueba:
  - que Resend acepta la clave, con login SMTP y sin enviar nada;
  - el DNS del remitente;
  - que Staging sigue enviando por Resend con la Site URL correcta;
  - que las plantillas siguen usando `token_hash`;
  - las fechas de caducidad.

  Falla y avisa **antes** de que un usuario se quede sin correo. Al ser un workflow programado, empieza a ejecutarse
  solo cuando está en la rama principal.
- Hay pruebas estáticas (`tests/supabase-credentials.test.ts`) que impiden reintroducir `secrets.SUPABASE_ACCESS_TOKEN`
  o dar el token de escritura al plan.

## 5. Pasos del propietario (cuando lo autorice)

1. Supabase → Account → Access Tokens → nuevo token **fine-grained**: solo el proyecto **businessai-staging**, solo
   **Auth config: read**, caducidad personalizada de hasta 1 año. Guárdelo en GitHub como secreto
   `STAGING_SUPABASE_CONFIG_READ_TOKEN`, con su fecha en la variable `…_EXPIRES`.
2. Borre el secreto antiguo `SUPABASE_ACCESS_TOKEN` y revoque ese token en Supabase.
3. Solo cuando haga falta escribir: un token temporal en `STAGING_SUPABASE_CONFIG_WRITE_TOKEN`. Después se pone la
   etiqueta `…-apply` y se borra el token.
4. Cada año: un único token de lectura nuevo. El control semanal avisa con 30 días de margen.
