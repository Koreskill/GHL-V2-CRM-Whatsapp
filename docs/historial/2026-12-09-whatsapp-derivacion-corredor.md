# WhatsApp «gerente y orquestador»: ficha, visita y derivación al corredor (09/12/2026)

Pedido del CEO por Yoshi (T-20261209-1609). Rama local `oficina/cowin-whatsapp-derivacion`, encima de `oficina/cowin-despliegue`. **Sin desplegar.**

## Flujo

1. Llega un contacto (anuncio u orgánico) y pregunta por una propiedad. La búsqueda de siempre la identifica (código, link, título, descripción o anuncio); si duda entre varias, el modelo pregunta cuál.
2. Sale la ficha armada por código (título, operación, tipo, barrio y ciudad, precio, dormitorios, baños, cocheras, m² y link). Si es **una** propiedad propia, el código agrega al final: «¿Querés coordinar una visita para conocerla?».
3. Si contesta que sí («sí», «dale», «me gustaría», «quiero verla»…), el código lo reconoce **sin depender del clasificador** y contesta un texto fijo: «¡Perfecto! Un agente de la inmobiliaria se va a poner en contacto con vos para coordinar la visita.». Un «no», «más adelante», «sí, pero…» o una pregunta no cuentan como sí.
4. Después de enviar esa respuesta, y **solo en modo automático**, `run.ts` deriva la visita:
   - queda la visita «solicitada» en Visitas (como antes);
   - se marca `conversations.metadata.derivaciones[<propertyId>]` con corredor, estado y resumen;
   - se le avisa al corredor por WhatsApp desde el número de la inmobiliaria, con nombre, celular, propiedad, resumen e historial completo (audios transcritos incluidos);
   - en la campanita queda cómo salió el aviso. El bot sigue activo, pero esa visita no se vuelve a ofrecer ni se deriva dos veces.
5. Si el contacto pide la visita por su cuenta («quiero verla»), sale por la ruta de visita de siempre y también se deriva.

Las propiedades de la red no se derivan a un corredor propio: siguen con el aviso de siempre («hay que coordinar con la inmobiliaria X»).

## Dónde se carga cada número

| Qué | Dónde |
|---|---|
| Corredor de cada propiedad | Columnas **«corredor»** y **«whatsapp corredor»** en la hoja de Google (también entiende `whatsapp del corredor`, `celular corredor`, `broker_whatsapp`…). O en el CRM: **Propiedades → la propiedad → «Corredor a cargo»**, que no congela la propiedad contra la hoja. Si la hoja tiene la columna, la hoja manda. Se guarda en `properties.metadata.corredor`. |
| Respaldo de la inmobiliaria (propiedad sin corredor) | **Configuración → Marca → «Aviso de visitas al corredor»**: WhatsApp de respaldo, a nombre de quién, nombre de la plantilla e idioma. Se guarda en `organizations.metadata.derivacion`. No puede ser el número del propio agente. |

El número del corredor no sale en la ficha pública ni va al modelo.

## Cómo llega el aviso

- **El corredor le escribió al número en las últimas 24 h:** recibe el texto completo, partido en mensajes de hasta 4.000 caracteres.
- **No le escribió:** Meta solo deja abrir el chat con una plantilla aprobada. Sale la plantilla de abajo, con nombre, celular, propiedad, enlace y resumen. Cuando el corredor toca «Ver conversación», su respuesta abre la ventana y el sistema le manda el historial completo.
- **Números de corredor:** si un corredor le escribe al número de la inmobiliaria, el bot no le contesta.
- **Si falta algo** (no hay corredor ni respaldo, no hay cuenta conectada, no hay plantilla o el envío falla): la campanita dice «avisale vos». Si falla el envío, además queda un incidente.

La primera plantilla abre un hilo nuevo, y `deliverMessage` no puede abrir hilos: necesita una conversación ya creada. Por eso esa plantilla sale directo por `createConversation` de Zernio, y es la **única excepción** a «un solo camino de salida». Todo lo demás pasa por `deliverMessage`.

## Plantilla de utilidad (borrador para Meta)

- **Nombre:** `aviso_corredor_visita`
- **Categoría:** Utilidad
- **Idioma:** Español (Argentina), `es_AR`
- **Cuerpo:**

```
Hola, entró un pedido de visita para una propiedad que llevás.
Contacto: {{1}}
Celular: {{2}}
Propiedad: {{3}}
Enlace: {{4}}
Resumen: {{5}}
Tocá «Ver conversación» y te mando el historial completo del chat.
```

- **Pie:** `Aviso automático de la inmobiliaria`
- **Botón:** respuesta rápida «Ver conversación».
- **Ejemplos para Meta:**

| Variable | Ejemplo |
|---|---|
| {{1}} | Lucía Gómez |
| {{2}} | +5493415550101 |
| {{3}} | Casa en Cadaqués (código 7289135) |
| {{4}} | https://ejemplo.cowin.ar/p/7289135 |
| {{5}} | Busca comprar una casa en Funes Hills. Pidió visitar esta propiedad. |

El cuerpo empieza y termina con texto, porque Meta rechaza una variable en los extremos. El código pasa cada valor en una sola línea y con un largo máximo.

## Prompt nuevo del agente de WhatsApp (reemplaza el de A-06)

Va en **Configuración → WhatsApp → indicaciones**. Es solo tono y reglas propias: las fichas, los datos y la pregunta por la visita los pone el código.

```
Atendés el WhatsApp de la inmobiliaria. Tu trabajo: que cada persona que escribe, por un anuncio o por su cuenta, se lleve la información de la propiedad que le interesa y, si quiere verla, quede en contacto con el agente que la lleva.

Cómo conversás
- Natural y breve, como alguien del equipo. Sin menús ni opciones numeradas.
- Si llegó por un anuncio o nombra una propiedad (código, link, barrio o descripción), hablá de esa. Si no queda claro cuál es o hay varias parecidas, preguntá cuál en una oración, por ejemplo por el barrio o el precio que vio.
- Si pregunta un dato puntual, contestalo en una frase. El resto va en la ficha.
- Si busca sin una propiedad puntual, preguntá de a una cosa lo que falte: si es para comprar o alquilar, zona, presupuesto y dormitorios.

Visitas
- No agendás días ni horarios. La visita la coordina el agente que lleva la propiedad.
- Si quiere visitarla, decile que un agente de la inmobiliaria se va a poner en contacto para coordinarla.

Lo que no hacés
- No pedís el teléfono: ya lo tenemos.
- No hablás de comisiones, formas de pago ni descuentos. Eso lo ve el agente.
```

## Qué se reutilizó y qué es nuevo

- **Reutilizado:**
  - búsqueda y referencia (`retrieval.ts`, `catalog-search.ts`);
  - fichas armadas por código (`listing-cards.ts`);
  - ruta de visita y registro de la visita «solicitada» (`recordVisitRequest`);
  - campanita (`message_triage`);
  - `deliverMessage` y la ventana de 24 h;
  - `createConversation` y la API de plantillas de Zernio;
  - lecturas de audio e imagen (`loadDerivations`) para el historial;
  - `normalizePhone`;
  - cola de trabajos.
- **Nuevo:**
  - `src/lib/agent/triage/broker-handoff.ts`: puro. Oferta, reconocimiento del sí, corredor, mensaje, plantilla y marca;
  - `src/lib/agent/broker-notify.ts`: envío y marca;
  - enganche en `compose.ts`, `run.ts` y `jobs/handlers.ts`;
  - columnas de la hoja;
  - tarjeta «Corredor a cargo»;
  - formulario «Aviso de visitas al corredor»;
  - `scripts/simular-derivacion.ts`.
- **Sin migración:** todo va en `metadata` (jsonb) de `properties`, `organizations` y `conversations`.
- **No se usó `message_derivations` (0026):** guarda lo que un modelo leyó de un audio o una imagen, es única por mensaje y la bandeja la muestra como lectura de ese mensaje. Una derivación al corredor ahí aparecería en el chat como transcripción del «sí».

## Cambios que afectan a todos los canales e inmobiliarias

Valen apenas se despliega, para toda inmobiliaria con el agente prendido, no solo para Cowin:

- La oferta de visita al final de la ficha de una propiedad propia. Sale una sola vez por propiedad.
- La respuesta fija al «sí» y la marca de derivación. Sin corredor ni respaldo cargado, la campanita dice «avisale vos».

- La ruta «Coordinar visita» ya no pide días ni horarios: dice que un agente se va a poner en contacto. Vale también para Instagram, que hoy está apagado.
- Dos reglas nuevas en las reglas base:
  - el modelo no cierra ofreciendo la visita, porque la agrega el código;
  - si la visita ya está derivada, no la vuelve a ofrecer.

## Cómo se probó

`npx tsx scripts/simular-derivacion.ts` corre, sin base, sin modelos y sin WhatsApp, el mismo código puro que usa el agente. Usa la casa 7289135 de Ramirez Loy con datos de su `Caracteristicas.txt`; el enlace, el contacto y el corredor son de prueba. El recorrido:

1. Ficha con link, precio, ubicación y dormitorios, y la oferta de visita.
2. «Sí, dale!» recibe la respuesta fija.
3. Se arma el mensaje al corredor y la plantilla.
4. La marca queda en metadata.
5. Un segundo «sí» no deriva otra vez.
6. «No», «más adelante» y «sí, pero…» no cuentan como sí.

`typecheck`, `lint` y `build` dieron limpio.

**No se probó:** el texto que redacta el modelo, las escrituras en la base, el envío real por Zernio, la plantilla en Meta y la entrada del corredor al tocar el botón.

## Límites conocidos

- En el Laboratorio se ven la oferta de visita y el reconocimiento del sí, pero no se marca ni se avisa a nadie (eso lo hace `run.ts`).
- En **Borrador** no se deriva nada solo. La persona que manda el borrador tiene que avisarle al corredor.
- El corredor que escribe queda como un contacto más en la bandeja (no se lo cuenta aparte como interno).
- Reintentos del aviso: si falla, queda en la campanita y en Incidentes para hacerlo a mano.
- La marca se escribe aunque el aviso no salga (sin número, sin cuenta, sin plantilla o con error), así esa visita no se deriva dos veces. Si después se carga el corredor, a esa conversación no se le vuelve a avisar: lo hace una persona desde la campanita.
- El historial que recibe el corredor tiene los últimos 120 mensajes del hilo.
