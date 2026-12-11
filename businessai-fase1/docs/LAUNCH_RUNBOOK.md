# Lanzamiento de BusinessAI: pasos pendientes (Production)

Cada paso marcado 🔒 requiere la autorización explícita del propietario. Nada de este documento se ha aplicado.
Dominio de Production: **`https://mybusinessai.site`**. Orden recomendado: 0 → 1 → 2 → 3 → 4 → 5 → 6.

## 0. Reinspección de Production (solo lectura)

Vía normal: etiqueta `production:inspect` en el PR #1 (`.github/workflows/production-inspect.yml`).
Bloqueada mientras el job no reciba `PRODUCTION_DB_URL`: run #6 → `present: false`.

**Alternativa sin GitHub Actions: `scripts/production/local-plan.sh`.** Usa los mismos scripts que los workflows:
primero `inspect.sh` y luego `run-local.sh MODE=plan`. Las consultas son de solo lectura y la salida es solo
PASS/FAIL, sin datos. Lo ejecuta el propietario en su equipo; la URL se pide sin eco y no queda en el historial.
El script no arranca si están definidas `MODE`, `CONFIRM_PRODUCTION` o `BACKUP_PASSPHRASE`, y rechaza cualquier
proyecto que no sea `rugqcumiuqrjbfwpuslm`.
Ensayo local: 68/0, rechazos incluidos, y una ejecución que no hizo respaldo ni aplicó nada.

```bash
git clone https://github.com/ortiiz0037-lab/-businessai && cd -- -businessai
git checkout claude/businessai-platform-audit-vjjcoc && cd businessai-fase1   # requiere el push de 3f8128a o posterior
docker run --rm -it -v "$PWD":/w -w /w postgres:17 bash
apt-get update -qq && apt-get install -y -qq python3 openssl >/dev/null       # dentro del contenedor
bash scripts/production/local-plan.sh                                         # pide la URL (session pooler)
```

Resultado esperado: `OK: Production inspected and 0005_security_baseline planned`. Con cualquier `FAIL` o `STOPPED`,
no se continúa.

**Alternativa por HTTPS, sin puerto PostgreSQL y sin ejecutar nada en tu equipo: `SQL_TRANSPORT=https`.**
`inspect.sh` y el plan de `migrate.sh` envían el mismo SQL al endpoint de **solo lectura** de la Management API:
`POST https://api.supabase.com/v1/projects/rugqcumiuqrjbfwpuslm/database/query/read-only`. Es Beta; según la
especificación OpenAPI oficial, solo necesita el permiso `database_read` (scope OAuth `database:read`).
El cliente es `scripts/production/sql-https.mjs`. El Ref y el host están fijados en el código, y cada consulta se
envuelve como un único `SELECT`, así que un `DELETE`, una segunda sentencia o un `WITH` que escribe dan error.
`migrate.sh` rechaza `MODE=apply` por esta vía.
Ensayo local con un sustituto del endpoint: salida idéntica byte a byte a la de psql y ninguna escritura.

```bash
SQL_TRANSPORT=https bash scripts/production/inspect.sh
SQL_TRANSPORT=https TARGET=0005_security_baseline MODE=plan bash scripts/production/migrate.sh
```

El token debe ser un **token personal con alcance limitado** (fine-grained, `sbp_…`): solo la organización del
proyecto, solo el permiso **Database read**, sin ningún permiso de escritura y con caducidad corta. Se guarda como
secreto de red del entorno de Claude para `api.supabase.com`, o en `SUPABASE_ACCESS_TOKEN` en tu equipo. Se revoca
en Supabase → Account → Access Tokens.

Comprobar que el Preview usa Staging, sin token: abre `https://staging.mybusinessai.site/login` con tu sesión de
Vercel → «Ver código fuente» → `ba-env` debe valer `staging` y `ba-supabase-ref`, `wbfpvxptoujgvflljasc`.
Ambos valores ya son públicos en el JavaScript de la página.

## 1. Dominio de Production: `https://mybusinessai.site` 🔒

Origen decidido por el propietario: **`https://mybusinessai.site`** (dominio raíz). `www.mybusinessai.site` solo redirige
al raíz. Los scripts de Production solo aceptan este origen (`PRODUCTION_ORIGIN` en `scripts/production/auth-email.mjs`).

### 1.1 Conectar el dominio en Vercel

1. **Vercel → proyecto `businessai` → Settings → Domains → Add.** Escribir `mybusinessai.site`.
   - Entorno: **Production** (sin rama de Git).
   - Aceptar la opción que Vercel ofrece de añadir también `www.mybusinessai.site` con **redirección 308** a
     `mybusinessai.site`.
2. Vercel muestra para cada nombre el registro exacto que espera, y el estado *Invalid Configuration* hasta que exista.
   Usar **siempre los valores que muestre Vercel**:

   | Nombre en el DNS | Tipo | Valor |
   |---|---|---|
   | `@` (`mybusinessai.site`) | `A` | La IP que indique Vercel |
   | `www` | `CNAME` | El destino que indique Vercel, del estilo `….vercel-dns-0xx.com` |

### 1.2 En el proveedor DNS del dominio

- Borrar cualquier `A`, `AAAA` o `ALIAS` anterior **del raíz**, por ejemplo una página de aparcamiento del registrador.
  Si queda una IP antigua, una parte de las visitas no llega a Vercel.
- **No tocar** estos registros:
  - `staging` (`CNAME` de Staging, en uso);
  - `mail`, `send.mail`, `resend._domainkey.mail` y `_dmarc` (correo de Resend, verificado).
- Los `MX` y `TXT` del raíz no interfieren con Vercel. Si existe un registro `CAA`, debe permitir `letsencrypt.org`,
  que es la autoridad que usa Vercel para el certificado.
- Con un TTL bajo (300 s), el cambio suele verse en minutos.

### 1.3 Verificación (solo lectura)

- En Vercel → Domains, los dos nombres deben aparecer como *Valid Configuration* y el certificado debe estar emitido.
- `https://mybusinessai.site` responde por HTTPS. `https://www.mybusinessai.site` redirige con 308 al raíz.

**Importante:** desde que el dominio queda válido, sirve **el despliegue de Production actual** (la rama `main`), no
el código del PR #1. Si `main` no debe ser público todavía, deja el dominio sin conectar hasta el paso 6, o
protégelo en Vercel (Deployment Protection) mientras tanto.

### 1.4 `NEXT_PUBLIC_APP_URL` en Vercel (solo Production)

```bash
VERCEL_TOKEN=… VERCEL_PROJECT_ID=prj_hk9DvqsNN5M2OJA2jqm1IHw2lqAW VERCEL_TEAM_ID=team_zY0NJlHyXWCFrO080or2mu5h \
  node scripts/production/vercel-env.mjs                 # plan (solo lectura): presencia de variables + cambio previsto
CONFIRM_PRODUCTION=vercel-production … node scripts/production/vercel-env.mjs --apply   # 🔒
```

- El valor es `https://mybusinessai.site`: es el predeterminado y el único que acepta el script.
- El plan no escribe nada y no imprime valores, salvo `NEXT_PUBLIC_APP_URL`, que es pública.
- `--apply` no despliega. El valor entra en vigor en el siguiente despliegue de Production (paso 6).
- Nunca modifica entradas compartidas con Preview: Staging conserva `https://staging.mybusinessai.site`.

## 2. Supabase Production: URL de Auth 🔒

**Supabase → proyecto `rugqcumiuqrjbfwpuslm` → Authentication → URL Configuration**

| Campo | Valor |
|---|---|
| Site URL | `https://mybusinessai.site` |
| Redirect URLs | `https://mybusinessai.site/**` |

- No añadir `www`, ni alias de Vercel, ni `localhost`. Los correos enlazan a `{{ .SiteURL }}/auth/confirm`.
- Enlaces resultantes:
  - confirmación: `https://mybusinessai.site/auth/confirm?token_hash=…&type=signup&next=/onboarding`
  - recuperación: `https://mybusinessai.site/auth/confirm?token_hash=…&type=recovery&next=/reset-password`
- Staging no cambia: su Site URL sigue siendo `https://staging.mybusinessai.site`.

## 3. Correo de Auth en Production (Resend) 🔒

Los mismos cambios que pasaron en Staging (prueba real en iPhone, 12/12): SMTP de Resend y enlaces `token_hash`.

Remitente: `BusinessAI <no-reply@mail.mybusinessai.site>`. Ese dominio ya está verificado en Resend. Usar una clave
de Resend **distinta** de la de Staging.

```bash
SUPABASE_ACCESS_TOKEN=… SENDER_DOMAIN=mail.mybusinessai.site \
  node scripts/production/auth-email.mjs                                   # plan: DNS, Site URL, cambios
RESEND_SMTP_KEY=… CONFIRM_PRODUCTION=rugqcumiuqrjbfwpuslm … node scripts/production/auth-email.mjs --apply   # 🔒
```

El script se niega a continuar en estos casos:
- el proyecto no es el de Production fijado;
- la Site URL de Production no es `https://mybusinessai.site` (paso 2);
- falta algún registro DNS de Resend.

Solo escribe `smtp_*` y el cuerpo de las dos plantillas, y lo verifica leyendo la configuración de nuevo. No envía correos.

## 4. Variables de Vercel Production 🔒

`vercel-env.mjs` (plan) marca cada una como PASS o MISSING. Sin valores:

| Variable | Valor |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Proyecto `rugqcumiuqrjbfwpuslm` |
| `SUPABASE_SERVICE_ROLE_KEY` | Production (secreta) |
| `NEXT_PUBLIC_APP_URL` | `https://mybusinessai.site` (paso 1.4) |
| `APP_ENV` | `production`. La app solo acepta entonces claves LIVE de Stripe (`src/lib/env.ts`). |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | LIVE (paso 5) |
| `RESEND_API_KEY` / `EMAIL_FROM` | Recordatorios de cobro, p. ej. `BusinessAI <no-reply@mail.mybusinessai.site>` |
| `ANTHROPIC_API_KEY`, `ASSISTANT_SERVER_KEYS` | Opcional: sin ellas el asistente queda cerrado (`docs/INTELLIGENCE.md`) |
| `PLAID_*`, `BANK_SERVER_KEYS`, `BANK_TOKEN_KEYS` | Opcional: sin ellas la banca queda «no configurada» (`src/lib/banking/config.ts`, `docs/BANKING.md`) |
| `CRON_SECRET` (≥ 32 caracteres) + `SUPABASE_SERVICE_ROLE_KEY` | Opcional: programador `/api/cron/run` (gastos recurrentes, seguimiento de cobros, alertas de comidas, recordatorios automáticos si la empresa los activa). Requiere el borrador 0048 y programar la llamada (`docs/SCHEDULER.md`) |
| `POS_SERVER_KEYS`, `POS_TOKEN_KEYS`, `POS_CRON_SECRET` y claves de cada proveedor | Opcional: sin ellas el TPV queda «no configurado» (`src/lib/pos/config.ts`, `docs/POS.md`) |
| `OCR_PROVIDER`, `AZURE_DOCINTEL_*` | Opcional: OCR externo de documentos |

Los módulos opcionales dependen de las migraciones de la fase 2, así que no se activan antes de ella.

## 5. Stripe LIVE 🔒

1. Activar la cuenta en Stripe (datos de empresa y cuenta bancaria).
2. Crear un producto y un precio mensual por plan, en modo LIVE, con estos *lookup keys*:
   - `businessai_basic_monthly`
   - `businessai_pro_monthly`
   - `businessai_premium_monthly`

   Los importes los decide el propietario. Configurar también el **Customer Portal** como en test: cambiar tarjeta,
   cambiar de plan, historial de facturas y cancelar al final del periodo. Todo esto (productos, precios, portal y
   webhook) lo prepara `scripts/production/stripe-live.mjs`:
   ```bash
   STRIPE_SECRET_KEY=sk_live_… node scripts/production/stripe-live.mjs            # plan: solo lectura
   STRIPE_SECRET_KEY=sk_live_… CONFIRM_STRIPE_LIVE=businessai-production \
     node scripts/production/stripe-live.mjs --apply                              # 🔒 crea o completa solo lo que falta
   ```
   - **Cuenta:** muestra `charges_enabled`. Si la cuenta aún no puede cobrar, `--apply` se detiene sin escribir nada.
   - **Productos:** reutiliza el producto activo con `metadata.businessai_plan=<plan>` y solo lo crea si no existe.
     Si hay más de uno, se detiene para que se resuelva en el Dashboard.
   - **Precios:** reutiliza el precio con el *lookup key*. Nunca modifica un precio existente, porque en Stripe son
     inmutables. Antes de reutilizarlo comprueba tres cosas:
     - que pertenece al producto de su plan;
     - que es en USD;
     - que es recurrente mensual.

     Si algo no cuadra, se detiene **antes** de tocar el Customer Portal y el webhook. Un importe distinto del
     catálogo solo genera un aviso. Por defecto usa los del catálogo (19.99 / 39.99 / 59.99 USD); se pueden cambiar con `--basic`,
     `--pro` y `--premium`, en céntimos.
   - **Webhook:** si el endpoint de Production ya existe, le **añade** los eventos que falten, conservando el mismo
     endpoint y el mismo *signing secret*. Nunca crea un segundo endpoint. Si hay varios, se detiene.
   - Crear estos objetos no cobra a nadie. El script nunca imprime el *signing secret*.

   **Permisos de la clave.**
   - Una clave secreta `sk_live_…` tiene todos los permisos.
   - Una clave restringida `rk_live_…` solo funciona si tiene **todos** estos. Si le falta alguno, el script se
     detiene e indica qué recurso fue rechazado.

   | Recurso | Plan (solo lectura) | `--apply` |
   |---|---|---|
   | Account (para `charges_enabled`) | Read | Read |
   | Products | Read | Write |
   | Prices | Read | Write |
   | Customer portal | Read | Write |
   | Webhook endpoints | Read | Write |

   - Usar esta clave solo para preparar Stripe y revocarla después.
   - La clave que usa la app en Vercel (`STRIPE_SECRET_KEY`) es otra.
3. **Alternativa manual del webhook** (solo si no se usa el script del paso 2): **Developers → Webhooks → Add
   endpoint** en modo LIVE, con `https://mybusinessai.site/api/stripe/webhook` y estos eventos:
   - `checkout.session.completed`
   - `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`
   - `customer.subscription.paused`, `customer.subscription.resumed`, `customer.subscription.trial_will_end`
   - `invoice.paid`, `invoice.payment_failed`, `invoice.payment_action_required`

   Con el script o a mano, el *Signing secret* del endpoint se copia desde el Dashboard a `STRIPE_WEBHOOK_SECRET`
   en Vercel Production. No crear un segundo endpoint para la misma URL.
4. **Settings → Billing → Manage failed payments:** igual que en test (`docs/BILLING.md` §2).
5. **URLs de retorno.** No se configuran en Stripe: la app las construye con `NEXT_PUBLIC_APP_URL` en cada sesión.

   | Momento | URL |
   |---|---|
   | Checkout completado | `https://mybusinessai.site/billing?checkout=success` |
   | Checkout cancelado | `https://mybusinessai.site/billing?checkout=cancelled` |
   | Salida del Customer Portal | `https://mybusinessai.site/billing` |

   Fuentes: `src/lib/billing/checkout.ts` y `src/app/api/stripe/portal/route.ts`.
6. **Settings → Business → Public details:** sitio web `https://mybusinessai.site`, más el correo de soporte y los
   enlaces a términos y privacidad. Stripe los muestra en Checkout y en los recibos.

## 6. Migraciones y despliegue 🔒

Requisitos previos:
- paso 0 en PASS;
- prueba de copia de seguridad (`production:backup-proof`);
- decisión de gracia (`docs/PRODUCTION_GRACE_OPTIONS.md`).

Pasos:
1. Fase 1, una migración por ejecución y en este orden (no es el orden numérico):
   `0005_security_baseline` → `0007_storage_company_assets` → `0009_private_signatures` → `0006_payments_document_fk`
   → `0008_definer_function_grants`. Para cada una: `production:plan:<m>` → `production:migrate:<m>`. Si Actions sigue
   sin secretos, en el contenedor del paso 0 se usa este comando, con `read -rs` para la URL y la frase:
   `TARGET=<m> MODE=apply CONFIRM_PRODUCTION=rugqcumiuqrjbfwpuslm bash scripts/production/run-local.sh`.
   Hace plan → respaldo cifrado con prueba de restauración → aplicar → verificar → respaldo posterior. Se detiene
   ante cualquier FAIL. Guarde la frase de respaldo fuera del equipo.
2. Fase 2 (0010 en adelante) en una ventana de mantenimiento, con `PRODUCTION_PHASE2_DECISION`.
3. Merge del PR #1 y despliegue de Production en Vercel.
4. Prueba real de registro y recuperación con un buzón autorizado: un correo de cada tipo.

## Pendiente fuera de la plataforma

- **Plan de Supabase de Production (`businessai-dev`, ref `rugqcumiuqrjbfwpuslm`) 🔒 (tiene coste).** El proyecto
  tuvo que reactivarse; Supabase solo pausa así los proyectos del plan Free (por inactividad), y mientras está pausado
  la app no funciona para ningún cliente. Antes de aceptar clientes y pagos reales: pasarlo a un plan de pago
  (Supabase → Organization → Billing) para que no vuelva a pausarse y tenga copias de seguridad diarias. Decisión del
  propietario.

- Textos legales definitivos (términos, privacidad) y sus versiones en inglés.
- Correo de soporte visible en la app.
- Actualizar la descripción del PR #1.
- Revocar `SUPABASE_ACCESS_TOKEN` (repositorio) cuando terminen los pasos 2–3.
