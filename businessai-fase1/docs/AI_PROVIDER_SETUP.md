# Proveedor de IA real (Anthropic): configuración segura y prueba

**Estado:** el asistente está implementado contra la API real de Anthropic (SDK
oficial), pero **todavía no se ha llamado al proveedor real**: no hay clave
configurada en ningún entorno y no se ha generado gasto. Este documento es el
procedimiento para hacerlo cuando el propietario lo autorice.

> **Reglas de oro.** La clave nunca se escribe en el código, en un commit, en un
> issue, en un chat ni en un registro. Nunca va en una variable `NEXT_PUBLIC_*`.
> Solo la leen el servidor y el script de prueba. Si se expone, se revoca de
> inmediato (§7).

## 1. Antes de empezar (decisiones del propietario)

1. **Autorización escrita** para crear una cuenta de pago en Anthropic y para la
   prueba real (costo de la prueba: una fracción de centavo).
2. **Entorno**: primero **Staging** (Vercel Preview + Supabase Staging). Production
   solo después de una prueba correcta en Staging y con otra autorización.
3. **Límite de gasto** en la consola de Anthropic (Workspace de BusinessAI): poner
   un tope mensual bajo al principio. BusinessAI aplica además sus propios límites
   por plan (`assistant_limits`, alertas 50/80/100 %).

## 2. Crear la clave

1. En la consola de Anthropic, crear un **Workspace** «BusinessAI Staging» (y otro
   para Production más adelante): las claves, el gasto y los límites quedan separados.
2. Crear una **API key** en ese workspace. Copiarla **directamente** al gestor de
   secretos del paso 3 (no a un documento ni a un mensaje).

## 3. Guardar la clave en el servidor

| Dónde | Cómo |
|---|---|
| **Vercel (Staging / Preview)** | Project → Settings → Environment Variables → `ANTHROPIC_API_KEY`, tipo *Sensitive*, solo en el entorno *Preview* (o el de Staging). Nunca *Development* compartido. Volver a desplegar la Preview para que la tome. |
| **Sesión de desarrollo en la nube (Claude Code)** | El formulario seguro de credenciales del entorno **no admite** claves de `api.anthropic.com` (limitación de la plataforma, comprobada). La única vía es que el propietario añada él mismo, en la configuración del entorno, la variable **`BUSINESSAI_STAGING_ANTHROPIC_KEY`** (clave del workspace *BusinessAI Staging*, nunca de Production) y abra una sesión nueva. **Nunca** llamarla `ANTHROPIC_API_KEY`: el propio cliente de la sesión podría usarla. Solo la lee el guardián de gasto (§5). |
| **Máquina local** | Archivo `.env.smoke.local` (ignorado por git: `.gitignore` excluye `.env*`), permisos `600`, cargado solo para el comando de prueba. |

Variables relacionadas (todas **solo servidor**): `ASSISTANT_MODEL` (opcional, un
modelo registrado), `ASSISTANT_ROUTER`, `ASSISTANT_ROUTER_POLICY`,
`ASSISTANT_TURN_DEADLINE_MS`, `ASSISTANT_DISABLED=1` (apagado de emergencia).
`ANTHROPIC_BASE_URL` no se define en Staging ni en Production.

## 4. Clave de firma del servidor (obligatoria)

El asistente no arranca sin una clave de firma registrada (0030: las escrituras
internas van firmadas). Es **otro** secreto, generado por nosotros:

1. Generar 32 bytes aleatorios en una máquina de confianza: `openssl rand -base64 32`.
2. Guardar en Vercel `ASSISTANT_SERVER_KEYS=stg1:<base64>` (Sensitive, Preview).
3. Registrar **la misma** clave en la base de datos de Staging, como propietario de
   la base de datos (editor SQL de Supabase, no desde la app):
   `select public.assistant_set_server_key('stg1', '<base64>');`
   El editor SQL guarda historial: borrar la consulta después o usar una sesión
   `psql` sin historial. Ningún usuario de la app puede registrar claves.

## 5. Guardián de gasto y prueba real mínima (una llamada)

Todo el tráfico real de las pruebas pasa por `scripts/assistant/spend-guard.mjs`, un proxy
local (solo `127.0.0.1`) que es el **único** que lee la clave (`BUSINESSAI_STAGING_ANTHROPIC_KEY`).
Los clientes (smoke, benchmark, la aplicación local) envían una clave ficticia que el guardián
sustituye. Cómo aplica el límite:

1. Tope `BA_SPEND_CAP_USD` (por defecto **4.50**); se niega a arrancar con más de **US$5**
   (límite del propietario para esta fase).
2. Antes de cada llamada cuenta los tokens de entrada exactos (`count_tokens`, gratuito) y
   **reserva el peor caso**: entrada × la tarifa más alta posible (incluida escritura en caché
   y contexto largo) + `max_tokens` × la tarifa de salida más alta. Si gastado + reservado +
   esta reserva supera el tope, **la llamada no se envía** (429 `budget_exceeded`).
3. Las llamadas se serializan: dos solicitudes concurrentes no pueden sobrepasar el tope.
4. Al terminar, liquida el costo **real** con el `usage` de la respuesta (JSON o SSE) y las
   tarifas del registro (`src/lib/intelligence/registry.ts`, comprobado por prueba). Si el
   costo real superara la reserva, se detiene como **UNSAFE**.
5. El gasto se acumula en `~/.businessai/real-ai-spend.jsonl` (permisos 600, sin texto de
   prompts ni la clave) y **sobrevive a reinicios**: el tope es de toda la fase.
6. Solo `POST /v1/messages` y `/v1/messages/count_tokens`, solo modelos registrados, sin
   herramientas de servidor ni campos que cambien el precio (§5b), `max_tokens` ≤ 8192. Los errores de la API no se facturan.
7. `GET /__guard/status` (tope, gastado, restante) y `GET /__guard/inspect` (en memoria:
   herramientas ofrecidas y resultados de herramientas que vio el modelo, para verificar que
   la IA usa datos reales; nunca se escribe en disco).

Segunda barrera recomendada: límite mensual de gasto del workspace *BusinessAI Staging* en
la consola de Anthropic.

```bash
node scripts/assistant/spend-guard.mjs &                          # lee BUSINESSAI_STAGING_ANTHROPIC_KEY (no se imprime)
ASSISTANT_SMOKE_ALLOW_PAID=1 node scripts/assistant/smoke-real.mjs --guard http://127.0.0.1:3599
# opcional: --model claude-sonnet-5-5   (por defecto claude-haiku-5-5, el más barato)
```

El smoke y el benchmark **se niegan** a una ejecución real sin `--guard` (aunque haya una
clave en el entorno) y comprueban que el guardián reenvía a la API real.

Salida esperada (sin la clave, sin ningún fragmento de ella):

```json
{ "ok": true, "real_provider": true, "host": "api.anthropic.com", "model_requested": "claude-haiku-5-5",
  "model_served": "claude-haiku-5-5", "stop_reason": "end_turn", "reply": "OK",
  "usage": { "input_tokens": 30, "output_tokens": 2 }, "latency_ms": 900, "request_id": "req_…" }
```

Errores posibles: `auth` (clave inválida o revocada), `permission`, `rate_limit`,
`model_not_found`, `overloaded_or_server`, `network`, `timeout`. El script sale con
código 2 y **no llama a nadie** si falta `ASSISTANT_SMOKE_ALLOW_PAID=1` o el guardián.
Sin costo, el mismo script se comprueba contra el doble local:
`node scripts/assistant/smoke-real.mjs --double http://127.0.0.1:<puerto> --key <clave del doble>`.

## 5b. Guardián AISLADO: la clave solo la lee el proceso del guardián

Requisito del propietario: ni Claude Code ni sus comandos pueden leer la clave. **En la sesión en la
nube no es posible**: allí Claude Code se ejecuta como `root` con `sudo` sin contraseña, y root lee
cualquier archivo y la memoria de cualquier proceso (comprobado). Las pruebas pagadas se harían en el
**ordenador del propietario (Linux)**, con Claude Code como usuario normal y **sin sudo sin contraseña**.

### Quién puede leer o modificar qué

| Recurso | Dueño / permisos | Claude Code (usuario normal) | Aplicación local | Proceso `ba-guard` | Propietario (sudo) |
|---|---|---|---|---|---|
| `/etc/ba-guard/anthropic.key` | `ba-guard` 600, carpeta 700 | no lee, no lista | no | **lee** | sí |
| `/var/lib/ba-guard/real-ai-spend.jsonl` (gasto) | `ba-guard` 600, carpeta 700, `chattr +a` | no lee, no borra, no edita | no | solo **añade** líneas | sí |
| `/opt/ba-guard/spend-guard.mjs` y `start.sh` | `root` 644 / 755 | lee, **no modifica** | — | ejecuta | sí |
| Entorno y memoria del proceso del guardián | usuario `ba-guard`, `env -i` | no lee, no depura, no lo detiene | no | — | sí |
| Repositorio, aplicación, base de datos local | usuario normal | lee y modifica | lee | no | sí |
| Clave que ve la aplicación | — | `guarded-dummy-key` (ficticia) | ficticia | — | — |
| `http://127.0.0.1:3599` (guardián) | — | puede **usarlo** (dentro del tope) | lo usa | — | — |

Claude Code puede **gastar a través del guardián** (es su función) pero nunca más allá del tope, y no
puede ver la clave ni cambiar el tope, el código del guardián ni el registro.

### Puesta en marcha (solo con autorización del propietario)

1. Revisar `scripts/assistant/guard-isolated/setup-linux.sh` (≈60 líneas) **antes** de ejecutarlo con
   sudo: es el único paso que corre código del repositorio como root.
2. `sudo bash scripts/assistant/guard-isolated/setup-linux.sh <usuario-normal>` — pega la clave en su
   terminal (entrada oculta); instala copias **de root** del guardián y del lanzador en `/opt/ba-guard`,
   crea el registro como solo-añadir y muestra las huellas sha256.
3. Cada sesión: `sudo /opt/ba-guard/start.sh` (nunca el archivo del repositorio; el lanzador se niega
   a ejecutarse desde otra ruta). Tope 4.50 y rutas fijas en el código: el entorno no las cambia.
4. Comprobación como usuario normal: `bash scripts/assistant/guard-isolated/check-isolation.sh`
   (15 sondas; todas deben dar *ok*, incluida la que comprueba que el puerto 3599 pertenece a `ba-guard`).
5. Al terminar la fase: revocar la clave en la consola y `sudo rm /etc/ba-guard/anthropic.key`.

### Cómo se garantiza que el gasto acumulado no se borra ni se altera

- El archivo y su carpeta pertenecen a `ba-guard` (600/700): el usuario normal no puede leerlo,
  truncarlo, renombrarlo ni borrarlo; tampoco crear otro en esa carpeta.
- `chattr +a`: ni el propio proceso del guardián puede reescribirlo; solo añadir.
- Ruta fija en modo aislado: un lanzador no puede apuntar a un registro nuevo y vacío.
- Modo aislado: el registro **debe existir** (lo crea `setup-linux.sh`); si faltara, el guardián no
  arranca, así que borrarlo no reinicia el gasto. Clave, registro y sus carpetas se comprueban con
  `lstat`: un enlace simbólico se rechaza antes de leer la clave.
- Una parada por respuesta anómala (UNSAFE) o por el límite de Anthropic se escribe en el registro
  (`stopped`): **reiniciar el guardián no la levanta**; solo el propietario, con root, puede revisarla.
- Línea `reserved` escrita y sincronizada (`fsync`) **antes** de reenviar; si el proceso muere, al
  reiniciar esa reserva cuenta como gastada. Un registro dañado impide arrancar (falla cerrado).
- Solo root puede deshacer lo anterior. Por eso existe el **segundo límite** en Anthropic, que no
  depende de esta máquina.

### Lo que rechaza el guardián (revisión de formas de saltarse el tope)

| Vía | Defensa |
|---|---|
| Llamar directo a la API | la máquina no tiene la clave: 401 |
| Campos que cambian el precio: `speed` (rápido ×2), `inference_geo`, `service_tier`, `fallbacks` (otro modelo responde), `container`, `mcp_servers`, `context_management`, `cache_control` de nivel superior, TTL de caché de 1 h, `output_config.task_budget`, herramientas de servidor | rechazados antes de llamar (400) |
| Cabecera `anthropic-beta` | rechazada; nunca se reenvía |
| Respuesta cobrada distinto (otro modelo, modo rápido, residencia, caché 1 h, herramientas de servidor, iteraciones extra) | se cobra la reserva completa y el guardián se **detiene** (UNSAFE) |
| Petición enorme o error de conteo | cuerpo ≤ 2 MB, entrada ≤ 60 000 tokens, salida ≤ 8 192: el peor caso de una petición queda muy por debajo del margen 5.00 − 4.50 |
| Peticiones simultáneas | cola de una en una |
| Cuerpo gigante (agotar memoria) | se descarta lo que pasa de 2 MB sin acumularlo; respuesta 413 |
| `anthropic-version` arbitraria | solo versiones conocidas; otra → 400 |
| Proveedor colgado | corte a los 10 min; se cobra la reserva completa |
| Variable que apunte la clave a otro servidor / redirección del proveedor | en modo aislado el destino es fijo (`api.anthropic.com`); las redirecciones nunca se siguen |
| Reinicio para «olvidar» una parada | la parada está en el registro y persiste |
| Otro programa escucha antes en 3599 y se hace pasar por el guardián | `check-isolation.sh` exige que el puerto pertenezca a `ba-guard`; los resultados reales se cotejan con el uso de la consola (ids de petición) |
| Proxy o CA elegidos por el usuario normal (interceptar la clave) | el lanzador usa `env -i` y no transmite `HTTPS_PROXY` ni certificados: requiere salida HTTPS directa |
| Lanzador o binario de Node sustituidos | el lanzador solo corre desde `/opt/ba-guard/start.sh` y comprueba que guardián, `node-path`, Node y **todas** sus carpetas superiores son de root, sin escritura de grupo/otros ni enlaces |
| Corte del stream / caída del proceso | reserva completa cobrada / línea `reserved` |
| Límite de Anthropic alcanzado | el guardián se detiene también |
| Tarifas distintas a las reales | el registro coincide con las tarifas publicadas (Opus 5.5 $4/$20, Sonnet 5.5 $2/$10, Haiku 5.5 $0.10/$0.50 — $0.50/$2.50 sobre 100k —, Fable 5.2 $8/$40; caché 5 min ×1.25, lectura según modelo); una prueba mantiene guardián y registro iguales |

### Segundo límite, independiente, en Anthropic (lo configura el propietario)

1. En la Claude Console, crear un workspace **propio** `BusinessAI Staging` (no usar el *default*: la
   documentación indica que el límite del workspace por defecto puede no contar algunos usos).
2. Settings → Workspaces → `BusinessAI Staging` → límites: **límite de gasto mensual US$5**.
3. Crear la clave de API **dentro de ese workspace** (nunca una de Production).
4. Opcional: alertas en *Spending* (`platform.claude.com/spending/spend-limits`). No bajar el límite
   de la **organización** si comparte organización con Production.

Al alcanzarlo, Anthropic responde 400 «You have reached your specified workspace API usage limits» y el
guardián se detiene. El límite es mensual (se reinicia el día 1 a las 00:00 UTC): tras la fase, revocar
la clave. La documentación no garantiza que el corte sea exacto al céntimo con peticiones en curso; por
eso el guardián (4.50) es la barrera principal y la de Anthropic (5.00) la de respaldo.

### Riesgos residuales (decisión del propietario)

- **Confianza inicial**: `setup-linux.sh` y la copia congelada vienen del repositorio que Claude Code
  puede editar. El propietario debe revisarlos antes de ejecutarlos con sudo (o anclarlos a un commit
  revisado, lo que requiere su autorización).
- **sudo del propietario**: si su usuario tiene sudo sin contraseña o una sesión de sudo abierta que
  Claude Code pueda reutilizar, todo el aislamiento cae (`check-isolation.sh` lo comprueba).
- **Node del sistema**: debe ser de root (el script rechaza uno modificable por el usuario).
- El guardián no evita que Claude Code **use** el presupuesto: lo limita a 4.50.
- **No validado en un sistema real**: la instalación endurecida (usuario `ba-guard`, `/etc`, `/opt`,
  `chattr`) no se ha ensayado; el ensayo en esta sesión fue bloqueado y aquí Claude Code es root. Las
  garantías del código se prueban como el usuario `nobody` (34 pruebas), no la instalación completa.
- Entre el `install` y la huella sha256 no hay carrera útil (la huella es de la copia instalada), pero
  la copia procede del repositorio: comparar la huella con la del commit revisado es obligatorio.

## 6. Prueba en la aplicación y benchmark real

1. En la Preview de Staging, con la clave y la firma configuradas: abrir el
   asistente, preguntar «¿Qué facturas están vencidas?» y comprobar «Cifras
   verificadas», el modelo y el costo del turno en `/assistant/insights`.
2. Benchmark real (autorizado aparte; cuesta más), siempre a través del guardián:
   `BENCH_ALLOW_PAID=1 node bench/run.mjs --provider anthropic --guard http://127.0.0.1:3599 [--cases …] [--mode engine|app]`.
   La aplicación local recibe `ANTHROPIC_BASE_URL=<guardián>` y `ASSISTANT_METERED_PROXY=1`
   (fuera de producción): sus costos se registran como **reales**, no como `test`.
   Casos `realOnly` (preguntas adversariales a un modelo real: otra empresa, rol sin
   permiso, tarifa privada, instrucción inyectada, fuga del prompt, mover dinero) y
   escenarios de error sin costo: `--scenario bad_key` (guardián con clave inválida → error
   `auth`) y `--scenario tiny_cap` (tope menor que una llamada → rechazada antes de la API).
   Solo un informe **real** con la puerta superada permite aprobar modelos por nivel
   (`src/lib/intelligence/approvals.json`, revisión humana).

## 7. Rotación, revocación e incidentes

- **Rotación** (cada 90 días o al cambiar el equipo): crear clave nueva → actualizar
  Vercel → redesplegar → comprobar con §5 → revocar la anterior en la consola.
- **Clave de firma**: añadir `stg2:<base64>` como primera entrada de
  `ASSISTANT_SERVER_KEYS` y registrarla; retirar la vieja con
  `assistant_retire_server_key('stg1')` cuando no queden turnos abiertos.
- **Si una clave se expone** (commit, captura, chat): revocarla en la consola **de
  inmediato**, crear otra, revisar el uso del workspace y, si estaba en git, limpiar
  el historial con el propietario del repositorio.
- **Apagado de emergencia**: `ASSISTANT_DISABLED=1` en Vercel y redesplegar.

## 8. Lo que el código garantiza (probado)

- La clave solo se lee en el servidor (`src/lib/assistant/config.ts`); las pruebas
  `tests/assistant-boundaries.test.ts` comprueban que no hay `NEXT_PUBLIC_` de
  secretos ni rol de servicio.
- `publicAssistantState` nunca devuelve la clave ni la URL al navegador.
- Errores del proveedor → códigos cortos; el texto del error del proveedor no se
  muestra al usuario ni se guarda con la clave.
- Sin clave o sin firma registrada, el asistente **no responde** y lo dice: no hay
  respuestas simuladas fuera de las pruebas locales.
