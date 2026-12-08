# Verificación en dos pasos (MFA, TOTP)

Estado: **implementado y probado en local** (borrador `supabase/migrations/0052_mfa.sql` con STAGING-GATE, no aplicado en Staging ni
Production). Proveedor: Supabase Auth MFA (TOTP), incluido en todo proyecto de Supabase sin claves adicionales.

## Qué hace

| Pieza | Dónde | Comportamiento |
|---|---|---|
| Activar | Configuración → Mi cuenta | El usuario escanea el QR (o escribe la clave) en su app de autenticación y confirma con un código. La clave se muestra una sola vez. Un código erróneo se rechaza. |
| Iniciar sesión | `/login` → `/login/mfa` | Tras la contraseña, quien tiene un factor verificado debe escribir el código. Hasta entonces cada página redirige al paso del código y la API de la app responde 401. |
| Base de datos (0052) | `has_permission`, `is_company_member`, `has_company_role` | Una sesión solo con contraseña (`aal1`) de un usuario con factor verificado **no es miembro de ninguna empresa**: RLS oculta todas las filas y las funciones de los módulos se niegan. Así, una contraseña robada usada directamente contra la API no lee ni escribe nada. Usuarios sin factor: sin cambios. |
| Base de datos (0052, revisión) | funciones de cuenta, `wf_is_self`, `payables_role`, política `ba_mfa_required` | Las funciones que deciden por su cuenta (transferir propiedad, salir de la empresa, pedir el borrado de la cuenta, crear empresa, aceptar invitación, vincular empleado) responden `MFA_REQUIRED`; el autoservicio del empleado y la propia solicitud de borrado quedan ocultos; una política RESTRICTIVA en cada tabla con `company_id` / `user_id` lo garantiza aunque una política futura olvide la comprobación. |
| Sesión antigua | layout de la app y `/login/mfa` | Una sesión abierta en otro dispositivo **antes** de activar MFA (su cookie no tiene el factor) se envía al paso del código: se consultan los factores actuales con `getUser()`. |
| Páginas públicas | `/invite`, `/clock/link` | Si la base de datos responde `MFA_REQUIRED`, llevan al paso del código y vuelven a la invitación o al enlace. |
| Desactivar | Mi cuenta | Requiere marcar la confirmación y una sesión que ya pasó el código (Supabase Auth exige `aal2`). |

No se decide aquí si MFA es **obligatorio** para algún rol: es opcional por usuario. Hacerlo obligatorio (p. ej.
para dueños y administradores) es una decisión del propietario y un cambio pequeño posterior.

## Pruebas

- SQL `136_mfa` (37/0): `aal1` con factor → sin acceso ni escritura; `aal2` → igual que antes; sin factor o con
  factor no verificado → sin cambios; aislamiento entre empresas intacto; permisos de las funciones; funciones de
  cuenta y autoservicio del empleado; política restrictiva en todas las tablas de empresa / usuario.
- Arnés: escenario 63 (aplica / reaplica, suites con 0052, rollback con huella idéntica).
- Unit `tests/mfa.test.ts` (4); E2E `npm run test:e2e:mfa` (24/0: incluye la sesión antigua y las funciones de cuenta
  por la API REST con un token solo de contraseña). La pila local implementa los endpoints MFA de
  Supabase Auth con códigos RFC 6238 reales y guarda los factores en `auth.mfa_factors` para que la regla de la base
  de datos se aplique de verdad.

## Para activarlo en un entorno real

1. Supabase → Authentication → Multi-Factor: TOTP habilitado (lo está por defecto).
2. Aplicar `0052_mfa.sql` (con autorización; `scripts/staging/draft-gate.sh`). Sin 0052 la app ya pide el código,
   pero la base de datos no lo exige.
3. Rollback: `0052_rollback.sql` devuelve las tres funciones a su versión de 0014a y las funciones de cuenta a la de
   0045, y quita las políticas `ba_mfa_required`; los factores siguen en Supabase Auth.

## Revisión de seguridad (etapa de validación)

Método: base local con todas las migraciones y 0046–0052; cada política RLS que no pasa por los tres helpers y cada
función `SECURITY DEFINER` ejecutable por `authenticated` revisadas una a una; las sospechosas reproducidas con una
sesión `aal1` de un usuario con factor (primero fallando, luego corregidas).

| Vía | Resultado |
|---|---|
| Inicio de sesión | Contraseña → `/login/mfa`; sin código, cada página redirige y `/api/*` responde 401. ✔ |
| API directa (PostgREST) con token `aal1` | Tablas vacías, escrituras rechazadas, funciones de módulos `FORBIDDEN`. **Corregido:** `transfer_ownership`, `leave_company`, `account_deletion_request` / `_cancel`, `create_company`, `accept_invitation`, `claim_employee_access` funcionaban sin el segundo factor. |
| Políticas propias de usuario | **Corregido:** la ficha del empleado (`employees.user_id`), sus marcajes, turnos, contactos y documentos (`wf_is_self`) y la solicitud de borrado eran visibles con `aal1`. Ahora también una política restrictiva en cada tabla. |
| Cliente con clave de servicio | Stripe checkout / portal y Plan validan primero la membresía con la sesión del usuario (bloqueada en `aal1`); webhooks y cron usan secretos propios. ✔ |
| Sesiones existentes | **Corregido:** una sesión anterior a la activación no pasaba por el paso del código (la base de datos ya le negaba los datos, pero la app la dejaba en pantallas vacías). |
| Recuperación de contraseña | Da una sesión `aal1`: tras cambiarla se cierra la sesión y el inicio pide el código. Pendiente de comprobar en Staging si Supabase exige `aal2` para cambiar la contraseña de un usuario con factor (prueba M-6 de `LAUNCH_VALIDATION.md`). |
| Límite de intentos | Lo aplica Supabase Auth (la pantalla muestra «demasiados intentos» con 429). La pila local no lo simula: prueba M-7 en Staging. |
| Desactivar | Requiere confirmación y `aal2` (Supabase Auth). ✔ |
| Cambio de dispositivo | Con el dispositivo antiguo: entrar con código → desactivar → activar en el nuevo. La pantalla no permite añadir un segundo dispositivo mientras haya uno verificado. |
| Pérdida del dispositivo | **Sin códigos de recuperación ni segundo dispositivo.** Solo soporte puede devolver el acceso: procedimiento y script en § «Recuperación» (abajo). |
| Funciones auxiliares de solo lectura | **Corregido en el borrador 0053** (`docs/LAUNCH_VALIDATION.md` §4): `invoice_paid`, `bill_status`, `inventory_on_hand`, `ledger_base_currency`, `payroll_run_published` y otras 7 respondían a quien conociera el UUID exacto; ahora solo dentro de los permisos de quien llama, y con 0052 nada a una sesión `aal1`. |

## Recuperación (dispositivo perdido o cambiado sin el antiguo)

### Limitaciones actuales (decisión del propietario si se cambian)

- **No hay códigos de recuperación.** Quien pierde el teléfono no puede entrar por sí mismo.
- **No hay segundo dispositivo.** La pantalla no deja registrar otro factor mientras haya uno verificado; un respaldo
  en otro teléfono solo es posible si la app de autenticación sincroniza (p. ej. 1Password, Authy).
- **Solo soporte con la clave de servicio** puede quitar el factor. Eso hace que la seguridad dependa de la
  verificación de identidad que haga soporte: un atacante con la contraseña que convenza a soporte entra.
- **Quitar el factor no cierra las sesiones ya abiertas** (siguen con su nivel hasta que caducan); tampoco cambia la
  contraseña. Por eso el procedimiento incluye el restablecimiento de contraseña.
- Para un **dueño único** de una empresa, perder el acceso bloquea la administración de la empresa hasta la
  recuperación. Recomendación: al menos dos personas con rol dueño o administrador por empresa.
- MFA es opcional por usuario; no hay política que lo exija a dueños o administradores.

### Procedimiento de soporte (sin códigos de recuperación)

1. **Solicitud** por un canal registrado (correo a soporte desde la dirección de la cuenta). Abrir un ticket; nunca
   pedir contraseñas ni códigos por chat o teléfono.
2. **Verificar la identidad por un canal independiente**, al menos dos de: llamada al teléfono que consta en la
   empresa (no el que dé la persona en la solicitud); confirmación por otro dueño / administrador de la misma
   empresa; datos que solo conoce el titular (p. ej. número de la última factura emitida y su importe). Si la persona
   es el dueño único y no puede verificarse, **no** se quita el factor.
3. **Demostrar control del correo:** soporte envía el restablecimiento de contraseña (Supabase → Authentication →
   Users → «Send password recovery») y la persona fija una contraseña nueva. Esto invalida la contraseña antigua por
   si fue comprometida.
   Si Supabase no deja cambiar la contraseña sin el segundo factor (lo decide la prueba M-6 en Staging), hacer el
   paso 4 primero y el restablecimiento justo después, antes de avisar a la persona.
4. **Quitar el factor** (desde la máquina del operador; nunca en el chat ni en el repositorio):
   ```
   SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… OPERATOR=<nombre> \
     node scripts/ops/mfa-reset.mjs --email <correo> --ticket <ticket>            # simulación: muestra los factores
   … node scripts/ops/mfa-reset.mjs --user-id <uuid> --ticket <ticket> --apply --confirm <últimos 6 del uuid>
   ```
   El script solo borra factores del usuario indicado, exige la confirmación con los 6 últimos caracteres del id y
   muestra el correo enmascarado. Alternativa equivalente: Supabase → Authentication → Users → la persona → borrar sus
   factores MFA.
5. **Registrar** en el ticket la línea `SUPPORT-LOG …` que imprime el script (ticket, hora, operador, usuario, factores
   quitados) y cómo se verificó la identidad. La app no guarda este registro.
6. La persona entra con la contraseña nueva y **vuelve a activar MFA** en Mi cuenta. Avisar a los demás dueños /
   administradores de la empresa de que se hizo.

### Cambio de dispositivo (con el antiguo a mano)

Entrar con el código del dispositivo antiguo → Mi cuenta → desactivar (con la casilla de confirmación) → activar en
el nuevo. No necesita soporte.

### Pruebas

- E2E `mfa` (local): un usuario con factor queda en el paso del código; el script en simulación lista el factor y no
  cambia nada; una confirmación errónea no borra nada; con un token de usuario en lugar de la clave de servicio la API
  de administración lo rechaza; aplicado, borra solo el factor de esa persona (el de otro usuario sigue) e imprime la
  línea de registro; después la persona entra con la contraseña. La API de administración de Auth en la pila local es
  un doble: en Staging se repite con Supabase real (prueba M-9 de `docs/LAUNCH_VALIDATION.md`).
- Unit `tests/mfa-reset.test.ts`: argumentos obligatorios, enmascarado, sin credenciales no llama a nada.
