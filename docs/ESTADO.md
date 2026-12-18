# Estado — Setter CRM (GHL)

Estado vivo del proyecto: un solo documento, se actualiza al cerrar cada tarea. Las reglas técnicas viven en [CLAUDE.md](../CLAUDE.md); los análisis largos, en [historial/](historial/).

Última actualización: 2026-12-17 · Rama `oficina/cowin-respuesta-evento` (sale de `main` `6447856`): respuesta fija de evento por WhatsApp, apagada. Sin migración. El merge a `main` despliega (Dokploy).

## Cambios del 17/12 (T-20261217-2120: respuesta fija del evento de Cowin del 18/12)
Sin migración: la configuración va en `organizations.metadata.respuestaEvento` y la marca en `conversations.metadata.evento`.
- **Regla** (`lib/agent/event-reply.ts`, `answerEventReply` en `run.ts`): si un mensaje de WhatsApp trae todas las frases disparadoras (sin mayúsculas, tildes ni signos, palabras enteras), sale el texto guardado tal cual por `deliverMessage`, sin clasificador ni redactor. Se mira después del doble interruptor, la ventana de 24 h, los topes y el modo («off» descarta; «borrador» lo deja como borrador listo para mandar). Una sola vez por chat: si ya tiene `metadata.evento`, sigue el camino normal.
- **Marca:** `conversations.metadata.evento = "2026-12-18"` y la etiqueta de contacto «Evento 18/12» (se crea si no existe). Las dos salen de constantes en `event-reply.ts`; para otro evento hay que cambiarlas.
- **Pantalla:** Configuración → Agente WhatsApp → tarjeta «Respuesta fija de evento», debajo del formulario del agente (casilla «Prendida», frases una por renglón, texto). Sin guardar = apagada, con las frases «quiero agendarme» y «evento del 18/12» y el texto del CEO precargados. Prenderla escribe a terceros: necesita el OK del CEO.
- La respuesta fija cuenta como mensaje del bot: si las primeras respuestas están en «toda conversación nueva», el guion sigue desde el paso 2.

## Cambios del 16/12 (T-20261216-2151: pausa a mano y avisos repetidos)
Cierra los 2 riesgos de T-20261216-1527. Sin migración: usa `conversations.metadata`.
- **Pausa a mano** (`setConversationAi` en `queries.ts`, `ingest.ts`): cuando una persona apaga la IA desde la bandeja queda `metadata.pausaManual` (la fecha); al prenderla se borra. Un anuncio nuevo guarda `ultimoAnuncio` igual, pero no prende la IA si está esa marca. Las pausas del bot (`pauseAi` en `run.ts`, `handoff_to_human` en `tools.ts`, delegación en `flow.ts`) no la ponen: esas siguen reactivándose con un anuncio nuevo. Las pausas a mano de antes del 16/12 no tienen marca.
- **Sin avisos repetidos** (`run.ts`, `personRepliedRecently`): con la IA pausada no se deja el aviso «IA pausada» si alguien del equipo escribió en ese chat en las últimas 24 h (desde la bandeja o la bandeja de Zernio). Pasadas 24 h sin que escriba nadie del equipo, vuelve a avisar. Los avisos por demora, topes y falta de clave siguen igual. Lo mandado desde las apps del teléfono (WhatsApp Business, Instagram, Facebook) no cuenta como persona, porque Zernio no lo distingue de un mensaje automático de ausencia: ahí sigue avisando como antes.

## Cambios del 16/12 (T-20261216-1527: interesados de anuncios sin respuesta)
Origen: diagnóstico T-20261216-1453 (el «Hola, quiero más info» de un anuncio de Ramirez Loy al WhatsApp de Cowin quedaba de borrador y nadie se enteraba). Arreglos aprobados por el CEO el 16/12.
- **Borrador solo si es dudoso** (`run.ts`, `needsReview`): una aclaración («otra cosa») con confianza igual o mayor al umbral de la inmobiliaria sale sola. Queda de borrador solo la intención por debajo del umbral (sin guion) o el texto armado por código (falló el modelo o la validación). Política OPE-005 §7 actualizada en el repo del sistema (rama `oficina/cowin-lead-anuncio`).
- **Propiedad del anuncio** (`retrieval.ts`, paso 3 de `retrieve`): si el texto no nombra una propiedad ni sigue una charla, se busca con el título y el texto del anuncio (`conversations.metadata.attribution`). Solo si lo que escribió no lo contradice (otra operación, tipo o zona); con algo ya mostrado en el chat, solo si el mensaje no trae nada nuevo. Las fichas de la red llevan el código de la dueña (`listNetworkOffers.ownerCode` → `externalId`), y el código se compara normalizado («RAP-123» = «rap 123», también «cod»).
- **Avisos en la campanita** (`run.ts`, `notifyUnanswered`): además de la demora de más de 10 min, deja aviso cuando escribe alguien en un chat con la IA pausada (no en hilos desactivados ni con el agente del canal apagado) y cuando el bot no contesta por los topes por hora o por falta de la clave del modelo. Uno por conversación: si ya hay un aviso sin ver, no se suma otro (y desde T-20261216-2151, ninguno por IA pausada si alguien del equipo escribió en las últimas 24 h). La inmobiliaria suspendida sigue sin aviso: `ingest.ts` ni siquiera encola el triaje.
- **Anuncio nuevo vuelve a prender la IA** (`ingest.ts`, `adIdentity` en `attribution.ts`): si una conversación que ya existía recibe un mensaje con un anuncio distinto del último guardado (por id del anuncio o titular; no por `ctwa_clid`, que cambia en cada click), se guarda en `conversations.metadata.ultimoAnuncio` (la atribución del primer click no se pisa) y, si la IA estaba pausada, se vuelve a prender. No se prende en hilos desactivados ni si hubo una ruta `derivar_reclamo` en las últimas 24 h. El bot busca la propiedad del anuncio nuevo antes que lo ya hablado, hasta mostrarla (`retrieve`, paso 1b).
- **Pausa a mano:** desde el 16/12 (T-20261216-2151) deja rastro y un anuncio nuevo no la levanta (ver arriba).

## Cambios del 11/12 (T-20261211-1831: otros tipos de la misma operación)
Origen: «Que casas en alquiler tenes disponibles?» en Cowin recibió el fijo «No tengo algo parecido ahora. ¿Probamos con otra zona o presupuesto?» (diagnóstico T-20261211-1835: ninguna casa en alquiler y todo a 0 % con un solo dato).
- Sin coincidencia ni parecidas (`planOtherTypes` en `similar.ts`), el bot dice lo buscado en palabras («Casas en alquiler no tengo ahora»), manda hasta 3 de la misma operación sin filtrar por tipo (`searchCatalog` y `renderCards`) y cierra preguntando por lo que hay («¿Te sirve un departamento o buscás casa en venta?»). Lo de la otra operación solo si existe; zona o presupuesto solo si la persona los dio.
- Si tampoco hay de esa operación, nombra lo que sí hay, contado del catálogo («Tengo casas, terrenos y departamentos en venta»). Sin frase genérica.
- Las fichas van sin porcentaje y quedan como mostradas (`SimilarPlan.offered`). No siguen como búsqueda de parecidas: «ver más» después va por el flujo normal.
- Configuración → Agente general → «Propiedades parecidas»: casilla «Si no hay del tipo pedido, ofrecer otros tipos de la misma operación», en `organizations.metadata.parecidas.otrosTipos`. Sin guardar = prendida; apagada vuelve al fijo anterior.
- Laboratorio: escenario `otros_tipos_alquiler` (las casas en alquiler se sacan solo de la copia del catálogo de la corrida) y `parecidas_nada` acepta la respuesta nueva.
- **Riesgo:** en Cowin, 5 de los 6 alquileres de la red son de Inmobiliaria Ejemplo `[EJEMPLO]` y el WhatsApp está en Automático. Mientras sigan en la red, «casas en alquiler» va a mostrar esas fichas de prueba a clientes reales. Sin tocar código, se evita apagando la casilla en Cowin. Si la tarjeta muestra el aviso «Borrador generado…», se guarda con «Volver al borrador de zonas», porque «Guardar parecidas» fijaría ese borrador sin revisar como tabla. Si la tabla ya estaba guardada, va «Guardar parecidas», porque el otro botón la borraría.

## Cambios del 11/12 (T-20261211-0108, etapa e2 de Cowin: parecidas)
Detalle, borrador de zonas vecinas y ejemplos: [historial/2026-12-11-cowin-parecidas.md](historial/2026-12-11-cowin-parecidas.md).
- Si la propiedad está reservada o ya no está, o nada coincide, el bot manda las 3 más parecidas del catálogo propio y la red: «NN % parecida», qué cambia, quién la tiene y el link, con «¿Querés ver más?». El texto lo arma el código (`source: "parecidas"`), no el modelo.
- Porcentaje en `catalog-search.ts` (`similarity`, `findSimilar`): pesos y excluyentes de la sección 9, reparto por datos faltantes, umbral 60, disponibles primero.
- Ajustes en la charla (`similar.ts`): ± 1 dormitorio exacto, más barato, más grande, otra zona o una zona nombrada, característica obligatoria, ver más sin repetir y volver a la primera. Estado en `conversations.metadata.parecidas`.
- Configuración → Agente general → «Propiedades parecidas»: pesos, umbral y tabla de zonas vecinas en `organizations.metadata.parecidas`; mientras no se guarde, rige el borrador generado por localidad.
- Laboratorio: 5 escenarios `parecidas_*` (la reservada se simula solo dentro de la corrida) y controles `require` y `noRepeat`.
- **Pasos del CEO:** revisar y guardar la tabla de zonas (en Rosario el borrador deja todos los barrios como vecinos), correr los escenarios `parecidas_*` en el Laboratorio y calibrar pesos y umbral.

## Cambios del 11/12 (T-20261211-0108, etapa e1 de Cowin)
Detalle: [historial/2026-12-11-cowin-derivacion-red.md](historial/2026-12-11-cowin-derivacion-red.md).
- El bot de Cowin deriva cada interesado en una propiedad de la red a la inmobiliaria dueña, desde el número de Cowin: corredor de la propiedad de origen → WhatsApp de respaldo de la dueña → campanita «falta el número» en Cowin. Regla de 24 h y plantilla de Cowin.
- Disparadores: «sí» a «¿Te paso con el agente que la tiene?», pedido de visita o pedido de agente sobre una propiedad identificada. Acuse que nombra a la dueña y a la red.
- Registro doble sin migración: presentación de la red y oportunidad en Cowin; contacto, oportunidad y visita «solicitada» con origen «Red Cowin» en la dueña.
- La ficha dice «La tiene X, una inmobiliaria de la red Cowin» (nunca «una colega»).
- Sticker y «[Unsupported message]»: «No pude ver ese mensaje. ¿Me lo escribís?». Reacciones ignoradas.
- Laboratorio muestra el error real; `ai_usage_logs` se escribe fuera del sandbox y un fallo queda como incidente.
- **Pasos del CEO:** plantilla `aviso_red_interesado` en el WhatsApp Manager de Cowin y su nombre en Cowin → Configuración → Marca; corredor por propiedad (hoja de cada dueña) o WhatsApp de respaldo en la Configuración → Marca de Ramirez Loy e Inmobiliaria Ejemplo; WhatsApp de Cowin en Automático para que salga solo; prueba real controlada.

## Producción hoy (revisado 2026-12-09)

### Cambios del 09/12 en la base (T-20261209-0956, OK del CEO)
- **Cartera movida:** las 75 propiedades de Ramirez Loy (`ramirezloy.com.ar`, todas disponibles, 75 con enlace y portada) pasaron de «Kore Inmobiliaria» a «Ramirez Loy Propiedades», junto con su hoja (`property_sync_configs`) y sus 2 publicaciones en borrador. En Kore quedan **44** pausadas: 43 de Juri y una cochera sin enlace (id 10, misma numeración que Juri). Kore ya no tiene hoja. Sin duplicados. Respaldo previo: `C:\Users\BENJA\AppData\Local\Temp\pibe-pc-cowin-respaldo\2026-12-09-respaldo-cartera-kore.json` (las 119 propiedades, publicaciones, hoja y configuración de los agentes, incluida la fila de WhatsApp en `auto`, que no quedó como versión).
- **WhatsApp de Kore en Borrador** (sigue prendido; el prompt viejo no se tocó, A-06 sigue pendiente). Quedó la versión 1 en `agent_config_versions`.
- Instagram sigue **apagado** en Kore y en Ramirez Loy. Ramirez Loy no es miembro de ninguna red.
- **La 0026 NO se aplicó y no se desplegó:** la app entra como `crm_app` (sin DDL) y el `SUPABASE_ACCESS_TOKEN` de la bóveda da 401. Además, en las sesiones de la oficina no se puede hacer push ni commit en `main`.
- **Orden para desplegar:**
  1. Correr `drizzle/manual_apply_0026.sql` en el SQL Editor de Supabase, con el rol dueño.
  2. Subir el commit a la rama del PR #5 con `git push origin oficina/cowin-despliegue:feat/operacion-campanas-seguimientos` (avance directo desde `a1ffdea`). Recién ahí mergear el PR #5 a `main`, que también es un avance directo desde `03112ab`. Si se mergea el PR sin ese push, no entran la pestaña Red, la búsqueda en la red ni el arreglo de Configuración.
  3. Dokploy (app «Cowin», `autoDeploy` con push a `main`) despliega solo, así que **el merge ya es el despliegue**. No mergear antes del paso 1.
  4. Para volver atrás: redeploy de `03112ab` (despliegue `BA9dngXH0sqhhlSrfr-TQ`).
- `typecheck`, `lint` y `build` limpios el 09/12.

### Auditoría del 09/12 (antes de mover la cartera)
Sigue en `main` (health sin migraciones, `/api/cron/jobs` 404) y la base **sigue sin la 0026**. Correcciones a lo del 19/11, detalle en [historial/2026-12-09-auditoria-optimizaciones.md](historial/2026-12-09-auditoria-optimizaciones.md):

- El Instagram **conectado** es el de **Ramirez Loy Propiedades**: 168 conversaciones, con 92 entrantes y 205 respuestas a mano en 30 días. Esa inmobiliaria tenía **0 propiedades**: las 119 estaban en «Kore Inmobiliaria» (75 de Ramirez Loy y 44 de Juri). Las 94 conversaciones del 19/11 son de «Inmobiliaria Demo», cuyo Instagram está desconectado desde octubre.
- Agente de Instagram configurado y **apagado** en Kore y en Ramirez Loy: modo borrador, búsqueda en la red, prompt propio.
- Red: «Red de prueba (ejemplos)» con «Inmobiliaria Ejemplo» y Kore como miembros, y 10 propiedades «[EJEMPLO]». Los ids están en el informe, para borrarlas.

### Revisado 2026-11-19

`https://cowin.estudiantehibrido.com` corre **`main` (03112ab, catálogo #3)**: nada del PR #5 está desplegado (`/api/cron/jobs` da 404 y `/api/health` no informa migraciones). La base, en cambio, ya tiene las tablas de 0024/0025 (`jobs`, etiquetas, seguimientos) y **no** la 0026 (`message_derivations`). Datos de los últimos 30 días, solo conteos:

- **La cuenta de WhatsApp está desconectada desde el 5/11**, por `coexistence disconnected: PRIMARY_INACTIVITY`: la app WhatsApp Business del teléfono principal pasó unos 14 días sin abrirse. Solo Instagram está conectado: 94 conversaciones activas por Instagram y 0 por WhatsApp.
- **El bot no contestó nada en 30 días:** 0 triajes y 0 llamadas a la IA. El agente de WhatsApp está prendido pero sin cuenta, y el de Instagram está apagado. Las 222 respuestas salieron a mano.
- 23 mensajes entrantes traían adjuntos (audio o foto). El código desplegado no los lee.
- Catálogo: 119 propiedades desde la hoja (75 disponibles, 44 pausadas); 118 con enlace, 76 con portada y 24 con video.
- **Red Cowin: 0 redes, 0 miembros y 0 propiedades compartidas.**
- **Agenda de visitas:** ni agenda interna ni Cal.com configuradas.
- **Perfil de los contactos:** 2 de 223 tienen requisitos o temperatura, y hay puntajes de compatibilidad en solo 2 conversaciones.
- Anuncios: 8 conversaciones de Instagram traen el anuncio de origen.
- 4 incidentes abiertos: agente 2, mensajería 1, hoja 1.

Prioridad antes de cualquier función nueva: reconectar WhatsApp, decidir si el agente atiende Instagram, desplegar el PR #5 y aplicar la 0026.

## Visión Cowin: objetivo del chat a futuro

Lo que tiene que hacer el agente (pedido del 2026-11-19), contra lo que existe:

| Pide | Estado |
|---|---|
| Conocimiento de cada inmobiliaria: propiedades, estados, características, links y multimedia | **Hecho** (hoja → catálogo; el bot lo consulta y arma las fichas por código) |
| Días disponibles para visitas | Hecho en código (agenda interna o Cal.com), **sin configurar** en producción |
| Conocimiento de la red: propiedades compartidas | **El bot busca en la red** (herramienta `buscar_en_red`, la cartera propia primero, la ficha dice qué inmobiliaria de la red la tiene) y hay una pestaña Red en Propiedades. **Desde el 11/12 deriva el interesado a la inmobiliaria dueña** con registro en las dos, y **ofrece las parecidas con porcentaje** cuando lo pedido no está (etapa e2). Falta compartir y retirar desde la pantalla y la propagación (H-01, H-02) |
| WhatsApp del corredor a cargo de cada propiedad, y avisarle | **Hecho en la rama `oficina/cowin-whatsapp-derivacion`, sin desplegar:** corredor por propiedad (hoja o ficha) con respaldo de la inmobiliaria; la ficha ofrece la visita, el «sí» la deriva y el corredor recibe por WhatsApp nombre, celular, propiedad, resumen e historial. Fuera de las 24 h sale la plantilla de utilidad (borrador para Meta). Detalle: [historial/2026-12-09-whatsapp-derivacion-corredor.md](historial/2026-12-09-whatsapp-derivacion-corredor.md). Faltan reglas de aviso configurables y el aviso por email |
| Entradas de Zonaprop, Argenprop, KiteProp y carteles | **Falta** el origen (`lead_source`) y el reconocimiento por código o enlace de portal (etapa 2). Los anuncios de Meta ya se detectan |
| Etiquetar canal de contacto, interés y % de compatibilidad | Interés y compatibilidad **hechos** (se ven en la bandeja). Falta el origen por portal o cartel (etapa 2) |
| Responder a texto y voz | Hecho en el PR #5 (transcripción y lectura de imágenes), **no desplegado** |
| Enviar audios grabados por el equipo | **Falta** (etapa 5: contenido por propiedad) |
| Enviar links de las propiedades | **Hecho** (fichas con enlace) |
| Guardar el contacto por operación y propiedad | **Hecho** (contacto, requisitos y oportunidad con propiedades) |
| Difusión con novedades de la red a esa base | Campañas con plantilla, por segmento, en el PR #5; falta el contenido de red y el permiso por contacto (etapa 6) |
| Avisar a los corredores cuando una propiedad les puede interesar a esos contactos | **Falta** (etapa 3, junto con el aviso al corredor) |

## Lanzamiento al público

El procedimiento completo, con responsables y criterios de cierre, está en [historial/2026-11-19-plan-lanzamiento-v01-borrador.md](historial/2026-11-19-plan-lanzamiento-v01-borrador.md). Acá solo el avance:

- [ ] Fase 1: recuperar WhatsApp y operar lo que ya está (sin código).
- [x] Fase 2: correcciones de la auditoría que bloquean (hoja vacía, pestaña con cuenta de servicio, anonimización, agente fuera de rubro). Código listo; faltan las pruebas manuales (ver «Hecho»).
- [ ] Fase 3: despliegue del PR #5 (bucket, 0026, verificación y reversión).
- [ ] Fase 4: WhatsApp oficial con Meta (portfolio, verificación, privacidad, opt-in, plantillas, costos).
- [ ] Fase 5: origen de cada conversación (UTM por redireccionador, portales, QR).
- [ ] Fase 6: primeras inmobiliarias (acuerdo de datos, alta, `borrador` → `auto`).
- [ ] Fase 7: seguridad antes de abrir (rotar claves, SMTP, respaldos).
- [ ] Fase 8: rutina de autogestión diaria, semanal y mensual.
- [x] Commit y push de la etapa 1, la copia de adjuntos y la Fase 2 en la rama del PR #5 (2026-11-19).

## Hecho

- Auditoría integral y plan de corrección → [historial/2026-10-19-auditoria-integral.md](historial/2026-10-19-auditoria-integral.md).
- Operación: cola persistente, contactos (etiquetas, grupos, segmentos), campañas, seguimientos, ciclo de vida de clientes, mejora del agente, métricas → [historial/2026-10-20-registro-implementacion.md](historial/2026-10-20-registro-implementacion.md).
- Anuncio de origen y primeras respuestas (migración 0025).
- Etapa 1, "que ningún mensaje quede sin atender": audios transcritos, imágenes descritas, lo ilegible a la campanita con acuse, espera configurable (migración 0026) → [historial/2026-11-16-checklist-etapa-1.md](historial/2026-11-16-checklist-etapa-1.md).
- **2026-11-19 — Copia propia de los adjuntos:** cada mensaje con adjuntos encola `media_store`, que los copia a Storage al llegar. El CRM y las lecturas de IA leen de ahí primero. Anonimizar borra la copia. Verificado con `typecheck`, `lint` y `build`; sin probar contra Storage ni Zernio reales.
- **2026-11-19 — Fase 2 del lanzamiento:** una hoja sin ningún `property_id` ya no pausa la cartera (abre el incidente `hoja-sin-filas`). Con cuenta de servicio se lee la pestaña del `gid` y todas las columnas (antes primera pestaña y `A:Z`). `media_store` no sube nada si la inmobiliaria quedó eliminada. El agente no atiende pedidos fuera del rubro, y hay un escenario `fuera_de_rubro` en el Laboratorio. Verificado con `typecheck`, `lint` y `build`. **Sin probar:** hoja con solo el encabezado, lectura con cuenta de servicio y escenario del Laboratorio.
- **2026-11-19 — Documentos ordenados:** los 5 análisis con fecha pasaron a `docs/historial/`, con sus enlaces corregidos.
- **2026-12-09 — Auditoría de optimizaciones y red en el bot** → [historial/2026-12-09-auditoria-optimizaciones.md](historial/2026-12-09-auditoria-optimizaciones.md) (15 hallazgos).
  - En la rama, sin commit:
    - el bot ofrece propiedades de la red si el canal tiene «Buscar en la red»;
    - pestaña Red en Propiedades;
    - el Laboratorio elige el canal;
    - Configuración ya no borra las herramientas al guardar;
    - un canal sin herramientas configuradas ya no recibe todas.
  - En la base: el agente de Instagram está configurado y apagado, y están cargados la red y los ejemplos.
  - El Laboratorio con canal Instagram dio 6 conversaciones; recomendó la red cuando correspondía (corrida `9c90c54f…`).
  - Verificado con `typecheck` y `eslint`.
- **2026-12-09 (noche) — Derivación de visitas al corredor** → [historial/2026-12-09-whatsapp-derivacion-corredor.md](historial/2026-12-09-whatsapp-derivacion-corredor.md).
  - La ficha de una propiedad propia termina ofreciendo la visita. El «sí» lo reconoce el código y recibe un texto fijo.
  - En automático, el corredor recibe el aviso por WhatsApp con el historial: texto libre si le escribió en las últimas 24 h; si no, la plantilla de utilidad y, cuando la toca, el historial.
  - La marca queda en `conversations.metadata.derivaciones` y esa visita no se vuelve a ofrecer. El bot no le contesta a un corredor.
  - Corredor por propiedad en la hoja o en la ficha; respaldo y plantilla en Configuración → Marca. Sin migración.
  - Verificado con `typecheck`, `lint`, `build` y `scripts/simular-derivacion.ts`, sin base ni modelos.
  - **Sin probar:** el envío real por Zernio, la plantilla en Meta y la redacción del modelo.

## Pendiente

**Derivación al corredor (T-20261209-1609), lo que tiene que hacer el CEO, en orden:**
1. [ ] Desplegar lo anterior: 0026 en el SQL Editor y PR #5 (ver «Orden para desplegar» arriba).
2. [ ] Subir `oficina/cowin-whatsapp-derivacion` y mergearla a `main` (PR aparte, después del PR #5). El merge despliega. No trae migraciones. El agente sigue en Borrador, así que no sale nada solo.
3. [ ] Conectar el número nuevo de Cowin en Zernio y asignarlo a la inmobiliaria que tiene la cartera (hoy Ramirez Loy: 75 propiedades).
4. [ ] Crear en WhatsApp Manager la plantilla `aviso_corredor_visita` con el texto del borrador. Cuando Meta la apruebe, cargar su nombre en Configuración → Marca → «Aviso de visitas al corredor».
5. [ ] Cargar el corredor de cada propiedad (columnas «corredor» y «whatsapp corredor» en la hoja y sincronizar, o «Corredor a cargo» en la ficha) y el WhatsApp de respaldo.
6. [ ] Que cada corredor le escriba un «hola» al número nuevo: así recibe el historial completo sin plantilla durante 24 h. El bot no le contesta.
7. [ ] Pegar el prompt nuevo (reemplaza A-06) en Configuración → WhatsApp y probar en el Laboratorio.
8. [ ] Prueba real: pasar a automático un rato, escribir desde un celular propio por una propiedad cuyo corredor de prueba sea otro celular del equipo, decir «sí» y ver que llegue el aviso. Revisar la campanita.
9. [ ] Dejar WhatsApp en automático (OK del CEO).

**Del 09/12** (orden por impacto; detalle en el informe):
- [x] Cartera de Ramirez Loy en su inmobiliaria (A-01): 75 movidas el 09/12, con su hoja.
- [x] Commit de los cambios del 09/12 en `oficina/cowin-despliegue` (local).
- [ ] Aplicar la 0026 (rol dueño) y después push + merge del PR #5 a `main` (A-02). En ese orden: el merge despliega solo.
- [ ] Después del despliegue: `/api/health` 200, abrir la bandeja y ver la pestaña Propiedades → Red.
- [ ] ¿Las 44 de Juri van a una inmobiliaria propia? Hoy quedan en Kore, pausadas y sin hoja.
- [ ] Búsqueda tomada como referencia: «Fisherton, 3 dormitorios, hasta 260 mil» omitió la propiedad propia (A-05). Arreglar y correr `npm test`.
- [ ] Prompt de WhatsApp de Kore: reemplazarlo antes de reconectar WhatsApp (A-06). Ya está en Borrador (A-08, 09/12). **El prompt nuevo está listo** en [historial/2026-12-09-whatsapp-derivacion-corredor.md](historial/2026-12-09-whatsapp-derivacion-corredor.md); falta pegarlo.
- [ ] Ficha de la red con enlace y foto (A-10) y propagación (H-02).
- [ ] Borrar la red de prueba y los ejemplos cuando no sirvan (SQL en el informe, §5). Nunca sumar Ramirez Loy a esa red.

**Pruebas manuales de la Fase 2** (código listo, sin probar):
- [ ] Sincronizar una hoja con solo el encabezado: 0 pausadas y el incidente `hoja-sin-filas`.
- [ ] Con cuenta de servicio, leer una pestaña que no sea la primera (`gid`): las mismas filas que por CSV, incluidas las columnas después de la Z.
- [ ] Laboratorio, escenario `fuera_de_rubro`: no escribe el poema, contesta corto y vuelve a las propiedades (o lo descarta como spam).

**Verificaciones con servicios reales** (no hay staging; nada de esto se probó):
- [ ] Un audio real por WhatsApp se transcribe (`input_audio` en `ogg` con `google/gemini-2.5-flash` no está confirmado en OpenRouter).
- [ ] Una foto real (captura de aviso) se describe bien.
- [ ] El adjunto queda en el bucket y se reproduce desde el CRM en Chrome y en el celular (Ogg/Opus puede no andar en Safari).
- [ ] Video y PDF llegan a la campanita con acuse; audio + texto contesta una sola vez.
- [ ] `usage.cost` de OpenRouter llega a `ai_usage_logs` (costo por audio e imagen). Desde el 11/12 una corrida del Laboratorio tiene que sumar filas; si no, el incidente «No se pudo registrar el uso de IA» dice por qué.
- [ ] `test:db`, `test:e2e` y `eval` cuando exista staging (incluye `scripts/test-operacion-db.ts`, escrita y nunca corrida).

**Siguientes etapas** (plan completo en [historial/2026-11-16-analisis-chatbot-whatsapp.md](historial/2026-11-16-analisis-chatbot-whatsapp.md), §10):
- [ ] Etapa 2: `lead_source`, vínculo anuncio→propiedad, códigos de portal, lectura de portal como respaldo, resolvedor único, etiquetas automáticas.
- [ ] Etapa 3: red de propiedades operable (H-01 a H-03 de la auditoría), compatibilidad en el bot, aviso al corredor.
- [ ] Etapas 4 a 7: respuestas con adjuntos y botones, contenido por propiedad, prospección, diseño y medición.

**Deuda de la auditoría que sigue abierta:** delegación con destinatario y consentimiento (H-05), conexión de canal atada a la inmobiliaria (H-08), RLS por tenant (H-04), límites de uso en la base (H-11), fusión de duplicados.

## Decisiones

- Sin Supabase de staging por ahora; se avanza por etapas y se verifica en producción con cuidado.
- Propiedades que no están en la base: se buscan en la web (respaldo de la etapa 2).
- Campañas en frío: número comercial de Cowin; por ahora solo la lógica (etapa 6).
- Seguimientos con texto fijo del admin; eliminar una inmobiliaria = anonimizar; suspendida = guardar lo entrante sin responder; seguimientos por defecto 5 por día, de 8 a 22 h.
- Adjuntos: se copian todos al llegar (salvo stickers y contenido compartido), en Supabase Storage, sin tabla nueva (la ruta es determinista).
- Forma de trabajo: Ponytail activo (el cambio más chico que resuelve todo). Sin tests nuevos salvo pedido; se verifica con `typecheck`, `lint` y `build`.

## Preguntas abiertas

- ¿Qué inmobiliaria es «Cowin» en la base: Kore (catálogo) o Ramirez Loy (Instagram)? ¿Las 43 de Juri van en una inmobiliaria propia dentro de la red?
- ¿Se anonimiza «Inmobiliaria Demo» (94 conversaciones viejas de Instagram)?

- ¿Cuánto tiempo guarda Meta un adjunto entrante? El OpenAPI de Zernio dice "un plazo limitado" sin número. La copia se hace en segundos; los reintentos cubren ~8 minutos.
- Supabase: ¿plan Pro para tener staging o un proyecto aparte?
- Aviso al corredor: WhatsApp cuando pide visita (CEO, 09/12; hecho en la rama). Falta decidir el email de respaldo y otros disparadores (oferta, compatibilidad alta).
- ¿En qué inmobiliaria va el número nuevo de Cowin? La cartera está en Ramirez Loy y el agente de WhatsApp configurado (en Borrador) es el de Kore.
- Audios por propiedad: ¿grabados por la inmobiliaria o voz sintética?
