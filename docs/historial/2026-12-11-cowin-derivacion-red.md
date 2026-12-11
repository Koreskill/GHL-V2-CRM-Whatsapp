# Cowin: derivación de la red a la inmobiliaria dueña (11/12/2026)

Pedido del CEO por Yoshi (T-20261211-0108-cowin-red-e1.1), etapa e1 del diseño «Cowin · Sistema conversacional completo» (secciones 3, 4, 6, 7 y prompt de la 8). Rama `oficina/cowin-red`, sale de `main` `f4963d6`. **Sin migración.** Antecedente: [2026-12-09-whatsapp-derivacion-corredor.md](2026-12-09-whatsapp-derivacion-corredor.md) (derivación de propiedades propias).

## Qué hace ahora

Cowin no tiene cartera propia: todo lo que ofrece es de la red «Cowin» (Ramirez Loy Propiedades e Inmobiliaria Ejemplo). Antes, un interesado en una propiedad de la red solo hacía sonar la campanita de Cowin. Ahora:

1. **Ficha de una propiedad de la red.** Dice «La tiene Ramirez Loy Propiedades, una inmobiliaria de la red Cowin» (nunca «una colega») y termina con **«¿Te paso con el agente que la tiene?»**, una sola vez por propiedad. La agrega el código, no el modelo.
2. **Disparadores** (cualquiera, sobre UNA propiedad identificada):
   - «sí», «dale», «me interesa»… a esa oferta (el mismo reconocimiento del «sí» de la etapa 3);
   - pedido de visita (`contains_visit_request` o ruta «Coordinar visita») sobre una propiedad nombrada o de la que se venía hablando;
   - pedido de un agente (`human_request`) sobre esa propiedad. En vez de pausar la IA, se deriva a la dueña.
   No se pide nombre, teléfono ni horario. Con varias propiedades posibles, el bot pregunta cuál.
3. **Acuse fijo al prospecto**, que nombra a la dueña: «¡Perfecto! Le paso tus datos a Ramirez Loy Propiedades, la inmobiliaria de la red Cowin que tiene esta propiedad. Te van a escribir para coordinar.» Si la ficha no había salido antes en el chat, va debajo.
4. **Aviso** (lo hace `run.ts` después de contestar, **solo en modo automático**):
   - destino: corredor de la propiedad de origen (`properties.metadata.corredor` en la dueña) → WhatsApp de respaldo de la dueña (`organizations.metadata.derivacion.whatsapp` de la dueña) → si no hay ninguno, campanita en Cowin: «Falta el número de Ramirez Loy Propiedades… avisale vos»;
   - remitente: **siempre la cuenta de WhatsApp de Cowin**, con la regla de 24 h: con la ventana abierta va el texto completo con historial; fuera de ella, la **plantilla configurada en Cowin** (las plantillas de Meta viven en la cuenta que envía). Al tocar «Ver conversación», el corredor recibe el historial.
5. **Registro doble** (sin migración):
   - En Cowin: presentación de la red (`property_presentations`, estado «visita_solicitada», Cowin como presentadora) y oportunidad del contacto con una nota «Red Cowin: derivado a … por «…»».
   - En la dueña: contacto (se busca por celular; si no, se crea; en Instagram, con el usuario), oportunidad «Red Cowin: <título>» con `metadata.origen`, la propiedad de origen en la oportunidad y **visita «solicitada»** con la nota «Llegó por la Red Cowin (lo pasó Cowin)…», enlazada a la presentación.
   - Todo queda también en la marca `conversations.metadata.derivaciones[<id de la publicación>].red` (dueña, propiedad de origen e ids de lo registrado). Si una parte del registro falla, las demás quedan y sale un incidente «derivacion-red-registro».
6. **Corredores que escriben al número de Cowin:** un número al que Cowin ya le derivó algo cuenta como corredor: el bot no le contesta y, si tenía avisos por plantilla esperando, recibe cada historial.

Las propiedades propias siguen igual que el 09/12 (mismo texto de oferta, acuse y plantilla), salvo el formato del aviso (abajo).

## Aviso a la inmobiliaria (formato de la sección 4, sin franja horaria ni «RECIBIDO»)

```
🏠 *Nuevo interesado · Red Cowin*

*Contacto:* María Pérez [EJEMPLO] (nombre de perfil)
*WhatsApp:* +5493415550101 → https://wa.me/5493415550101
*Quiere:* visitarla
*Propiedad:* Casa en Cadaqués, Funes Hills [EJEMPLO] (código 7289135) · USD 399.000
*Ficha:* https://…
*Origen:* anuncio «Casa en Funes Hills» · 11/12 16:02
*Calificación:* 🔥 caliente

*Resumen:* Busca comprar, casa. Pidió visitar esta propiedad.

*Conversación*
[11/12, 16:02] Contacto: …
```

«Origen» y «Calificación» salen solo si hay dato (anuncio de Meta y temperatura del contacto). En Instagram, en vez de WhatsApp va `*Instagram:* @usuario (sin celular)`. Una propiedad propia lleva el título «🏠 *Nuevo pedido de visita*».

## Plantilla nueva para Meta (la crea el CEO en el WhatsApp Manager de **Cowin**)

- **Nombre:** `aviso_red_interesado` · **Categoría:** Utilidad · **Idioma:** Español (Argentina) `es_AR`
- **Cuerpo** (mismas 5 variables y en el mismo orden que `aviso_corredor_visita`, así el código no cambia):

```
Hola, entró un interesado de la red Cowin en una propiedad de tu inmobiliaria.
Contacto: {{1}}
Celular: {{2}}
Propiedad: {{3}}
Enlace: {{4}}
Resumen: {{5}}
Tocá «Ver conversación» y te mando el historial completo del chat.
```

- **Pie:** `Aviso automático de Cowin` · **Botón:** respuesta rápida «Ver conversación».
- **Ejemplos:** {{1}} Lucía Gómez · {{2}} +5493415550101 (https://wa.me/5493415550101) · {{3}} Casa en Cadaqués (código 7289135) · {{4}} https://ejemplo.cowin.ar/p/7289135 · {{5}} Busca comprar una casa en Funes Hills. Pidió visitar esta propiedad.
- Cuando Meta la apruebe: **Cowin → Configuración → Marca → «Aviso de visitas al corredor» → nombre de la plantilla** `aviso_red_interesado`, idioma `es_AR`. El WhatsApp de respaldo de ese formulario en Cowin no se usa para la red: el respaldo es el de cada inmobiliaria dueña.

## Mensajes no soportados

- «[Unsupported message]» (WhatsApp `metadata.unsupported`, Instagram `noRenderableContent`) ya no va al clasificador, donde terminaba en borrador y sin respuesta.
- Sticker y no soportado: «No pude ver ese mensaje. ¿Me lo escribís?», en automático, sin campanita. Si el último mensaje del bot ya era ese, no se repite.
- Reacciones (👍): Zernio las manda como `reaction.received` y la ingesta las ignora (`unhandled_event`). No se tocó.

## Laboratorio y registro de uso de IA

- **Laboratorio:** `safeError` recibía un texto (el `error` de la clasificación) y devolvía «error desconocido». Ahora acepta textos (en una línea y sin teléfonos). Arregla también los incidentes cuyo detalle es un texto.
- **`ai_usage_logs` sin filas desde el 02/10.** Lo que se encontró en el código:
  1. **El Laboratorio nunca deja registro:** corre dentro de `runInSandbox`, una transacción que siempre se revierte, y el insert usaba `getDb()`, que ahí adentro es esa transacción. Cada corrida (como la del 11/12) gastaba en OpenRouter y su uso se borraba. Además, si el insert fallaba adentro, dejaba la transacción abortada y el resto de la corrida fallaba con otro error.
  2. **En producción no hubo llamadas que registrar:** según la revisión del 19/11 ([ESTADO](../ESTADO.md)), 0 triajes y 0 llamadas a la IA en 30 días (WhatsApp desconectado desde el 05/11, agente de Instagram apagado). Es decir: lo único que llamó a la IA después fue el Laboratorio, y eso se revertía.
  3. **El error se tragaba:** `.catch(() => {})`. Y en la Decisions API, si la respuesta venía sin `usage`, `data.usage.input_tokens` tiraba antes del insert (y la clasificación salía como error).
  - **Arreglo:** un solo punto de escritura (`src/lib/ai/usage-log.ts`) por la conexión normal (`getRootDb`), tokens enteros, costo con la escala de la columna, `usage` opcional, y si el insert falla queda en el log del servidor y como incidente «No se pudo registrar el uso de IA».
  - **Es la causa más probable, no confirmada en la base:** no explica del todo el tramo del 02/10 al 20/10 (antes del Laboratorio y de la revisión del 19/11). Para separar las dos causas (solo lectura, rol dueño):

    ```sql
    select d, t.n triajes, u.n usos from
     (select date_trunc('day',created_at) d, count(*) n from message_triage where created_at>'2026-09-25' group by 1) t
     full join (select date_trunc('day',created_at) d, count(*) n from ai_usage_logs where created_at>'2026-09-25' group by 1) u using (d) order by d;
    ```

    Días con triajes y sin usos = el insert fallaba en producción (el incidente nuevo dirá por qué). Días sin triajes = no hubo llamadas. Después del despliegue, una corrida del Laboratorio tiene que sumar filas.

## Archivos

- `src/lib/agent/triage/broker-handoff.ts`: oferta y acuse de la red, `mentionsProperty`, marca con `red`, formato nuevo del aviso.
- `src/lib/agent/broker-notify.ts`: destino (propia o publicación → dueña), registro doble, campanita «falta el número», corredores de la red.
- `src/lib/agent/triage/compose.ts`: fichas de la red ya mostradas en el hilo, disparadores, oferta por tipo de propiedad.
- `src/lib/agent/triage/run.ts`: pasa qué pidió al aviso; mensajes no soportados y stickers.
- `src/lib/agent/triage/incoming.ts`: `isUnsupportedMessage` y la respuesta fija.
- `src/lib/agent/triage/generate.ts`, `retrieval.ts`, `listing-cards.ts`: lenguaje de red.
- `src/lib/safe-error.ts`, `src/lib/lab/run.ts`, `src/lib/ai/usage-log.ts` (nuevo), `src/lib/ai/openrouter.ts`, `src/lib/ai/decisions.ts`.

## Cómo se probó

- `typecheck`, `lint`, `npm test` (los del repo, sin base) y `build` limpios. `scripts/simular-derivacion.ts` (propiedades propias) sigue pasando.
- A mano, con las funciones puras: ficha de la red con «La tiene … de la red Cowin» y la oferta; «Sí, dale!» y «me interesa» derivan con el acuse que nombra a la dueña; «no, gracias» y «Bueno, ¿aceptan permuta?» no; una segunda vez dice «ya tiene tus datos»; la oferta no se repite; aviso y variables de la plantilla en una línea; «[Unsupported message]» detectado.
- **No se probó:** escrituras en la base, el envío real por Zernio, la plantilla en Meta, la redacción del modelo ni el Laboratorio (corre el modelo). Se prueba en el Laboratorio de Cowin después del despliegue y con una prueba real controlada.

## Límites conocidos

- En **Borrador** no se deriva nada solo (igual que el 09/12): Cowin tiene que estar en Automático para que salga el aviso.
- En el Laboratorio se ve la oferta y el acuse, pero no se avisa ni se registra (eso lo hace `run.ts`).
- Las fichas de la red ya mostradas se reconocen por su enlace o su título en los mensajes del bot del historial reciente; si el título es muy corto y no hay enlace, el «sí» puede no reconocerse y el bot pregunta cuál.
- Un pedido de visita que sale de una búsqueda con un solo resultado (sin nombrar la propiedad) no deriva solo: sale la ficha con la oferta y deriva el «sí».
- Una misma persona con varias propiedades de la misma dueña recibe un aviso por propiedad (no uno agrupado) y queda con un solo contacto y una oportunidad en la dueña.
- Seguimiento a las 2 h / 24 h, «RECIBIDO» y motor de parecidas: fuera de esta etapa (e2).
