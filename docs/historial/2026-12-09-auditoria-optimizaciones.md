# Auditoría de optimizaciones y red en el bot — 2026-12-09

Tarjeta T-20261209-0018 (CEO por Yoshi). Parte de la [auditoría integral del 19/10](2026-10-19-auditoria-integral.md) y del [análisis del chatbot del 16/11](2026-11-16-analisis-chatbot-whatsapp.md): no los repite, marca qué sigue abierto.

## 1. Cómo está producción hoy

- `https://cowin.estudiantehibrido.com` sigue corriendo **`main`**: `/api/health` responde `version: "desconocida"` sin datos de migraciones y `/api/cron/jobs` da 404. Nada del PR #5 está desplegado.
- La base tiene 0024 y 0025, **no la 0026**: no existe `message_derivations`, falta `agent_configs.reply_delay_seconds` y el enum `ai_function` no tiene `transcripcion` ni `vision`. No apliqué nada.
- Hay tres inmobiliarias (más la de ejemplo que cargué):

| Inmobiliaria | Canal | Conversaciones | Propiedades | Agente |
|---|---|---|---|---|
| Kore Inmobiliaria (`0000…0001`) | WhatsApp **desconectado** desde el 5/11 | 3 | **119** (75 de ramirezloy.com.ar, 43 de alejandrojuri.com.ar) | WhatsApp prendido en `auto`; Instagram apagado |
| Ramirez Loy Propiedades (`17292462…`) | **Instagram conectado** | 168 (92 entrantes y 205 salientes a mano en 30 días) | **0** | sin configuración |
| Inmobiliaria Demo (`117fdb41…`) | Instagram **desconectado** | 94, sin mensajes desde el 13/10 | 0 | sin configuración |

El 19/11 se informó «solo Instagram conectado, 94 conversaciones»: esas 94 son de la Demo, que ya no está conectada. El Instagram con tráfico real es el de Ramirez Loy.

## 2. Hallazgos, de mayor a menor impacto

### A-01 · El Instagram que recibe mensajes no tiene catálogo · Crítico · Mediano
- **Qué pasa:** el Instagram conectado está en «Ramirez Loy Propiedades», que tiene 0 propiedades. Las 119 propiedades, incluidas las 75 de Ramirez Loy, están cargadas en «Kore Inmobiliaria», que no tiene Instagram.
- **Por qué importa:** si se prende el agente así, contesta «no tengo» a todo. Lo probé en el Laboratorio (escenario `ramirez_loy_sin_red`): «Por ahora no tengo propiedades disponibles…». Además el validador tuvo que frenar una respuesta que ofrecía «otras zonas» que no existen.
- **Arreglo:** cargar la hoja de Ramirez Loy en su propia inmobiliaria (Propiedades → ⚙ hoja, `/propiedades/fuente`). Las de Juri van en la inmobiliaria de Juri, y las dos se unen por la red. Antes hay que decidir qué queda en «Kore Inmobiliaria». Mover la cartera toca datos reales: lo decide el CEO.

### A-02 · El código nuevo no se puede desplegar sin la 0026 · Alto · Mediano (operativo)
- **Qué pasa:** la base no tiene la 0026. El código del PR #5 lee `reply_delay_seconds` y `message_derivations` en cada configuración del agente y en cada lista de mensajes.
- **Por qué importa:** si se despliega sin aplicarla, se rompen la bandeja, el agente y el Laboratorio. Pasa lo mismo con los cambios de esta tarea, que están sobre esa rama.
- **Arreglo:** Fase 3 del plan de lanzamiento: aplicar `drizzle/manual_apply_0026.sql` con el rol dueño, desplegar y verificar con `/api/health`. Necesita OK del CEO.

### A-03 · Guardar la configuración borraba las herramientas del agente · Alto · Chico · **Arreglado en la rama**
- **Qué pasa:** el formulario de Configuración no tenía casillas de herramientas y `saveAgentConfig` ([configuracion/actions.ts:31](../../src/app/(app)/configuracion/actions.ts)) guardaba `enabled_tools = []` en cada guardado. Por eso el WhatsApp de Kore tiene `[]`.
- **Por qué importa:** con la búsqueda en la red, el primer «Guardar cambios» la habría apagado sin aviso.
- **Arreglo hecho:** bloque «Herramientas» en [configuracion/page.tsx](../../src/app/(app)/configuracion/page.tsx) con la casilla «Buscar en la red». **En `main` sigue el problema.**

### A-04 · El bot no buscaba en la red · Alto · **Hecho en la rama** (falta desplegar) · Grande para lo que sigue
- **Qué pasa:** el catálogo de la red no llegaba al bot (H-01/H-03), y la pantalla «Red» no existía en ninguna rama.
- **Arreglo hecho:**
  - Herramienta `buscar_en_red`, que se prende por canal ([tools.ts](../../src/lib/agent/tools.ts)).
  - `loadOfferableCatalog` suma las publicaciones de otras inmobiliarias de tus redes, con la dueña y la red activas y la propiedad disponible o reservada (`listNetworkOffers`, [properties/queries.ts](../../src/lib/properties/queries.ts)).
  - Ante igual coincidencia, la cartera propia va primero ([catalog-search.ts](../../src/lib/agent/triage/catalog-search.ts)).
  - La ficha dice «Red … · la comercializa X» ([listing-cards.ts](../../src/lib/agent/triage/listing-cards.ts)).
  - Una propiedad de la red **no** se registra en oportunidades ni visitas, porque cruzaría inmobiliarias. Si piden visitarla, se avisa al equipo con quién coordinar ([compose.ts](../../src/lib/agent/triage/compose.ts)).
  - Pestaña «Red» en Propiedades, de solo lectura y con la dueña visible ([propiedades/page.tsx](../../src/app/(app)/propiedades/page.tsx)).
- **Sigue faltando:** compartir y retirar desde la pantalla (H-01), propagación de cambios (H-02, A-12), presentaciones y aviso a la dueña (H-03).

### A-05 · Una búsqueda se toma como si el cliente nombrara una propiedad · Medio-alto · Chico-mediano
- **Qué pasa:** `findReferencedProperties` ([catalog-search.ts:293](../../src/lib/agent/triage/catalog-search.ts)) suma zona, operación y dormitorios, y otra vez las palabras del título que repiten zona o dormitorios. En una zona con pocas propiedades, «busco comprar en Fisherton algo de 3 dormitorios, hasta 260 mil dólares» se trata como una referencia y se saltean el presupuesto y el orden «propias primero».
- **Por qué importa:** en el Laboratorio ofreció solo la casa de la red y no mostró la propia «Schweitzer al 8800» (USD 250.000, 3 dormitorios), que también cumplía. Con títulos descriptivos, como los de los portales, pasa más seguido, y puede ofrecer un terreno a quien pidió 3 dormitorios.
- **Arreglo propuesto:**
  - En modo referencia, descartar las candidatas que no pasan los filtros duros de la búsqueda (operación, tipo, moneda y presupuesto +15 %).
  - En el título, no contar las palabras de zona y ciudad, que ya puntúan aparte.
  - Mantener el caso real «pegó la tarjeta» (`scripts/test-conversational.ts`, línea 96) y correr `npm test`.
  - No lo cambié: toca el motor que decide qué se muestra y requiere esas pruebas.

### A-06 · El prompt de WhatsApp contradice al motor · Medio · Chico
- **Qué pasa:** el prompt de WhatsApp de Kore (unos 5.400 caracteres) le pide al modelo armar fichas con emojis (📍🏠💰), usar una «herramienta de consulta» y unos campos `url_ficha`/`url_video` que el modelo no recibe. Además trae pegada la guía de carga de la hoja.
- **Por qué importa:** las reglas base dicen «NO armes fichas vos». El choque provoca reintentos del validador y tokens de más en cada mensaje.
- **Arreglo:** reemplazarlo por uno corto de tono, como el que dejé para Instagram. Pantalla: Configuración → WhatsApp.

### A-07 · El Laboratorio solo probaba WhatsApp · Medio · Chico · **Arreglado en la rama**
- **Qué pasa:** [lab/run.ts](../../src/lib/lab/run.ts) fijaba `"whatsapp"` en la cuenta, la conversación, la configuración y la política. No había forma de probar el prompt y las herramientas de Instagram antes de prenderlo.
- **Arreglo hecho:** selector «Canal que se simula» en `/laboratorio`. El canal queda en el `snapshot` de la corrida, sin migración.

### A-08 · WhatsApp de Kore quedó prendido en automático y sin cuenta · Medio · Chico (configuración)
- **Qué pasa:** el agente de WhatsApp está `enabled = true`, en `auto`, con el modelo `z-ai/glm-5.3-flash` y el prompt de A-06. La cuenta está desconectada desde el 5/11.
- **Por qué importa:** el día que se reconecte WhatsApp, el bot sale solo sin haber pasado por el Laboratorio.
- **Arreglo:** antes de reconectar, poner «Modo de envío: Borrador», cambiar el prompt y correr el Laboratorio.

### A-09 · Sin configuración, un canal recibía todas las herramientas · Medio · Chico · **Arreglado en la rama**
- **Qué pasa:** con `enabled_tools` en null, [config.ts:52](../../src/lib/agent/config.ts) daba al canal **todas** las herramientas.
- **Por qué importa:** con la red, eso habría prendido la búsqueda en la red en toda inmobiliaria sin configuración (Ramirez Loy, Demo).
- **Arreglo hecho:** `DEFAULT_TOOLS` incluye solo «derivar». La búsqueda en la red se prende a mano.

### A-10 · Las fichas de la red salen sin enlace ni foto · Medio · Chico
- **Qué pasa:** `publishToNetwork` ([properties/queries.ts](../../src/lib/properties/queries.ts)) copia `photos` (que la hoja no llena) pero no `cover_url`, `gallery_urls`, `source_url` ni el título, y `presentation_link` queda vacío.
- **Por qué importa:** la ficha que manda el bot no tiene link aunque la propiedad de origen lo tenga. Para mostrar el título, la pestaña y el bot lo leen de la propiedad original.
- **Arreglo:** al publicar, completar fotos con la portada y la galería, y `presentation_link` con la ficha pública `/p/[slug]` o `source_url`. Va junto con la propagación (H-02).

### A-11 · Nadie usa el bot: 205 respuestas a mano en 30 días · Medio · Chico
- **Qué pasa:** 0 triajes y 0 llamadas a la IA en 30 días. El equipo de Ramirez Loy respondió 205 mensajes de Instagram a mano.
- **Arreglo:** empezar en modo **Borrador**: el bot propone y la persona aprueba con un clic, así se calibra sin riesgo. Ya quedó así configurado (ver §4). Depende de A-01.

### A-12 · No hay prueba de la red de punta a punta · Medio · Mediano
- **Qué pasa:** la proyección de red se copia una vez y la sincronización de la hoja no la actualiza (H-02, sigue abierto). Una publicación de red sigue «publicada» aunque la propiedad se venda.
- **Arreglo hecho en esta tarea (parcial):** `listNetworkOffers` además exige que la propiedad de origen siga disponible o reservada, y que la dueña siga activa y miembro de la red.
- **Falta:** actualizar la fila de red en la misma transacción de la sincronización.

### A-13 · La app no sabe qué migraciones tiene la base · Bajo-medio · Chico
- **Qué pasa:** el rol `crm_app` no puede leer `drizzle.__drizzle_migrations` y el `/api/health` de `main` no informa migraciones. Hoy la única forma de saberlo fue buscar columnas a mano (H-07 sigue abierto).
- **Arreglo:** con el PR #5 desplegado, aplicar `drizzle/manual_health_grant.sql` y monitorear `/api/health`.

### A-14 · Inmobiliarias de prueba mezcladas con clientes · Bajo · Chico
- **Qué pasa:** «Inmobiliaria Demo» guarda 94 conversaciones de Instagram reales sin actividad. Ahora también está «Inmobiliaria Ejemplo» (esta tarea), y las dos cuentan como clientes en `/agencia`.
- **Arreglo:** decidir si la Demo se anonimiza (`lib/agency/org-lifecycle.ts`, exige suspender antes) y borrar los ejemplos cuando no sirvan (§5).

### A-15 · La casilla «Derivar a una persona» no hacía nada · Bajo · Chico · **Arreglado en la rama**
- **Qué pasa:** desde la Fase 12 la derivación la decide el clasificador; `handoff_to_human` y `TOOL_DEFINITIONS` no se usan en el triaje.
- **Arreglo hecho:** la pantalla ya no la ofrece y se conserva el valor guardado.
- **Pendiente:** borrar `runTool` y `TOOL_DEFINITIONS` cuando se limpie el agente viejo.

## 3. Pruebas en el Laboratorio

Corrí el mismo `composeReply` del Laboratorio con el código de la rama, dentro de `runInSandbox`: todo se revierte y no se envía nada. El canal fue **Instagram**, con la configuración de Instagram que dejé (`borrador`, `buscar_en_red`).

Como la base no tiene la 0026, el corredor (temporal, fuera del repo) lee la configuración con columnas explícitas y crea dentro de la transacción una tabla temporal `message_derivations`. La corrida de Kore quedó guardada en `/laboratorio`: `lab_runs.id = 9c90c54f-c1de-4dd0-8b9d-5b09e2cecb36`. Las de Ramirez Loy solo se imprimieron, para no dejar rastros en el espacio de un cliente.

| # | Inmobiliaria | Pidió | Mostró | ¿Bien? |
|---|---|---|---|---|
| 1 | Kore | Alquilar depto de 2 dorm. en Echesortu, hasta 550 mil | [EJEMPLO] Depto 2 dorm. Echesortu ($ 520.000), de la red, aclarando «inmobiliaria colega» | Sí: Kore no tiene alquileres en Rosario |
| 1b | Kore | «¿Se puede ir a verlo el sábado a la mañana?» | Misma ficha. No confirmó horario. Aviso al equipo: «coordinar con Inmobiliaria Ejemplo». No creó una visita propia | Sí |
| 2 | Kore | Comprar depto de 2 dorm. en Pichincha, hasta USD 130.000 | [EJEMPLO] Depto Pichincha (USD 118.000) | Sí: la propia de Pichincha tiene 1 dorm. y la otra USD 350.000 |
| 3 | Kore | Comprar en Fisherton, 3 dorm., hasta USD 260.000 | Solo [EJEMPLO] Casa Fisherton (USD 245.000) | **A medias**: faltó la propia «Schweitzer al 8800» (A-05) |
| 4 | Kore | Tasar su casa en Echesortu | Ninguna propiedad; aviso de tasación | Sí |
| 5 | Ramirez Loy sin red | Alquilar PH o depto en Alberdi, hasta 650 mil | Nada: «no tengo…» | Correcto con 0 propiedades (A-01) |
| 5b | Ramirez Loy con red (membresía simulada y revertida) | Lo mismo | [EJEMPLO] PH Alberdi ($ 610.000) | Sí |

Sin hallazgos del validador ni textos prohibidos (plazos, confirmar visita, «otra inmobiliaria», asteriscos en Instagram), salvo en el caso 5, donde el validador frenó «otras zonas» inexistentes y salió la respuesta armada por código.

## 4. Agente de Instagram: qué quedó configurado

Fila `agent_configs` con `scope = instagram` en **Kore** (existía, toda vacía) y en **Ramirez Loy** (nueva):

- `enabled = false` (**apagado**).
- `auto_reply = borrador`.
- `enabled_tools = {handoff_to_human, buscar_en_red}`.
- `model` vacío: hereda.
- Prompt de 1.047 caracteres: voseo, mensajes cortos, sin asteriscos, una pregunta por vez, cómo tratar publicaciones y anuncios, propiedades de la red y visitas sin confirmar horario.

En `main` (producción hoy) la búsqueda en la red no existe: el agente usaría solo el prompt y el modo borrador.

**Para prenderlo** (decide el CEO):

1. Antes: aplicar la 0026 y desplegar la rama, con los cambios de esta tarea commiteados. Cargar la cartera de Ramirez Loy en su inmobiliaria (A-01). Correr el Laboratorio con el canal Instagram en esa inmobiliaria.
2. Entrar como admin de Ramirez Loy (o desde `/agencia` → su ficha → entrar a su espacio) → **Configuración → pestaña Instagram** (`/configuracion?tab=instagram`) → prender **«Agente activo en Instagram»**. Verificar «Modo de envío: Borrador» y «Buscar en la red» marcada → **«Guardar cambios»**.
3. Las 168 conversaciones ya tienen la IA habilitada (`ai_enabled = true`): ese interruptor del canal es el único que falta.
4. Pasar a «Automático» recién después de revisar borradores reales.
5. **No** sumar Ramirez Loy a «Red de prueba (ejemplos)»: le ofrecería propiedades inventadas a gente real.

Ojo: si se guarda la pestaña desde `main` (sin desplegar), `enabled_tools` vuelve a `[]` (A-03).

Para volver atrás:

```sql
update agent_configs set system_prompt = null, enabled_tools = null, auto_reply = null
 where organization_id = '00000000-0000-0000-0000-000000000001' and scope = 'instagram';
delete from agent_configs where organization_id = '17292462-89d0-4f96-a3f3-f76e976c509b' and scope = 'instagram';
```

## 5. Propiedades de ejemplo (para borrar después)

- Inmobiliaria Ejemplo: `477f1df6-6ed9-47ca-b065-49d676d836c3`.
- Red «Red de prueba (ejemplos)»: `65332961-2d75-4eb7-8bd6-26b4d788a86f`.
- Miembros activos: Inmobiliaria Ejemplo (`d1e4f4a9-49b7-46a8-906f-89ecb4d44708`) y Kore (`dd04c270-1693-4bd3-b653-f78e74b8fe3b`).
- Ninguna tiene `external_id`, enlace ni foto. Todas son de Rosario y llevan `features.ejemplo = true`.

| Propiedad (`properties.id`) | Publicación (`network_property_listings.id`) | Título | Operación | Precio |
|---|---|---|---|---|
| 615d3a71-961c-436c-b10d-a8fd32794d9f | e4f4e8a4-aa52-4357-8bd8-21c66949f159 | [EJEMPLO] Departamento 2 dormitorios en Echesortu | Alquiler | $ 520.000 |
| 243cfafb-abde-4d29-b50a-090d57607dd6 | 8d3d56ce-674c-4f61-8923-c8536427e710 | [EJEMPLO] Monoambiente en Abasto | Alquiler | $ 330.000 |
| caeb808f-745c-4083-a2b8-78225292a270 | d74231b7-191c-491b-b516-4b4194f1d3db | [EJEMPLO] PH 3 ambientes en Alberdi | Alquiler | $ 610.000 |
| 5aac2164-bedb-4b66-af38-3ed69bce9ecc | ff4a0cd1-1c9b-4a94-941b-16b894cc374c | [EJEMPLO] Departamento 1 dormitorio en Centro | Alquiler | $ 420.000 |
| 0e8d102f-e159-4318-9f6f-00ba6a951a97 | b550c31a-c1b7-44f8-acd3-9de390dd957f | [EJEMPLO] Local comercial en Echesortu | Alquiler | $ 850.000 |
| bd0de5a6-bbc6-4041-bb55-dc01290e2d78 | 7c507205-3048-42b5-9ec9-78c781da859f | [EJEMPLO] Casa 3 dormitorios en Fisherton | Venta | USD 245.000 |
| 8ef6b8d9-4800-4d0b-943a-7ee7a9065314 | 558c2061-c476-45ec-a30d-5165ddd65834 | [EJEMPLO] Departamento 2 dormitorios en Pichincha | Venta | USD 118.000 |
| ba8193be-6008-4e75-b7c2-b79cb4ba9f01 | 69dd6393-1e3a-42b0-9dd8-615bfbf0ff99 | [EJEMPLO] Departamento con vista al río en Puerto Norte (reservada) | Venta | USD 189.000 |
| 8de00a56-4283-44ca-b4d7-e13b696275cb | 93e6ca88-c8dd-43db-878c-7d7fc39febeb | [EJEMPLO] Casa 2 dormitorios en Barrio Lourdes | Venta | USD 98.000 |
| e395ae09-f053-4343-9cc8-d7a45c110d78 | d536708a-e745-4b65-8089-0aea72ad7374 | [EJEMPLO] Oficina en Centro | Venta | USD 72.000 |

Borrado (no lo corrí). Al borrar la organización se van en cascada sus propiedades, publicaciones y membresías:

```sql
begin;
delete from networks where id = '65332961-2d75-4eb7-8bd6-26b4d788a86f';
delete from organizations where id = '477f1df6-6ed9-47ca-b065-49d676d836c3' and slug = 'inmobiliaria-ejemplo';
delete from lab_runs where id = '9c90c54f-c1de-4dd0-8b9d-5b09e2cecb36';
commit;
```

Efecto mientras existan: Kore es miembro de la red de prueba. En producción (`main`) el bot no lee la red, pero el puntaje de compatibilidad y las recomendaciones de la bandeja de Kore pueden mostrar los ejemplos en sus 3 conversaciones de WhatsApp. Kore no tiene canal activo.

## 6. Qué sigue abierto de las auditorías anteriores

- **H-01 Red operable:** parcial. Ya está la pestaña Red, de solo lectura, y el bot busca en la red. Falta compartir y retirar desde la ficha y administrar redes y miembros sin SQL.
- **H-02 Propagación:** abierto (ver A-12).
- **H-03 Atribución:** parcial. La dueña se ve en la pestaña y en la ficha del bot. Faltan las presentaciones y el aviso a la dueña.
- **H-04** (RLS por tenant), **H-05** (delegación), **H-08** (conexión atada a la inmobiliaria), **H-11** (límites en memoria), **H-15** (entra sin fila de membresía, [auth.ts:66](../../src/lib/auth.ts)) y fusión de duplicados: abiertos.
- **H-07** (staging y migraciones): abierto, ver A-13.
- **H-13** (publicar sin ser admin): abierto, `loadOwned` usa `authorizeAction()` ([publicacion-actions.ts:21](../../src/app/(app)/propiedades/publicacion-actions.ts)).
- **H-06, H-09, H-12 y H-10** (costo por llamada y tope global): resueltos en el PR #5, **no desplegados**. El presupuesto mensual por inmobiliaria no está verificado.
- **Etapa 1 del 16/11** (audios e imágenes): en el PR #5, sin desplegar y sin probar con servicios reales.

## 7. Cambios de esta tarea (rama `feat/operacion-campanas-seguimientos`, sin commit)

- **Archivos tocados:**
  - `src/lib/agent/tools.ts` y `config.ts`
  - `src/lib/agent/triage/catalog-search.ts`, `compose.ts`, `retrieval.ts`, `generate.ts` y `listing-cards.ts`
  - `src/lib/properties/queries.ts`
  - `src/lib/lab/run.ts`
  - `src/app/(app)/laboratorio/page.tsx` y `actions.ts`
  - `src/app/(app)/propiedades/page.tsx`
  - `src/app/(app)/configuracion/page.tsx`
- **Verificación:** `npm run typecheck` y `eslint` limpios sobre esos archivos. Sin tests nuevos.
- **Cómo probar después del despliegue:**
  - Propiedades → pestaña **Red**: 10 tarjetas «[EJEMPLO]» con «la comercializa Inmobiliaria Ejemplo».
  - Laboratorio → canal Instagram → «Búsqueda de alquiler»: debería ofrecer alquileres de la red.
