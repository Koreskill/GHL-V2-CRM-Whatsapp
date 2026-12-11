# Cowin · Propiedades parecidas con porcentaje (T-20261211-0108, etapa e2)

Pedido del CEO (11/12/2026): si lo que piden no está, el bot no dice «no tengo»: manda las 3 más parecidas del catálogo propio y de la red, con su porcentaje, y entiende ajustes en la charla. Diseño: sección 9 de `2026-12-11-cowin-sistema-conversacional-v01-borrador.md` (Yoshi). Rama `oficina/cowin-parecidas`, sale de `main` `b470df8` (PR #7). **Sin migración.**

## Qué hace

| La persona | El bot |
|---|---|
| Pregunta por una propiedad **reservada** | «“X” ya está reservada 😕 Te paso las más parecidas…» + 3 fichas |
| Pregunta por una propiedad que **ya no está** (propia vendida, alquilada o pausada, o publicación de la red retirada o no disponible) con link, código o título | «“X” ya no está disponible 😕…» + 3 fichas |
| Busca algo y **nada coincide** tal cual | «No tengo exactamente lo que buscás. Te paso las más parecidas…» |
| «¿Tenés con un dormitorio más / menos?» | Dormitorios = los del punto de partida ± 1, **exacto** |
| «Algo más barato» | Precio ≤ 90 % del punto de partida, **tope estricto** (sin el 15 % de tolerancia) |
| «Más grande» | Superficie ≥ 110 % del punto de partida |
| «¿Y en otra zona?» | Saca la zona y busca en las vecinas (tabla); si no hay vecinas cargadas, en cualquier otra |
| «¿Y en Fisherton?» (una zona cargada) | Zona = Fisherton |
| «Con cochera / pileta / patio / balcón», «apto crédito», «que acepte mascotas» | Pasa a ser obligatoria |
| «Ver más», «¿hay otras?», o «sí» después de «¿Querés ver más?» | Las 3 siguientes, sin repetir ninguna ya mostrada |
| «Volvé a la primera» | Vuelve al punto de partida original y a su primera página |
| Nada llega al 60 % | «No tengo algo parecido ahora. ¿Probamos con otra zona o presupuesto?» |

Cada ficha: `N) *Título* · NN % parecida`, una línea con qué cambia en palabras (zona misma / vecina / otra, precio con su diferencia, dormitorios «(1 más)», baños de menos, m², características que tiene, ⚠️ reservada) y «La tiene <inmobiliaria> → link». Cierre: «¿Alguna te interesa? También te busco con un dormitorio más, más barata o en otra zona. ¿Querés ver más?» («¿Querés ver más?» va al final, y solo si hay más sobre el umbral: un «sí» suelto pide las siguientes).

**El texto entero lo arma el código** (`source: "parecidas"`): porcentajes, datos y links salen del cálculo y de la base; el modelo no escribe nada de esa respuesta. Por eso sale sin revisión en automático, igual que la derivación (sigue respetando el modo Borrador).

## Cómo se calcula (`catalog-search.ts`: `similarity`, `findSimilar`)

Excluyentes: otra operación · otra moneda · más de 15 % arriba del presupuesto máximo · no ofrecible · ya mostrada · la propia propiedad de partida · y los ajustes pedidos (dormitorios exactos, tope de precio, superficie mínima, características obligatorias, zona descartada).

| Característica | Peso | Puntúa |
|---|---|---|
| Zona | 25 | Misma 100 % · vecina (tabla) 60 % · otra de la misma localidad 20 % · otra localidad 0 |
| Precio | 25 | ±5 % de la de partida (o dentro del presupuesto) 100 %; baja parejo hasta 0 a ±25 % |
| Dormitorios | 15 | Igual 100 % · ±1 60 % · ±2 20 % (con mínimo pedido, tener más no resta) |
| Tipo | 10 | Igual 100 % · departamento ↔ PH, casa ↔ dúplex 50 % · otro 0 |
| Superficie | 10 | ±10 % 100 %; baja parejo hasta 0 a ±40 % |
| Características | 10 | Parte de las pedidas o de las de partida que tiene (pileta, cochera, patio, balcón, apto crédito, mascotas) |
| Baños y cocheras | 5 | Iguales o más 100 % · uno menos 50 % |

- **Porcentaje = 100 × Σ(peso × puntaje) / Σ(pesos con dato).** Si falta un dato (en la partida o en la candidata), ese peso no cuenta y el resto se reparte. Así un peso editado tampoco puede sacar el resultado de 0..100.
- **Umbral 60 %**; desempate: disponibles antes que reservadas, después la cartera propia antes que la red.
- **Zona sin coincidencias parciales:** «Macrocentro» no es «Centro». «Centro» de Funes y «Centro» de Rosario son zonas distintas: la localidad sale de la carga real («Countries/B. Cerrado (Funes)» → Funes; zona «Roldán» con ciudad «Santa Fe» → Roldán). Buscar «Funes Hills» cae en Cadaqués, San Marino y Miraflores.
- **Características:** las `amenities` están vacías en toda la cartera de Ramirez Loy, así que se leen también del título y la descripción, ignorando «sin pileta», «no acepta mascotas». Cochera también por `parking > 0`. Una característica obligatoria que no figura en el texto descarta la propiedad.
- **Dormitorios exactos o superficie mínima sin dato:** la propiedad se descarta (no se puede afirmar que cumple). 35 de las 75 de RL no tienen dormitorios cargados.

## Punto de partida y ajustes (`similar.ts`)

- **Punto de partida:** la propiedad preguntada (aunque esté reservada o ya no esté, con el presupuesto del perfil si lo hay) o lo que viene pidiendo (criterios acumulados).
- **Base de «± 1», «más barato», «más grande»:** el punto de partida ya ajustado; si no tiene ese dato, la primera ficha de la última página. Los ajustes se acumulan («con un dormitorio más» y después «más barato» = las dos cosas). Lo que no se puede aplicar (sin dato de referencia) no se aplica ni se menciona; si no se aplicó nada, sigue el flujo normal.
- **Sin búsqueda de parecidas en curso**, un ajuste relativo toma como base la última propiedad mostrada (la nombrada en el último mensaje del bot o la de la conversación).
- **Zona nombrada:** es ajuste solo con «en <zona>», sin otra búsqueda en el mensaje y si no es la zona de una ficha recién mostrada: «me interesa la de Kentucky» señala la ficha y sigue al flujo de interés o derivación.
- **No es un ajuste:** «¿cuál es la más barata?», «la que tiene más dormitorios» (preguntan por lo mostrado), «¿la 2 tiene cochera?» (pregunta, no condición), una «otra» suelta, y una oferta («¿me la dejan más barata?», si Jev la marca como oferta).
- **Estado:** `conversations.metadata.parecidas` = punto de partida original y ajustado, ids mostrados en la búsqueda y la última página. Se escribe con merge de primer nivel (no pisa `attribution` ni `derivaciones`). «Ver más» y los ajustes siguen esa búsqueda solo si el último mensaje del bot fue de parecidas; solo entonces la última página va primera en «lo ya mostrado», en su orden («me interesa la 2» es la ficha 2). El «sí» a «¿Querés ver más?» se reconoce por el estado (`hayMas`), no por el texto: el historial llega recortado a 700 caracteres y la pregunta del final se pierde.
- **El extractor** lee «un dormitorio más» como `dormitorios: 1`; en un turno con ajuste relativo que se puede aplicar (parecidas en curso o algo ya mostrado) se descartan dormitorios, presupuesto, superficie o zonas de la extracción, para que no queden en el perfil. «Algo más barato, hasta 80 mil» como primer mensaje se guarda normal.
- **Ya no está:** se buscan las propias vendidas, alquiladas o pausadas y las publicaciones de la red retiradas o no disponibles (si el canal busca en la red; en Cowin casi toda la cartera es de la red) solo si el mensaje parece una referencia y la coincidencia es fuerte (link, código o título). Una búsqueda por criterios nunca contesta «esa ya se vendió».

## Configuración (Configuración → Agente general → «Propiedades parecidas»)

`organizations.metadata.parecidas = { pesos, umbral, zonasVecinas }`, validado campo por campo. Pesos 0..100 (al menos uno mayor que 0) y umbral, editables. **Zonas vecinas:** una zona por renglón, `Zona: vecina, vecina`; se lee simétrica. Si un nombre está en dos localidades, va con la localidad entre paréntesis («Centro (Rosario)»). Mientras no se guarde, el agente usa el **borrador** generado desde las zonas cargadas (propias y de la red). «Volver al borrador de zonas» borra la tabla guardada.

**Borrador:** sin coordenadas en la cartera (0 de 75 con lat/lng), son vecinas las zonas de la **misma localidad**. Sirve en Funes y Roldán; en Rosario deja todos los barrios como vecinos entre sí, y hay que dejar solo los linderos. Ver la propuesta abajo.

### Borrador generado con las zonas de Ramirez Loy (respaldo del 09/12, solo zona y ciudad)
Por localidad (cada zona es vecina de todas las de su renglón):
- **Funes (15):** Aguadas, Barrio Vida, Cadaques (Funes Hills), Centro (Funes), Don Mateo, Funes, Funes Lakes, Haras de Funes, Kentucky, Miraflores (Funes Hills), San Marino (Funes Hills), San Sebastian, San Telmo, Vida Club de Campo, Vida Crystal Lagoon, Vida Green.
- **Roldán (5):** Cotos de la Alameda, El Molino Roldán, Puerto Roldan, Roldán, Tierra de sueños 2.
- **Rosario (13):** Centro (Rosario), Echesortu, Fisherton, Macrocentro, Martin, Microcentro, Parque España, Pichincha, Puerto Norte, Saladillo, Villa Amelia, Zona Oeste, Zona Sur.
- **General Lagos (2):** General Lagos, Puerto Paraiso.
- **Solas (sin vecinas):** La Bahía (P. Esther), La Rinconada (Ibarlucea), Pinares del Sur (Piñero), Villa General Belgrano (Calamuchita).

### Propuesta para Rosario y los cruces entre localidades [a confirmar por el CEO]
Para pegar en Configuración reemplazando los renglones de Rosario (Funes y Roldán pueden quedar como en el borrador):
```
Centro (Rosario): Microcentro, Macrocentro, Pichincha, Parque España, Martin
Microcentro: Centro (Rosario), Macrocentro
Macrocentro: Centro (Rosario), Microcentro, Pichincha, Echesortu, Martin
Pichincha: Centro (Rosario), Macrocentro, Parque España, Puerto Norte
Parque España: Centro (Rosario), Pichincha, Puerto Norte, Martin
Puerto Norte: Pichincha, Parque España
Martin: Centro (Rosario), Macrocentro, Parque España, Zona Sur
Echesortu: Macrocentro, Zona Oeste
Zona Oeste: Echesortu, Fisherton
Fisherton: Zona Oeste, Funes
Zona Sur: Martin, Saladillo
Saladillo: Zona Sur
Villa Amelia:
Roldán: Funes
```
«Villa Amelia» figura con ciudad Rosario pero puede ser la comuna de afuera: queda sin vecinas hasta confirmarlo.

## Laboratorio

Escenarios nuevos (el tope por corrida pasó de 16 a 24):
- `parecidas_reservada`, `parecidas_dormitorio_mas`, `parecidas_otra_zona`, `parecidas_ver_mas`: dentro de la corrida (y solo en la copia del catálogo), la propiedad disponible con título único y con más parecidas posibles (propia primero; si no hay, de la red, como en Cowin) pasa a **reservada**. Su título reemplaza a `{titulo}` en el mensaje. La base no cambia.
- `parecidas_nada`: «Busco comprar una oficina en Ushuaia, tengo hasta 5 mil dólares»: tiene que decir que no hay nada parecido, sin fichas con porcentaje.
- Controles nuevos por turno: `require` (texto que tiene que estar) y `noRepeat` (no vuelve a mostrar algo de un turno anterior).

## Ejemplos [EJEMPLO]

Salidas de las funciones del repo sobre un catálogo inventado de 12 casas (simulación sin base ni modelos, no una corrida del Laboratorio). Script fuera del repo: `%TEMP%\pibe-pc-cowin-parecidas\sim\simular-parecidas.ts`.

**1 · Pregunta por la reservada**
```
«Casa en Cadaqués, Funes Hills [EJEMPLO]» ya está reservada 😕 Te paso las más parecidas que hay en la red:

1) *Casa en Kentucky [EJEMPLO]* · 89 % parecida
   Zona vecina (Kentucky) · USD 410.000 · 3 dorm. · 690 m² · cochera · pileta
   La tiene Inmobiliaria Norte [EJEMPLO] → https://ejemplo.invalid/p/EJ-003

2) *Casa en Miraflores, Funes Hills [EJEMPLO]* · 85 % parecida
   Zona vecina (Miraflores, Funes Hills) · USD 395.000 · 3 dorm. · 820 m² · cochera
   La tiene Inmobiliaria Ejemplo [EJEMPLO] → https://ejemplo.invalid/p/EJ-004

3) *Casa en San Marino, Funes Hills [EJEMPLO]* · 84 % parecida
   Zona vecina (San Marino, Funes Hills) · USD 385.000 (4 % menos) · 4 dorm. (1 más) · 780 m² · cochera · pileta
   La tiene Inmobiliaria Norte [EJEMPLO] → https://ejemplo.invalid/p/EJ-002

¿Alguna te interesa? También te busco con un dormitorio más, más barata o en otra zona. ¿Querés ver más?
```

**2 · «¿Tenés con un dormitorio más?»** (sobre la anterior)
```
Busqué con 4 dormitorios. Te paso las más parecidas:

1) *Casa en Aguadas [EJEMPLO]* · 85 % parecida
   Zona vecina (Aguadas) · USD 405.000 · 4 dorm. · 700 m² · pileta
   La tiene Inmobiliaria Norte [EJEMPLO] → https://ejemplo.invalid/p/EJ-012

2) *Casa en Haras de Funes [EJEMPLO]* · 80 % parecida
   Zona vecina (Haras de Funes) · USD 440.000 (10 % más) · 4 dorm. · 900 m² · cochera · pileta
   La tiene Inmobiliaria Norte [EJEMPLO] → https://ejemplo.invalid/p/EJ-005

3) *Casa en San Sebastián [EJEMPLO]* · 74 % parecida
   Zona vecina (San Sebastian) · USD 470.000 (18 % más) · 4 dorm. · 800 m² · cochera · pileta
   La tiene Inmobiliaria Norte [EJEMPLO] → https://ejemplo.invalid/p/EJ-007

¿Alguna te interesa? También te busco con un dormitorio más, más barata o en otra zona.
```
(San Marino, de 4 dormitorios, no se repite: ya salió en el 1.)

**3 · «¿Hay algo más barato?»** (sobre el 1: tope USD 360.000)
```
Busqué hasta USD 360.000. Te paso las más parecidas que hay en la red:

1) *Casa en Don Mateo [EJEMPLO]* · 71 % parecida
   Zona vecina (Don Mateo) · USD 330.000 · 3 dorm. · 1 baño menos · 520 m²
   La tiene Inmobiliaria Norte [EJEMPLO] → https://ejemplo.invalid/p/EJ-008

2) *Casa en Puerto Roldán [EJEMPLO]* · 67 % parecida
   En Puerto Roldan · USD 350.000 · 3 dorm. · 600 m² · pileta
   La tiene Inmobiliaria Ejemplo [EJEMPLO] → https://ejemplo.invalid/p/EJ-006

¿Alguna te interesa? También te busco con un dormitorio más, más barata o en otra zona.
```
«Ver más» sobre el 1 trae Aguadas, Haras y San Sebastián (sin repetir); «Volvé a la primera» vuelve a Kentucky, Miraflores y San Marino; la oficina en Ushuaia hasta USD 5.000 da «No tengo algo parecido ahora. ¿Probamos con otra zona o presupuesto?».

## Riesgos
- **Sale solo desde el merge:** el WhatsApp de Cowin ya está en Automático (reporte T-20261211-1716), y el Laboratorio corre en la app desplegada. Las parecidas salen sin revisión apenas se mergea, antes de poder correr los escenarios. Si se quiere probar primero: pasar el canal a Borrador, mergear, correr el Laboratorio y volver a Automático.
- **Tabla de zonas:** hasta que se revise, en Rosario todos los barrios son «vecinos» (60 %). La propuesta de arriba es de conocimiento general, a confirmar.
- **Características por texto:** se leen de la descripción; una descripción que no nombra la cochera la deja afuera si se pide «con cochera», y una frase rara («pileta a 2 cuadras») puede contar de más.
- **Fichas incompletas:** sin dormitorios o m² cargados, una propiedad compite con menos datos (y puede sacar un porcentaje alto con pocos datos) y queda afuera de los ajustes exactos.
- **Borrador = mostrada:** en modo Borrador, el estado se guarda aunque nadie mande el mensaje; el «ver más» siguiente lo da por visto.
- **Oferta vs. ajuste:** «¿me la dejan más barata?» depende de que Jev la marque como oferta (≥ 0,6); si no, se toma como «más barato».
- **Mensaje largo:** 3 fichas con link; no conviene más.

## Pasos del CEO
1. Subir `oficina/cowin-parecidas` y mergear a `main` con PR (lo hace Yoshi). No trae migraciones; el merge despliega (Dokploy). Opcional: WhatsApp de Cowin en Borrador hasta terminar el paso 3.
2. Configuración → Agente general → «Propiedades parecidas»: revisar el borrador de zonas (pegar la propuesta de Rosario si sirve) y guardar. Pesos y umbral quedan en los de la sección 9 si no se tocan.
3. Laboratorio: correr los 5 escenarios `parecidas_*` con el canal de la inmobiliaria que tiene la cartera y revisar porcentajes y textos.
4. Calibrar pesos y umbral con consultas reales en el Laboratorio.

## Verificación
`typecheck`, `lint` y `build` limpios el 11/12. Recorrido probado a mano con la simulación [EJEMPLO]. **Sin probar:** corrida real del Laboratorio (clasificación de Jev, rutas y escritura del estado en la base), WhatsApp real.
