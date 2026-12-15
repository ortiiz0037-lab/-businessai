# Términos y privacidad: propuesta para completar los apartados pendientes

Estado: `/terminos` y `/privacidad` son **borradores**. Los apartados marcados con `<Pending>` se completan con:

- **Datos del titular (D):** solo el propietario puede darlos.
- **Decisión (E):** de negocio o legal, del propietario.
- **Redacción propuesta (P):** describe cómo funciona hoy el producto. El propietario y su asesor legal deben revisarla.

Nada de esto se ha aplicado a las páginas. Tras la aprobación se sustituye cada `<Pending>` por el texto final, se
quita el aviso de borrador (`src/components/legal.tsx`) y se pone la fecha de entrada en vigor.

## 1. Datos que debe proporcionar el propietario (D)

| Dato | Dónde se usa |
|---|---|
| Razón social (nombre legal de la empresa o persona titular) | Términos §1 y §15, Privacidad §1 |
| Número de registro (Departamento de Estado de PR u otro) | Términos §1 |
| Dirección postal | Términos §1 y §15, Privacidad §1 |
| Correo de contacto general y de soporte (p. ej. `soporte@mybusinessai.site`) | Términos §1 y §15 |
| Correo de privacidad (p. ej. `privacidad@mybusinessai.site`) | Privacidad §1 y §11 |
| Región de los proyectos de Supabase (Production) y de las funciones de Vercel | Privacidad §4 |
| Fecha de entrada en vigor | Cabecera de ambas páginas |

## 2. Decisiones del propietario (E), con la opción propuesta

| Apartado | Propuesta (P) |
|---|---|
| Términos §3, requisitos de uso | «El servicio está destinado a empresas y profesionales. Debes ser mayor de 18 años y tener capacidad para contratar en nombre de la empresa que registras.» |
| Términos §4, cambios de precio | «Avisaremos por correo y en la aplicación con al menos 30 días de antelación. El nuevo precio se aplica desde el siguiente periodo de facturación; puedes cancelar antes sin coste.» |
| Términos §6, IVU | **Decisión pendiente** (el código también la marca en `/precios`). Opciones: precios con IVU incluido, IVU añadido al cobrar mediante Stripe Tax, o no aplica. Requiere verificación contributiva. |
| Términos §8, reembolsos | «Durante la prueba gratuita no se cobra. Los pagos de periodos ya iniciados no se reembolsan, salvo cuando la ley lo exija o por un error de cobro atribuible a BusinessAI.» Coincide con el funcionamiento actual (cancelación al final del periodo). |
| Términos §9, contenido | «Tú conservas la titularidad del contenido que introduces. Nos concedes solo la licencia necesaria para alojarlo y mostrarlo al prestar el servicio. Mientras la cuenta esté activa o en solo lectura puedes consultar e imprimir tus documentos.» **Decisión:** la app no tiene hoy una exportación completa de datos (solo CSV de movimientos bancarios). No prometer exportación hasta que exista. Añadir el plazo de conservación tras la cancelación (ver Privacidad §7). |
| Términos §10, uso aceptable | «No puedes usar el servicio para actividades ilegales, fraude, suplantación, envío de spam, acceso no autorizado a otras cuentas, ni para cargar software malicioso. El incumplimiento puede suponer la suspensión de la cuenta.» |
| Términos §11, disponibilidad | «El servicio se presta "tal cual" y procuramos que esté disponible de forma continua, sin garantizar un nivel concreto. Nuestra responsabilidad total se limita al importe pagado en los 12 meses anteriores.» **Revisión legal obligatoria.** |
| Términos §12, suspensión | «Podemos suspender o cerrar una cuenta por impago prolongado, incumplimiento de estos términos o requerimiento legal, avisando por correo salvo urgencia.» |
| Términos §13 y Privacidad §10, cambios | «Avisaremos por correo y en la aplicación con al menos 30 días de antelación ante cambios relevantes.» |
| Términos §14, ley aplicable | Propuesta: leyes de Puerto Rico y tribunales de Puerto Rico. **Revisión legal obligatoria.** |
| Privacidad §2, papel de cada parte | «Respecto de los datos de tus clientes, tú eres el responsable y BusinessAI actúa como encargado del tratamiento, solo para prestarte el servicio.» |
| Privacidad §3, base jurídica | Ejecución del contrato (servicio, suscripción, correos de la cuenta); interés legítimo (seguridad). Comunicaciones comerciales: solo con consentimiento, si se envían. |
| Privacidad §6, cookies | Hecho comprobado en el código: **no hay analítica ni cookies de terceros**; solo las de sesión de Supabase. Propuesta: confirmar ese texto y quitar el `<Pending>`. |
| Privacidad §7, conservación | «Mientras la suscripción esté activa o en solo lectura conservamos los datos. Si solicitas la eliminación de la cuenta (Ajustes → Cuenta), se borran en un plazo de 30 días, salvo lo que debamos conservar por obligación legal.» Ajustar el plazo a lo que decida el propietario. |
| Privacidad §8, derechos | «Puedes acceder a tus datos y rectificarlos desde la aplicación, solicitar la eliminación de tu cuenta en Ajustes → Cuenta, o escribir a [correo de privacidad] para cualquier otra solicitud. Responderemos en un máximo de 30 días.» |
| Privacidad §9, menores | «El servicio no está dirigido a menores de 18 años y no recogemos sus datos a sabiendas.» |

## 3. Proveedores que faltan en Privacidad §4 (hechos del código)

La lista actual nombra Supabase, Vercel y Stripe. Faltan:

- **Resend:** envío de correos de autenticación y de la aplicación (`src/lib/email/resend.ts`).
- **Solo si se activan:**
  - **Anthropic:** asistente BusinessAI; cerrado por defecto sin `ANTHROPIC_API_KEY`.
  - **Plaid:** conexión bancaria.
  - **Microsoft Azure:** OCR de recibos.
  - **Square, Clover, Shopify, Lightspeed:** integraciones de punto de venta.

  Conviene listarlos condicionados («si activas…») o retirarlos del piloto. Es la decisión E9 de `LAUNCH_RUNBOOK.md`.

## 4. Versión en inglés

Pendiente. Se traduce **después** de aprobar el texto en español, para no traducir dos veces.
