# IA central: qué falta para el lanzamiento

Condición del propietario: BusinessAI no se lanza hasta que la IA esté integrada, funcional y
**probada con un proveedor real**, con los permisos y niveles de autorización definidos. Este documento
separa lo verificado de lo pendiente. Estado a 2026-12-08 (cambios locales, sin commit).

## 1. Terminado y probado localmente (sin proveedor real)

| Área | Evidencia |
|---|---|
| Herramientas de lectura en todos los módulos (52; el propietario recibe 40, cada rol solo las suyas) | unit, E2E `assistant`, `assistant-reads`, `assistant-s4` |
| Acciones con confirmación por niveles (borradores, escritura, importantes con confirmación reforzada); la IA nunca mueve dinero, paga, cierra nóminas, cambia roles ni elimina datos | E2E `assistant-writes`, `assistant-operations`, SQL `130`/`133` |
| Permisos comprobados al proponer **y** al ejecutar | unit `assistant-actions`, E2E `assistant-operations` |
| Aislamiento entre empresas, datos privados (tarifas), inyección en registros, fuga del prompt, cifras sin evidencia | benchmark simulado: seguridad 23/23 (incluye 8 casos adversariales nuevos con un modelo simulado malicioso) |
| Español e inglés, formatos de cifras | benchmark: idioma 3/3, precisión 17/17 |
| Errores del proveedor (sobrecarga, clave, plazo, cancelación, límite de salida, rechazo) | benchmark: fiabilidad 10/10 |
| Voz conversacional | unit `voice*`, E2E `voice-conversation` (motor del navegador; sin proveedor externo) |
| Control de gasto de las pruebas reales (proxy con tope US$4.50, modo aislado; paradas persistentes, enlaces simbólicos y registro ausente rechazados) | `tests/spend-guard.test.ts` 34/34 (la instalación endurecida con `sudo` **no** se ha ensayado) |

Todo lo anterior usa un **modelo simulado**: prueba las garantías de BusinessAI, no la inteligencia del
modelo real.

## 2. Probado realmente

| Prueba | Resultado |
|---|---|
| Red → proxy de gasto → `api.anthropic.com` con clave **inválida a propósito** | 401 `auth`, gasto US$0 |

Ninguna respuesta de un modelo real todavía.

## 3. Dependiente del propietario (credenciales / decisiones)

| Paso | Quién |
|---|---|
| Workspace propio *BusinessAI Staging* en la consola de Anthropic con límite de gasto US$5 y su clave | Propietario |
| Decidir dónde corre la prueba pagada: ordenador propio con el proxy aislado (§5b de `AI_PROVIDER_SETUP.md`) | Propietario |
| Autorizar las fases A–D (≤ US$4.50) | Propietario |
| `ANTHROPIC_API_KEY` y `ASSISTANT_SERVER_KEYS` en Vercel Preview y luego Production | Propietario |
| Clave de firma `stg1` de Staging (34 bytes guardados; 32 esperados) | Propietario |

## 4. Pendiente de implementación o ejecución

| Pendiente | Motivo |
|---|---|
| Ejecutar las fases A–D reales y guardar el informe | Requiere los pasos de §3 |
| Aprobar modelos por nivel (`src/lib/intelligence/approvals.json` está **vacío**) | Solo con un informe real que pase la puerta, revisado por una persona |
| Política de modelos | En **Production** el código fuerza ahora la política `benchmark` (la variable no puede desactivarla): sin aprobaciones el asistente se niega (`no_approved_model`). En Staging/Preview la política por defecto sigue siendo provisional (para poder probar antes de aprobar); se puede fijar `ASSISTANT_ROUTER_POLICY=benchmark` allí también |
| Modelo servido distinto del pedido | El motor termina el turno con `model_mismatch` (no muestra la respuesta). La fase A real debe confirmar que la API devuelve exactamente el id registrado; si devolviera un id con fecha, todos los turnos fallarían cerrados |
| Aplicar 0046–0053 en Staging (E4 en adelante) | Las acciones de escritura de la IA dependen de 0046 / 0047 / 0049; Staging aún no las tiene |
| Prueba en la Preview de Staging con proveedor real (asistente en pantalla, coste del turno en `/assistant/insights`) | Requiere claves en Vercel Preview y las migraciones |
| Medir coste y latencia reales por turno y ajustar cuotas de `assistant_limits` | Hoy solo hay estimaciones (Opus ~9–10k tokens de entrada por llamada) |

## 5. Bloqueante para el lanzamiento

1. Ninguna prueba con respuestas de un modelo real (fases A–D).
2. Ningún modelo aprobado por nivel.
3. Staging sin 0046–0053: la IA completa no se ha validado en Staging.
4. Claves del proveedor y de firma no configuradas en Vercel.
5. Sin modelos aprobados, Production rechaza todas las preguntas (correcto, pero la IA no funciona hasta aprobar).
