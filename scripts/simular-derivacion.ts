import assert from "node:assert/strict";
import type { CatalogProperty } from "../src/lib/agent/triage/catalog-search";
import { renderCards } from "../src/lib/agent/triage/listing-cards";
import { retrieve } from "../src/lib/agent/triage/retrieval";
import type { SearchCriteria } from "../src/lib/agent/triage/catalog-search";
import {
  BROKER_TEMPLATE,
  brokerTemplateParams,
  buildBrokerMessage,
  buildSummary,
  derivedPropertyIds,
  HANDOFF_ALREADY,
  HANDOFF_CONFIRMATION,
  renderBrokerTemplate,
  resolveBroker,
  shouldOfferVisit,
  VISIT_OFFER,
  visitAcceptance,
  withVisitOffer,
  type Derivation,
  type HistoryLine,
} from "../src/lib/agent/triage/broker-handoff";

/**
 * Simulación local de la derivación de visitas al corredor (09/12/2026).
 *
 * SIN base, SIN modelos y SIN WhatsApp: corre el mismo código puro que usa el agente (búsqueda en el catálogo,
 * fichas, oferta de visita, reconocimiento del «sí», mensaje y plantilla para el corredor, marca de derivación).
 * Lo único simulado es el texto libre que escribiría el modelo en el primer turno, y las escrituras en la base
 * (la marca se arma en memoria con la misma forma que guarda `broker-notify.ts`).
 *
 * Datos: la casa de Cadaqués 7289135 de Ramirez Loy, tal como está en su Caracteristicas.txt. El enlace, el
 * contacto y el corredor son de prueba [EJEMPLO].
 *
 * Uso: npx tsx scripts/simular-derivacion.ts
 */

const base = {
  status: "disponible",
  currency: "USD",
  addressPublic: null,
  amenities: [],
  description: null,
  coverUrl: null,
  galleryUrls: [],
  videoUrl: null,
  tour360Url: null,
  mapUrl: null,
  features: {},
  network: null,
} satisfies Partial<CatalogProperty>;

const casa: CatalogProperty = {
  ...base,
  id: "00000000-0000-4000-8000-000000007289",
  externalId: "7289135",
  title: "Casa en esquina en una planta | Cadaqués (Funes Hills)",
  operation: "venta",
  propertyType: "casa",
  price: 399000,
  zone: "Funes Hills",
  city: "Funes",
  bedrooms: 2,
  bathrooms: 3,
  parking: 2,
  areaM2: 800,
  areaCoveredM2: 200,
  sourceUrl: "https://ejemplo.cowin.ar/p/7289135",
};

const lote: CatalogProperty = {
  ...base,
  id: "00000000-0000-4000-8000-000000006474",
  externalId: "6474412",
  title: "Lote en Funes Lakes | ex Aguadas Lakes",
  operation: "venta",
  propertyType: "terreno",
  price: 89000,
  zone: "Funes Lakes",
  city: "Funes",
  bedrooms: null,
  bathrooms: null,
  parking: null,
  // La superficie está en disputa en su Caracteristicas.txt: no se carga.
  areaM2: null,
  areaCoveredM2: null,
  sourceUrl: "https://ejemplo.cowin.ar/p/6474412",
};

const catalog = [casa, lote];
const propertyMeta: Record<string, unknown> = { [casa.id]: { corredor: { nombre: "Corredor de prueba [EJEMPLO]", whatsapp: "+54 9 341 555-0202" } }, [lote.id]: {} };
const orgMeta = { derivacion: { whatsapp: "5493415550303", nombre: "Recepción [EJEMPLO]", plantilla: "aviso_corredor_visita", idioma: "es_AR" } };

const noCriteria: SearchCriteria = { operation: null, propertyTypes: [], zones: [], priceMin: null, priceMax: null, currency: null, bedroomsMin: null };

// Conversación y marca, en memoria.
const t0 = new Date("2026-12-09T19:02:00Z");
const at = (min: number) => new Date(t0.getTime() + min * 60_000);
const historial: HistoryLine[] = [];
const conversationMetadata: { derivaciones?: Record<string, Derivation> } = {};
const shownIds: string[] = [];
const say = (de: HistoryLine["de"], texto: string, min: number) => {
  historial.push({ de, texto, at: at(min) });
  console.log(`\n[${de.toUpperCase()}]\n${texto}`);
};
const lastBotMessage = () => [...historial].reverse().find((m) => m.de !== "contacto")?.texto ?? null;

console.log("═══ Simulación: anuncio → ficha → visita → corredor ═══");

// ── Turno 1: llega por un anuncio y pregunta el precio ──
const q1 = "Hola! Vi el anuncio de la casa en Cadaqués, en Funes Hills. ¿Qué precio tiene?";
say("contacto", q1, 0);
const r1 = retrieve({ text: q1, catalog, criteria: noCriteria, shownIds });
assert.equal(r1.mode, "referencia", "identifica la propiedad por la descripción del anuncio");
assert.equal(r1.offered.length, 1);
assert.equal(r1.offered[0].property.id, casa.id);
// [SIMULADO] lo que escribiría el modelo (sin datos: la ficha la arma el código).
const modelText1 = "¡Hola! Sí, sigue disponible. Te paso la ficha:";
const selected1 = r1.offered.map((o) => o.property);
const derived1 = new Set(derivedPropertyIds(conversationMetadata));
const offer1 = shouldOfferVisit({ selected: selected1, derived: derived1, visitRequested: false, replyText: modelText1, previousBotMessages: [] });
const reply1 = withVisitOffer([modelText1, renderCards(selected1, "whatsapp")].join("\n\n"), offer1);
say("asistente", reply1, 1);
shownIds.push(casa.id);
assert.ok(reply1.includes(casa.sourceUrl!), "1) manda el link");
assert.ok(reply1.includes("USD 399.000"), "1) manda el precio");
assert.ok(reply1.includes("Funes Hills, Funes"), "1) manda la ubicación");
assert.ok(reply1.includes("2 dormitorios"), "1) manda los dormitorios");
assert.ok(reply1.trim().endsWith(VISIT_OFFER), "2) ofrece la visita");
// Si pregunta otra cosa y la ficha vuelve a salir, la oferta no se repite.
assert.equal(
  shouldOfferVisit({ selected: selected1, derived: derived1, visitRequested: false, replyText: "No figura que tenga pileta propia. Te paso la ficha:", previousBotMessages: [reply1] }),
  false,
  "2) la oferta sale una sola vez por propiedad",
);

// ── Turno 2: dice que sí ──
const q2 = "Sí, dale!";
say("contacto", q2, 3);
const r2 = retrieve({ text: q2, catalog, criteria: noCriteria, shownIds });
const accepted = visitAcceptance({ text: q2, lastBotMessage: lastBotMessage(), offered: r2.offered.map((o) => o.property), derived: new Set(derivedPropertyIds(conversationMetadata)) });
assert.ok(accepted, "3) reconoce el sí a la visita");
assert.equal(accepted.property.id, casa.id);
assert.equal(accepted.reply, HANDOFF_CONFIRMATION, "3) contesta que un agente lo contacta");
say("asistente", accepted.reply, 3);

// ── Aviso al corredor ──
const broker = resolveBroker(propertyMeta[casa.id], orgMeta);
assert.ok(broker && broker.origen === "propiedad" && broker.whatsapp === "5493415550202", "corredor de la propiedad");
const fallback = resolveBroker(propertyMeta[lote.id], orgMeta);
assert.ok(fallback && fallback.origen === "inmobiliaria" && fallback.whatsapp === "5493415550303", "respaldo de la inmobiliaria");

const summary = buildSummary({ operacion: "venta", tipos: ["casa"], zonas: ["Funes Hills"], presupuestoMax: null, moneda: null, dormitorios: null, consulta: q1 });
const input = {
  contacto: { nombre: "Lucía Gómez [EJEMPLO]", celular: "5493415550101", canal: "whatsapp", usuario: null },
  propiedad: { codigo: casa.externalId, titulo: casa.title, link: casa.sourceUrl },
  resumen: summary,
  historial,
};
const parts = buildBrokerMessage(input);
console.log(`\n═══ Mensaje al WhatsApp del corredor (+${broker.whatsapp}), con la ventana de 24 h abierta ═══\n${parts.join("\n— parte siguiente —\n")}`);
const full = parts.join("\n");
for (const must of ["Lucía Gómez [EJEMPLO]", "+5493415550101", "código 7289135", casa.sourceUrl!, "Busca comprar", q1, HANDOFF_CONFIRMATION, VISIT_OFFER]) {
  assert.ok(full.includes(must), `3) el aviso incluye: ${must}`);
}

const params = brokerTemplateParams(input);
assert.ok(params.every((p) => !/[\n\t]/.test(p) && !/ {5,}/.test(p)), "variables de plantilla en una línea");
console.log(`\n═══ Fuera de las 24 h: plantilla «${BROKER_TEMPLATE.name}» (${BROKER_TEMPLATE.category}, ${BROKER_TEMPLATE.language}) ═══\n${renderBrokerTemplate(params)}\n${BROKER_TEMPLATE.footer}\n[ ${BROKER_TEMPLATE.quickReply} ]`);

// ── Marca de derivación (la misma forma que escribe broker-notify.ts) ──
conversationMetadata.derivaciones = {
  [casa.id]: { propertyId: casa.id, codigo: casa.externalId, whatsapp: broker.whatsapp, nombre: broker.nombre, origen: broker.origen, estado: "enviado", resumen: summary, at: at(3).toISOString(), messageId: "[EJEMPLO]", error: null },
};
assert.deepEqual(derivedPropertyIds(conversationMetadata), [casa.id], "4) la conversación queda marcada como derivada");
console.log(`\n═══ conversations.metadata ═══\n${JSON.stringify(conversationMetadata, null, 2)}`);

// ── Después: no insiste con esa visita ──
const derived = new Set(derivedPropertyIds(conversationMetadata));
const again = shouldOfferVisit({ selected: [casa], derived, visitRequested: false, replyText: "Te paso de nuevo la ficha:", previousBotMessages: [] });
assert.equal(again, false, "5) no vuelve a ofrecer la visita derivada");
const twice = visitAcceptance({ text: "Sí", lastBotMessage: reply1, offered: [casa], derived });
assert.ok(twice && twice.already && twice.reply === HANDOFF_ALREADY, "5) un segundo «sí» no deriva otra vez");

// ── Lo que no es un sí ──
for (const no of ["No, por ahora no", "Bueno, ¿aceptan permuta?", "Sí, pero primero quiero saber las expensas", "Más adelante"]) {
  assert.equal(visitAcceptance({ text: no, lastBotMessage: reply1, offered: [casa], derived: new Set() }), null, `no es un sí: ${no}`);
}
// Sin oferta previa, un «sí» no es aceptar una visita.
assert.equal(visitAcceptance({ text: "Sí", lastBotMessage: "¿Buscás comprar o alquilar?", offered: [casa], derived: new Set() }), null);

console.log("\nOK: ficha con link, precio, ubicación y dormitorios · oferta de visita · «sí» → agente lo contacta · aviso al corredor con historial · conversación marcada.");
