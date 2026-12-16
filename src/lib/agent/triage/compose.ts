import type { Channel } from "@/db/schema";
import { aiDecide, readChoice, readNoul, readScore } from "@/lib/ai/decisions";
import { resolveModel } from "@/lib/ai/openrouter";
import { reportIncident } from "@/lib/incidents/report";
import type { ResolvedAgentConfig } from "../config";
import { FIRST_REPLY_ROUTES, pickFirstStep } from "../first-replies";
import { buildSummary, handoffReply, mentionsProperty, offerFor, shouldOfferVisit, visitAcceptance, withVisitOffer } from "./broker-handoff";
import { eq, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { organizations } from "@/db/schema";
import {
  detectOperation,
  draftNeighborTable,
  extractAmounts,
  findReferencedProperties,
  loadOfferableCatalog,
  loadUnavailableCatalog,
  normalize,
  type CatalogProperty,
} from "./catalog-search";
import {
  detectAdjustments,
  hasRelativeAdjustment,
  isGoBack,
  isSeeMore,
  isZoneChange,
  isSimilarReply,
  looksLikeReference,
  planSimilar,
  readSimilarSettings,
  type SimilarTrigger,
} from "./similar";
import { buildTriageContext, stateForDecision, type TriageContext } from "./context";
import { extractProfileFields, type ExtractedFields } from "./extract";
import { generateReply, type GeneratedReply } from "./generate";
import { checkReply, correctionPrompt, type Violation } from "./guard";
import { renderCards } from "./listing-cards";
import {
  INTENTS,
  TAG_QUESTIONS,
  TRIAGE_QUESTIONS,
  URGENCIES,
  urgencyFor,
  type Intent,
  type Urgency,
} from "./questions";
import { buildCriteria, mentionsSomethingNew, retrieve, type ProfileSnapshot, type Retrieval } from "./retrieval";
import { routeFor, type Route, type RoutingPolicy, type RoutingResult } from "./routes";
import { applyTags, markPropertyInterest, readTagDecisions } from "./tags";
import { recomputeScores } from "@/lib/scoring/store";

/**
 * Compone la respuesta a un mensaje entrante. NO la envía.
 *
 * Está separado del envío a propósito: así la evaluación corre conversaciones completas contra
 * los modelos y el catálogo reales sin mandar un solo WhatsApp. Lo que decide qué se contesta
 * vive acá; `run.ts` solo pone los interruptores, reclama el mensaje y manda.
 *
 * Pasos:
 *   1. Jev clasifica (intención + etiquetas) en una sola llamada.
 *   2. La tabla de rutas decide el flujo. El modelo nunca elige la ruta.
 *   3. Se actualiza el perfil del contacto y se BUSCA EN EL CATÁLOGO.
 *   4. GPT redacta sobre las propiedades reales, y elige cuáles mostrar por clave.
 *   5. El validador revisa el texto. Si inventó algo, se reintenta una vez con la corrección;
 *      si vuelve a fallar, sale una respuesta armada por código, sin modelo.
 *   6. Las fichas se agregan desde la base.
 */

export const DEFAULT_DECISION_MODEL = () => process.env.OPENROUTER_DECISION_MODEL || "typesafe/jev-1.13";

// Si no hay un modelo de respaldo configurado, se usa uno distinto del principal: un error del
// proveedor de un modelo no debería tumbar la conversación.
const FALLBACK_MODEL = "openai/gpt-4o-mini";

export type Disposition =
  /** Hay una respuesta para mandar. */
  | "responder"
  /** La tiene que seguir una persona. Puede traer un acuse para mandar antes de pausar. */
  | "derivar"
  /** Spam: no se contesta ni se deriva. */
  | "descartar"
  /** No se pudo ni clasificar. */
  | "error";

export type ComposeResult = {
  disposition: Disposition;
  /** Texto final a enviar (redacción + fichas), o null si no hay nada que mandar. */
  text: string | null;
  /** Propiedades PROPIAS mostradas: se registran en la oportunidad. */
  shownPropertyIds: string[];
  /** Publicaciones de la red mostradas (ids de network_property_listings). No van a la oportunidad: son de otra inmobiliaria. */
  shownNetworkListingIds: string[];
  classification: {
    intent: Intent;
    intentConfidence: number;
    intentProbabilities: Record<string, number>;
    containsVisitRequest: number;
    /** Probabilidad de que esté haciendo una oferta o pidiendo rebaja. */
    makesOffer: number;
    requiresHuman: number;
    urgency: Urgency;
    decisionModel: string;
    decisionId: string | null;
  } | null;
  routing: RoutingResult | null;
  retrieval: Retrieval | null;
  reply: GeneratedReply | null;
  replyModel: string | null;
  handoffReason: string | null;
  /** Lo que el validador encontró en el último intento. Vacío = la respuesta pasó limpia. */
  violations: Violation[];
  /**
   * El bot contesta y SIGUE activo, pero hay algo que tiene que hacer una persona (conseguir fotos
   * que no están cargadas, confirmar un dato). Distinto de derivar: derivar pausa el bot.
   */
  notifyTeam: boolean;
  /**
   * Pidió visitar UNA propiedad concreta: se registra como visita "solicitada" en el CRM (sin
   * fecha: el bot no puede confirmarla). Null si no pidió visita o no está claro cuál propiedad.
   */
  visitRequest: { propertyId: string; note: string } | null;
  /**
   * La visita se le deriva al corredor a cargo (lo hace `run.ts` después de enviar, solo en automático). Null si
   * no hay una propiedad clara o si esa visita ya se derivó en esta conversación. Si la propiedad es de la red,
   * `propertyId` es el id de la publicación y el aviso va a la inmobiliaria dueña.
   */
  brokerHandoff: { propertyId: string; summary: string; quiere: string } | null;
  /**
   * Cómo salió la respuesta: del modelo, del modelo tras corregirse, armada por código o, en «derivacion», el
   * texto fijo que contesta al «sí» de la oferta de visita (verdadero por construcción: sale sin revisión).
   */
  source: "modelo" | "modelo_corregido" | "modelo_respaldo" | "determinista" | "derivacion" | "parecidas" | null;
  /** Paso del guion de primeras respuestas que guió esta respuesta (empieza en 1), o null. */
  firstReply: { step: number; total: number } | null;
  error: string | null;
};

type Input = {
  organizationId: string;
  conversationId: string;
  channel: Channel;
  contactId: string | null;
  text: string;
  config: ResolvedAgentConfig;
  policy: RoutingPolicy;
  /** Para agrupar llamadas en la observabilidad de OpenRouter. */
  sessionId?: string;
  requestRef?: Record<string, unknown>;
  /** Catálogo ya cargado (la evaluación lo reutiliza entre turnos). */
  catalog?: CatalogProperty[];
};

// ─── Respuestas armadas por código ──────────────────────────────────────────
// Se usan cuando el modelo no está o insiste en inventar. Todo lo que dicen es verdad por
// construcción: si hablan de propiedades, son las que salieron de la base.

const ownIds = (offered: { property: CatalogProperty }[]) => offered.filter((o) => !o.property.network).map((o) => o.property.id);
const networkIds = (offered: { property: CatalogProperty }[]) => offered.filter((o) => o.property.network).map((o) => o.property.id);

function deterministicReply(retrieval: Retrieval, channel: Channel, handoff: boolean): string {
  if (handoff) return "Recibimos tu mensaje. En breve te responde una persona del equipo.";

  if (retrieval.offered.length) {
    // Cada frase dice solo lo que es cierto en ese modo. "Coincide con lo que buscás" es solo para
    // una búsqueda con resultados exactos, no para una propiedad que se venía mirando.
    const intro =
      retrieval.mode === "referencia" || retrieval.mode === "conversacion"
        ? "Te paso los datos de la propiedad:"
        : retrieval.offered.every((o) => o.alternativa)
          ? "No tengo exactamente lo que buscás, pero te paso lo más parecido que tengo:"
          : "Te paso lo que tengo que coincide con lo que buscás:";
    return `${intro}\n\n${renderCards(retrieval.offered.map((o) => o.property), channel)}`;
  }

  if (retrieval.mode === "busqueda") {
    return "Por ahora no tengo propiedades disponibles que coincidan con lo que buscás. Si querés, le paso tu consulta a un asesor para que te avise cuando entre algo.";
  }

  return "¡Hola! ¿Qué estás buscando? Contame si es para comprar o alquilar, en qué zona y más o menos qué presupuesto manejás.";
}

// ─── Lo que el cliente ya dijo: el modelo no lo vuelve a preguntar ──────────

function knownFacts(ctx: TriageContext, retrieval: Retrieval) {
  const c = retrieval.criteria;
  const facts: Record<string, unknown> = {};
  if (c.operation) facts.operacion = c.operation;
  if (c.propertyTypes.length) facts.tipo = c.propertyTypes;
  if (c.zones.length) facts.zonas = c.zones;
  if (c.priceMax !== null) facts.presupuesto_hasta = c.priceMax;
  if (c.priceMin !== null) facts.presupuesto_desde = c.priceMin;
  if (c.currency) facts.moneda = c.currency;
  if (c.bedroomsMin !== null) facts.dormitorios_minimo = c.bedroomsMin;
  if (ctx.contactoNombre) facts.nombre = ctx.contactoNombre;
  return facts;
}

// Montos que se pueden nombrar: precios de lo ofrecido, presupuesto del perfil y cualquier monto
// que el cliente haya escrito en la conversación (repetirle "$60.000" no es inventar).
function allowedAmountsFor(ctx: TriageContext, retrieval: Retrieval): number[] {
  const out = new Set<number>();
  for (const o of retrieval.offered) if (o.property.price !== null) out.add(o.property.price);
  if (retrieval.criteria.priceMax !== null) out.add(retrieval.criteria.priceMax);
  if (retrieval.criteria.priceMin !== null) out.add(retrieval.criteria.priceMin);
  for (const m of ctx.historial) if (m.de === "contacto") for (const a of extractAmounts(m.texto)) out.add(a);
  for (const a of extractAmounts(ctx.mensajeEntrante)) out.add(a);
  return [...out];
}

function profileFrom(ctx: TriageContext): ProfileSnapshot | null {
  const q = ctx.queBusca;
  if (!q) return null;
  return {
    operation: q.operacion,
    propertyTypes: q.tipos ?? [],
    zones: q.zonas,
    priceMin: q.presupuestoMin === null ? null : Number(q.presupuestoMin),
    priceMax: q.presupuestoMax === null ? null : Number(q.presupuestoMax),
    // Solo si el cliente la dijo: la columna tiene default USD, que no es un dato del cliente.
    currency: q.monedaExplicita ? q.moneda : null,
    bedroomsMin: q.dormitoriosMin,
  };
}

export async function composeReply(input: Input): Promise<ComposeResult> {
  const { organizationId, conversationId, channel, contactId, text, config, policy } = input;

  const empty: ComposeResult = {
    disposition: "error",
    text: null,
    shownPropertyIds: [],
    shownNetworkListingIds: [],
    classification: null,
    routing: null,
    retrieval: null,
    reply: null,
    replyModel: null,
    handoffReason: null,
    violations: [],
    notifyTeam: false,
    visitRequest: null,
    brokerHandoff: null,
    source: null,
    firstReply: null,
    error: null,
  };

  const [ctx, catalog] = await Promise.all([
    buildTriageContext({ organizationId, conversationId, channel, contactId, incomingText: text }),
    input.catalog ? Promise.resolve(input.catalog) : loadOfferableCatalog(organizationId, { network: config.tools.includes("buscar_en_red") }),
  ]);

  // ── 1. Jev clasifica ──
  const configured = await resolveModel(organizationId, "calificacion", DEFAULT_DECISION_MODEL());
  const decisionModel = config.decisionModel?.trim() || configured.model;

  const decided = await aiDecide({
    organizationId,
    fn: "calificacion",
    model: decisionModel,
    state: stateForDecision(ctx),
    questions: { ...TRIAGE_QUESTIONS, ...TAG_QUESTIONS },
    sessionId: input.sessionId,
    requestRef: input.requestRef,
  });

  if (!decided.success) {
    await reportIncident({
      organizationId,
      module: "agente",
      key: `jev:${decisionModel}`,
      message: `No se pudo clasificar el mensaje con ${decisionModel}`,
      detail: decided.error,
      context: { channel },
    });
    return { ...empty, error: decided.error };
  }

  const answers = decided.data.answers;
  const intentAnswer = readChoice(answers.intent, INTENTS);
  if (!intentAnswer) {
    return {
      ...empty,
      disposition: "derivar",
      text: deterministicReply({ mode: "ninguna", offered: [], totalExact: 0, totalAlternatives: 0, criteria: emptyCriteria(), currencyUsed: null }, channel, true),
      handoffReason: "No se pudo leer una intención válida de la clasificación",
      source: "determinista",
    };
  }

  const classification = {
    intent: intentAnswer.choice as Intent,
    intentConfidence: intentAnswer.confidence,
    intentProbabilities: intentAnswer.probabilities,
    containsVisitRequest: readNoul(answers.contains_visit_request) ?? 0,
    makesOffer: readNoul(answers.hace_oferta) ?? 0,
    // Sin dato, se asume que SÍ necesita una persona: ante la duda, no se contesta solo.
    requiresHuman: readNoul(answers.requires_human) ?? 1,
    // Derivada en código a partir de la intención y del plazo: ya no es una pregunta a Jev.
    urgency: urgencyFor(
      intentAnswer.choice as Intent,
      readScore(answers.urgencia, URGENCIES.length) ? URGENCIES[readScore(answers.urgencia, URGENCIES.length)!.level] : null,
      (readNoul(answers.contains_visit_request) ?? 0) >= 0.6,
    ),
    decisionModel: decided.data.model,
    decisionId: decided.data.id ?? null,
  };

  // ── 2. Ruta ──
  const routing = routeFor(
    {
      intent: classification.intent,
      intentConfidence: classification.intentConfidence,
      intentProbabilities: classification.intentProbabilities,
      containsVisitRequest: classification.containsVisitRequest,
      requiresHuman: classification.requiresHuman,
      urgency: classification.urgency,
    },
    policy,
  );

  if (routing.route === "spam") {
    return { ...empty, disposition: "descartar", classification, routing };
  }

  // ── 3. Perfil y búsqueda en el catálogo ──
  const replyModel = await resolveModel(organizationId, "conversacional", config.model);
  const tagDecisions = readTagDecisions(answers);

  let extracted: ExtractedFields = {};
  if (!routing.handoff) {
    const extractModel = await resolveModel(organizationId, "extraccion", replyModel.model);
    const res = await extractProfileFields({
      ctx,
      model: extractModel.model,
      provider: extractModel.provider,
      params: extractModel.params,
    });
    if (res.success) extracted = res.fields;
  }

  // Último mensaje del bot: para no repetirlo textual, para saber si le ofrecimos una visita y si venía de parecidas.
  // Llega recortado a 700 caracteres: alcanza para «NN % parecida» y los títulos, no para la pregunta del final.
  const lastBotMessage = [...ctx.historial].reverse().find((m) => m.de === "inmobiliaria")?.texto ?? null;
  // Búsqueda de parecidas en curso: solo si el último mensaje del bot fue de parecidas.
  const activeSimilar = ctx.parecidas && isSimilarReply(lastBotMessage) ? ctx.parecidas : null;
  // Última propiedad mostrada, base de un ajuste cuando no hay parecidas en curso.
  const lastShown = (lastBotMessage ? catalog.find((p) => mentionsProperty(lastBotMessage, p)) : undefined) ?? null;

  // Ajustes relativos («con un dormitorio más», «más barato», «en otra zona»): el extractor los lee como datos
  // absolutos (dormitorios: 1) y quedarían en el perfil para siempre. Esos campos se descartan en este turno, solo si
  // el ajuste se puede aplicar (hay algo mostrado de dónde partir): «algo más barato, hasta 80 mil» de entrada es un dato.
  const adjustments = routing.handoff ? [] : detectAdjustments(text, catalog);
  if (hasRelativeAdjustment(adjustments) && (activeSimilar || lastShown || ctx.propiedadesDeInteres.length)) {
    const kinds = new Set(adjustments.map((a) => a.kind));
    extracted = {
      ...extracted,
      ...(kinds.has("dormitorios") ? { dormitorios: undefined, ambientes: undefined } : {}),
      ...(kinds.has("mas_barato") ? { presupuesto_min: undefined, presupuesto_max: undefined } : {}),
      ...(kinds.has("mas_grande") ? { superficie_min: undefined } : {}),
      ...(kinds.has("otra_zona") ? { zonas: undefined } : {}),
    };
  }

  if (contactId) {
    // La operación que se GUARDA es la del último mensaje, no la que Jev deduce de toda la
    // conversación: si el cliente venía por alquiler y ahora pregunta por venta, el perfil tiene
    // que quedar en venta. Si no, el turno siguiente vuelve a arrastrar la operación vieja.
    const turnOperation = detectOperation(text) ?? intentOperation(classification.intent) ?? tagDecisions.operation;
    const tagged = await applyTags({
      organizationId,
      contactId,
      conversationId,
      decisions: { ...tagDecisions, operation: turnOperation as typeof tagDecisions.operation },
      extracted,
      messageId: (input.requestRef?.messageId as string | undefined) ?? null,
    }).catch(() => null);
    // Si el perfil cambió, se recalculan los puntajes de compatibilidad de esta conversación. Es
    // código determinista sobre el perfil ya actualizado; si falla, el contacto igual recibe respuesta.
    if (tagged?.changedCriteria.length) {
      await recomputeScores(organizationId, conversationId, {
        changedCriteria: tagged.changedCriteria,
        triggeringMessageId: (input.requestRef?.messageId as string | undefined) ?? null,
      }).catch(() => {});
    }
    if (tagDecisions.interestedInShownProperty >= 0.6 && tagDecisions.temperature) {
      await markPropertyInterest({ organizationId, contactId, temperature: tagDecisions.temperature }).catch(() => {});
    }
  }

  const criteria = buildCriteria({
    text,
    profile: profileFrom(ctx),
    catalog,
    thisTurn: {
      operation: tagDecisions.operation,
      intentOperation: intentOperation(classification.intent),
      propertyType: tagDecisions.propertyType,
      zones: extracted.zonas,
      priceMin: extracted.presupuesto_min,
      priceMax: extracted.presupuesto_max,
      currency: extracted.moneda ?? null,
      bedrooms: extracted.dormitorios ?? null,
    },
  });

  // Lo ya mostrado: lo de la oportunidad (propias) y las publicaciones de la red cuyas fichas ya salieron en el hilo
  // (no van a la oportunidad, son de otra inmobiliaria). Sin esto, «¿la puedo ver?» después de la ficha de una
  // propiedad de la red no sabría de cuál habla.
  const botTexts = ctx.historial.filter((m) => m.de === "inmobiliaria").map((m) => m.texto);
  const shownNetwork = catalog.filter((p) => p.network && botTexts.some((t) => mentionsProperty(t, p))).map((p) => p.id);
  // El anuncio por el que llegó; si después volvió por otro, ese.
  const ad = ctx.ultimoAnuncio ?? ctx.origen;
  const retrieval = retrieve({
    text,
    catalog,
    criteria,
    // Si el último mensaje fue de parecidas, esa página va primero y en su orden: «me interesa la 2» es la ficha 2.
    shownIds: [...new Set([...(activeSimilar?.ultima ?? []), ...ctx.propiedadesDeInteres.map((p) => p.id), ...shownNetwork])],
    // Si el texto no alcanza («Hola, quiero más info»), la propiedad se busca con el título y el texto del anuncio.
    adText: [ad?.title, ad?.body].filter(Boolean).join("\n") || null,
    // Volvió por otro anuncio: su propiedad va antes que lo que ya se venía hablando, hasta que se le muestre.
    adFirst: Boolean(ctx.ultimoAnuncio),
  });

  // Hay rutas donde NO se muestran propiedades del catálogo:
  //  - derivación: el acuse no vende nada;
  //  - tasación y captación: la persona habla de SU propiedad. Mostrarle una del catálogo con
  //    precio es darle una tasación implícita (pasó: "¿cuánto vale mi casa en Fisherton?" recibió
  //    una ficha de USD 185.000), y además no es su casa.
  const noListings = routing.handoff || NO_LISTING_ROUTES.includes(routing.route);

  const derived = new Set(ctx.visitasDerivadas);
  const summaryFor = (pedido?: string) =>
    buildSummary({
      pedido,
      operacion: retrieval.criteria.operation,
      tipos: retrieval.criteria.propertyTypes,
      zonas: retrieval.criteria.zones,
      presupuestoMax: retrieval.criteria.priceMax,
      moneda: retrieval.criteria.currency,
      dormitorios: retrieval.criteria.bedroomsMin,
      consulta: ctx.historial.find((m) => m.de === "contacto")?.texto ?? text,
    });

  // Derivación de una propiedad de la red a su inmobiliaria dueña: respuesta fija que la nombra (verdadera por
  // construcción, sale sin revisión) y el aviso lo manda `run.ts`. Si la ficha no salió antes en el hilo, va con ella.
  const networkHandoff = (property: CatalogProperty, why: string, quiere: string, pedido: string): ComposeResult => {
    const already = derived.has(property.id);
    const card = shownNetwork.includes(property.id) ? "" : renderCards([property], channel);
    return {
      ...empty,
      disposition: "responder",
      text: [handoffReply(property, already), card].filter(Boolean).join("\n\n"),
      shownNetworkListingIds: [property.id],
      classification,
      routing: { route: "coordinar_visita", reason: why, handoff: false },
      retrieval,
      notifyTeam: true,
      brokerHandoff: already ? null : { propertyId: property.id, summary: summaryFor(pedido), quiere },
      handoffReason: already
        ? `Volvió a pedirlo: ya está derivado a ${property.network?.ownerName}`
        : `${why}: se le pasa a ${property.network?.ownerName} (Red ${property.network?.networkName})`,
      source: "derivacion",
    };
  };

  // ── Aceptó la visita (o que lo pasemos con el agente) que le ofrecimos ──
  // Se reconoce en código, sin depender del clasificador: un «sí, dale» suelto puede salir con confianza baja
  // (ruta de aclaración) y quedar de borrador, y entonces el corredor nunca se entera. La respuesta es fija.
  // Candidatas: lo que trajo la búsqueda y lo que nombra el último mensaje del bot (una ficha de la red mostrada).
  const offeredCandidates = [
    ...retrieval.offered.map((o) => o.property),
    ...(lastBotMessage ? catalog.filter((p) => mentionsProperty(lastBotMessage, p) && !retrieval.offered.some((o) => o.property.id === p.id)) : []),
  ];
  const accepted = routing.handoff ? null : visitAcceptance({ text, lastBotMessage, offered: offeredCandidates, derived });
  if (accepted?.property.network) {
    return networkHandoff(accepted.property, "Aceptó que lo contacte la inmobiliaria que tiene la propiedad", "que lo contacten por esta propiedad (aceptó la oferta)", "Aceptó que lo contacte el agente que tiene la propiedad.");
  }
  if (accepted) {
    const { property, already } = accepted;
    return {
      ...empty,
      disposition: "responder",
      text: accepted.reply,
      shownPropertyIds: [property.id],
      classification,
      routing: { route: "coordinar_visita", reason: "Aceptó la visita que le ofrecimos", handoff: false },
      retrieval,
      notifyTeam: true,
      visitRequest: { propertyId: property.id, note: `Aceptó la visita que le ofreció el agente: «${text.slice(0, 280)}»` },
      brokerHandoff: already ? null : { propertyId: property.id, summary: summaryFor(), quiere: "visitarla" },
      handoffReason: already ? "Volvió a pedir la visita: ya está derivada al corredor" : "Aceptó la visita: se le avisa al corredor a cargo",
      source: "derivacion",
    };
  }

  // ── Pedido claro sobre UNA propiedad de la red ya identificada: visitarla o hablar con un agente ──
  // Va directo a la inmobiliaria dueña. Solo con una propiedad clara (la nombró o es de la que se venía hablando);
  // con varias, el bot pregunta cuál. Un reclamo o un tema delicado siguen yendo al equipo del bot.
  const single = retrieval.mode === "referencia" || retrieval.mode === "conversacion" ? (retrieval.offered.length === 1 ? retrieval.offered[0].property : null) : null;
  if (single?.network) {
    const asksAgent = routing.route === "derivar_humano" && classification.intent === "human_request";
    const asksVisit =
      !routing.handoff && !NO_LISTING_ROUTES.includes(routing.route) && (routing.route === "coordinar_visita" || classification.containsVisitRequest >= policy.visitThreshold);
    if (asksAgent) return networkHandoff(single, "Pidió hablar con un agente por una propiedad de la red", "hablar con un agente por esta propiedad", "Pidió hablar con un agente por esta propiedad.");
    if (asksVisit) return networkHandoff(single, "Pidió visitar una propiedad de la red", "visitarla", "Pidió visitar esta propiedad.");
  }

  // ── Parecidas: lo pedido no está (reservada, ya no está o nada coincide) o ajusta una búsqueda anterior ──
  // Respuesta armada por código: el porcentaje, lo que cambia y el link salen del cálculo, no del modelo. Una oferta
  // («¿me la dejan más barata?») no es un ajuste: sigue el flujo normal.
  if (!noListings && classification.makesOffer < 0.6) {
    const state = activeSimilar;
    const relative = hasRelativeAdjustment(adjustments) || adjustments.some((a) => a.kind === "caracteristica");
    const cardZones = (state?.ultima ?? []).map((id) => catalog.find((p) => p.id === id)?.zone ?? null);
    let trigger: SimilarTrigger | null = null;
    if (state && isGoBack(text)) trigger = { kind: "volver" };
    else if (state && isSeeMore(text, state.hayMas)) trigger = { kind: "ver_mas" };
    else if (state && (relative || isZoneChange(text, adjustments, cardZones))) trigger = { kind: "ajuste", adjustments, base: null };
    else if (relative) {
      // Sin búsqueda de parecidas en curso, la base es la última propiedad mostrada.
      const base = lastShown ?? (retrieval.mode === "conversacion" ? retrieval.offered[0]?.property : undefined);
      if (base) trigger = { kind: "ajuste", adjustments, base };
    }
    if (!trigger) {
      const ref = retrieval.mode === "referencia" && retrieval.offered.length === 1 ? retrieval.offered[0].property : null;
      if (ref?.status === "reservada") trigger = { kind: "reservada", property: ref };
      else if (retrieval.mode !== "referencia" && looksLikeReference(text)) {
        // Solo con una señal fuerte (link, código o título): «esa ya se vendió» no puede salir de una búsqueda.
        const unavailable = await loadUnavailableCatalog(organizationId, { network: config.tools.includes("buscar_en_red") }).catch(() => []);
        const gone = findReferencedProperties(text, unavailable);
        if (gone.length === 1 && (gone[0].score >= 100 || gone[0].signals.includes("titulo"))) trigger = { kind: "no_disponible", property: gone[0].property };
      }
      if (
        !trigger &&
        retrieval.mode === "busqueda" &&
        retrieval.totalExact === 0 &&
        (SEARCH_ROUTES.includes(routing.route) || mentionsSomethingNew(text, catalog))
      ) {
        trigger = { kind: "sin_coincidencia" };
      }
    }

    if (trigger) {
      const [org] = await getDb().select({ name: organizations.name, metadata: organizations.metadata }).from(organizations).where(eq(organizations.id, organizationId));
      const settings = readSimilarSettings(org?.metadata);
      const plan = planSimilar({
        trigger,
        state,
        criteria,
        catalog,
        settings,
        neighbors: settings.neighbors ?? draftNeighborTable(catalog),
        shownIds: [...ctx.propiedadesDeInteres.map((p) => p.id), ...shownNetwork],
        channel,
        ownName: org?.name ?? null,
      });
      if (plan) {
        // Estado de la búsqueda para «ver más» y los ajustes. Merge de primer nivel: no pisa atribución ni derivaciones.
        await getDb()
          .execute(
            sql`update conversations set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('parecidas', ${JSON.stringify(plan.state)}::jsonb)
                where id = ${conversationId} and organization_id = ${organizationId}`,
          )
          .catch(() => {});
        // Otros tipos de la misma operación van sin porcentaje; las parecidas, con el suyo.
        const offered = plan.offered
          ? plan.offered.map((property, i) => ({ ref: `P${i + 1}`, property, alternativa: true, motivo: ["misma operación, otro tipo"] }))
          : plan.page.map((h, i) => ({ ref: `P${i + 1}`, property: h.property, alternativa: true, motivo: [`${h.percent} % parecida`] }));
        return {
          ...empty,
          disposition: "responder",
          text: plan.text,
          shownPropertyIds: ownIds(offered),
          shownNetworkListingIds: networkIds(offered),
          classification,
          routing,
          retrieval: { ...retrieval, offered },
          handoffReason: null,
          source: "parecidas",
        };
      }
    }
  }

  const offeredForTurn = noListings ? { ...retrieval, offered: [], totalExact: 0, totalAlternatives: 0 } : retrieval;
  // Oferta o pedido de rebaja: lo decide Jev (pregunta tipada), no el texto del modelo.
  const makesOffer = !routing.handoff && classification.makesOffer >= 0.6;
  const known: Record<string, unknown> = {
    ...knownFacts(ctx, retrieval),
    ...(makesOffer ? { hizo_una_oferta: true } : {}),
    // La visita de alguna propiedad ofrecida ya se le pasó al corredor: no se vuelve a ofrecer ni a pedir horarios.
    ...(offeredForTurn.offered.some((o) => derived.has(o.property.id)) ? { visita_ya_derivada_al_agente: true } : {}),
  };
  const allowedAmounts = allowedAmountsFor(ctx, offeredForTurn);
  const allowedAreas = offeredForTurn.offered
    .flatMap((o) => [o.property.areaM2, o.property.areaCoveredM2])
    .filter((n): n is number => n !== null);
  const media = {
    fotos: offeredForTurn.offered.some((o) => Boolean(o.property.coverUrl || o.property.galleryUrls.length || o.property.sourceUrl)),
    video: offeredForTurn.offered.some((o) => Boolean(o.property.videoUrl)),
    tour: offeredForTurn.offered.some((o) => Boolean(o.property.tour360Url)),
  };

  const validRefs = new Set(offeredForTurn.offered.map((o) => o.ref));

  // Si ESTA respuesta va a llevar fichas: las que eligió el modelo, o la propiedad que el cliente
  // nombró (esa va siempre). Con fichas adjuntas, "¿querés que te la mande?" no tiene sentido.
  const willAttach = (r: GeneratedReply) =>
    !noListings && (r.mostrar.some((ref) => validRefs.has(ref)) || (retrieval.mode === "referencia" && offeredForTurn.offered.length > 0));

  const check = (r: GeneratedReply) =>
    checkReply({
      text: r.reply_text,
      allowedAmounts,
      allowedAreas,
      offeredCount: offeredForTurn.offered.length,
      alternativesCount: offeredForTurn.totalAlternatives,
      media,
      attaching: willAttach(r),
      lastBotMessage,
    });

  // Guion de primeras respuestas: solo en las rutas comerciales y nunca en una derivación.
  const firstStep =
    !routing.handoff && (FIRST_REPLY_ROUTES as readonly string[]).includes(routing.route)
      ? pickFirstStep(config.firstReplies, {
          botReplies: ctx.salientes.delBot,
          otherOutbound: ctx.salientes.deOtros,
          origin: ctx.origen,
        })
      : null;

  const genArgs = {
    ctx,
    retrieval: offeredForTurn,
    route: routing.route,
    intent: classification.intent,
    urgency: classification.urgency,
    handoff: routing.handoff,
    orgPrompt: config.systemPrompt,
    known,
    firstStep,
  };

  // ── 4. Redacción, con respaldo si el modelo falla ──
  let replyModelUsed = replyModel.model;
  let source: ComposeResult["source"] = "modelo";
  let generated = await generateReply({ ...genArgs, model: replyModel.model, provider: replyModel.provider, params: replyModel.params });

  if (!generated.success) {
    // Un error del proveedor (un 400, un timeout) NO puede dejar al cliente sin respuesta. Antes
    // pasaba: 25 minutos de silencio sin que nadie se enterara.
    const fallback = await resolveModel(organizationId, "fallback", FALLBACK_MODEL);
    const alt = fallback.model === replyModel.model ? FALLBACK_MODEL : fallback.model;
    await reportIncident({
      organizationId,
      module: "agente",
      key: `redaccion:${replyModel.model}`,
      message: `El modelo de redacción ${replyModel.model} falló; se usó ${alt} de respaldo`,
      detail: generated.error,
      severity: "advertencia",
      context: { channel, route: routing.route },
    });
    generated = await generateReply({ ...genArgs, model: alt, provider: fallback.provider, params: fallback.params });
    replyModelUsed = alt;
    source = "modelo_respaldo";
  }

  // Si fallaron los dos modelos: respuesta armada por código. Nunca silencio.
  if (!generated.success) {
    await reportIncident({
      organizationId,
      module: "agente",
      key: "redaccion:sin_modelo",
      message: "Ningún modelo pudo redactar la respuesta; se mandó una armada por el sistema",
      detail: generated.error,
      context: { channel, route: routing.route },
    });
    const det = deterministicReply(offeredForTurn, channel, routing.handoff);
    return {
      ...empty,
      disposition: routing.handoff ? "derivar" : "responder",
      text: det,
      shownPropertyIds: routing.handoff ? [] : ownIds(offeredForTurn.offered),
      shownNetworkListingIds: routing.handoff ? [] : networkIds(offeredForTurn.offered),
      classification,
      routing,
      retrieval,
      replyModel: replyModelUsed,
      handoffReason: routing.handoff ? routing.reason : null,
      source: "determinista",
      error: generated.error,
    };
  }

  let reply = generated.reply;

  // ── 5. Validación ──
  let violations = check(reply);
  if (violations.length) {
    const retry = await generateReply({
      ...genArgs,
      model: replyModelUsed,
      provider: replyModel.provider,
      params: replyModel.params,
      correction: { previous: JSON.stringify(reply), instruction: correctionPrompt(violations) },
    });
    if (retry.success) {
      const second = check(retry.reply);
      if (!second.length) {
        reply = retry.reply;
        violations = [];
        source = "modelo_corregido";
      } else {
        violations = second;
      }
    }
  }

  // Sigue inventando después de corregirse: no se manda. Sale la respuesta armada por código.
  if (violations.length) {
    await reportIncident({
      organizationId,
      module: "agente",
      key: `validacion:${violations[0].code}`,
      message: `El agente intentó mandar datos no verificados (${violations.map((v) => v.code).join(", ")}); se reemplazó por una respuesta del sistema`,
      detail: violations.map((v) => v.detail).join(" | "),
      severity: "advertencia",
      context: { channel, route: routing.route },
    });
    const det = deterministicReply(offeredForTurn, channel, routing.handoff);
    return {
      ...empty,
      disposition: routing.handoff ? "derivar" : "responder",
      text: det,
      shownPropertyIds: routing.handoff ? [] : ownIds(offeredForTurn.offered),
      shownNetworkListingIds: routing.handoff ? [] : networkIds(offeredForTurn.offered),
      classification,
      routing,
      retrieval,
      reply,
      replyModel: replyModelUsed,
      handoffReason: routing.handoff ? routing.reason : null,
      violations,
      source: "determinista",
    };
  }

  // ── 6. Fichas ──
  // Solo se adjunta lo que la búsqueda ofreció: una clave inventada no tiene propiedad detrás.
  const byRef = new Map(offeredForTurn.offered.map((o) => [o.ref, o]));
  let selected = reply.mostrar.map((ref) => byRef.get(ref)).filter((o): o is NonNullable<typeof o> => Boolean(o));

  // Si el cliente nombró una propiedad puntual, su ficha va siempre: preguntó por ESA.
  // (Salvo en las rutas sin fichas: ahí offeredForTurn ya viene vacío.)
  if (retrieval.mode === "referencia" && !noListings && !selected.length) {
    selected = offeredForTurn.offered;
  }

  const cards = noListings ? "" : renderCards(selected.map((o) => o.property), channel);

  // Solo las rutas de derivación (reclamo, pide una persona, tema delicado) pausan el bot. Si el
  // modelo pidió ayuda del equipo en una consulta comercial, se contesta igual y se avisa: antes,
  // un "no hay stock" apagaba el bot y el "¿y en venta?" siguiente quedaba sin respuesta.
  const mustHandoff = routing.handoff;

  // Avisar al equipo NO depende de que el modelo se acuerde de completar handoff_reason:
  //  - si el texto PROMETE algo que hace una persona ("lo consulto con el equipo", "paso tu oferta
  //    al asesor"), esa promesa tiene que ser verdad, así que el aviso sale sí o sí;
  //  - un pedido de visita, una tasación o un propietario que quiere vender son leads calientes que
  //    siempre necesitan a alguien del equipo.
  const promisesTeam = PROMISES_TEAM.test(normalize(reply.reply_text));
  const notifyTeam =
    !routing.handoff &&
    (Boolean(reply.handoff_reason) ||
      promisesTeam ||
      makesOffer ||
      HOT_ROUTES.includes(routing.route) ||
      classification.containsVisitRequest >= policy.visitThreshold);
  // Visita: solo si pidió verla y hay UNA propiedad clara en la conversación. Con varias o ninguna
  // no se adivina: el bot pregunta cuál (así lo pide la ruta) y la visita se registra después.
  const visitRequested =
    !routing.handoff && (routing.route === "coordinar_visita" || classification.containsVisitRequest >= policy.visitThreshold);
  const visitRequest =
    visitRequested && offeredForTurn.offered.length === 1 && !offeredForTurn.offered[0].property.network
      ? { propertyId: offeredForTurn.offered[0].property.id, note: `Lo que pidió el cliente: «${text.slice(0, 280)}»` }
      : null;
  // Pidió la visita por su cuenta («quiero verla»): también va al corredor, salvo que ya se le haya pasado.
  const brokerHandoff = visitRequest && !derived.has(visitRequest.propertyId) ? { propertyId: visitRequest.propertyId, summary: summaryFor(), quiere: "visitarla" } : null;

  // Con la ficha de UNA propiedad, el mensaje termina con la oferta (visita si es propia, «¿te paso con el agente que
  // la tiene?» si es de la red): la agrega el código, así el «sí» siguiente se reconoce sin depender del modelo. No se
  // ofrece si ya está derivada, si ya la está pidiendo o si el texto ya habla de visitas. Si dijo que le interesa la
  // propiedad de la que se venía hablando, se ofrece aunque esta respuesta no lleve la ficha.
  const interested = tagDecisions.interestedInShownProperty >= 0.6 && offeredForTurn.offered.length === 1;
  const offerTarget = selected.length ? selected : interested ? offeredForTurn.offered : [];
  const offerVisit = shouldOfferVisit({
    selected: offerTarget.map((o) => o.property),
    derived,
    visitRequested,
    replyText: reply.reply_text,
    previousBotMessages: botTexts,
  });
  const finalText = withVisitOffer([reply.reply_text, cards].filter((part) => part && part.trim()).join("\n\n"), offerVisit && offerFor(offerTarget[0].property));
  // Una propiedad de la red no se registra como visita propia: se avisa con quién hay que coordinar.
  const networkVisit =
    visitRequested && offeredForTurn.offered.length === 1 ? offeredForTurn.offered[0].property.network ?? null : null;

  const teamReason =
    // La oferta primero: es lo que más plata mueve y lo único que el bot no puede decidir.
    (makesOffer ? `Hizo una oferta: «${text.slice(0, 200)}». La decide el propietario.` : null) ??
    reply.handoff_reason ??
    (routing.route === "coordinar_visita" || classification.containsVisitRequest >= policy.visitThreshold
      ? networkVisit
        ? `Pidió visitar una propiedad de la red (la tiene ${networkVisit.ownerName}): hay que coordinar con esa inmobiliaria`
        : "Pidió visitar una propiedad: hay que coordinar día y hora"
      : routing.route === "tasacion"
        ? "Pidió una tasación"
        : routing.route === "captacion_propietario"
          ? "Un propietario quiere ofrecer su propiedad"
          : promisesTeam
            ? "El agente le dijo al cliente que lo consultaba con el equipo"
            : null);

  return {
    disposition: mustHandoff ? "derivar" : finalText ? "responder" : "derivar",
    notifyTeam,
    visitRequest,
    brokerHandoff,
    text: finalText || null,
    shownPropertyIds: mustHandoff ? [] : ownIds(selected),
    shownNetworkListingIds: mustHandoff ? [] : networkIds(selected),
    classification,
    routing,
    retrieval,
    reply,
    replyModel: replyModelUsed,
    handoffReason: mustHandoff
      ? (reply.handoff_reason ?? routing.reason)
      : notifyTeam
        ? teamReason
        : finalText
          ? null
          : "El modelo no produjo texto",
    violations: [],
    source,
    firstReply: firstStep ? { step: firstStep.index + 1, total: firstStep.total } : null,
    error: null,
  };
}

/**
 * La operación que implica la intención del ÚLTIMO mensaje.
 * `buy`/`rent` son exactamente venta/alquiler, y el intent se calcula sobre el último mensaje,
 * así que es la señal más fresca para saber qué buscar. El resto de las intenciones no dicen nada
 * de la operación (una consulta por una propiedad puede ser de venta o de alquiler).
 */
function intentOperation(intent: Intent): string | null {
  if (intent === "buy" || intent === "owner_sell") return "venta";
  if (intent === "rent" || intent === "owner_rent") return "alquiler";
  return null;
}

/** Rutas de búsqueda: sin coincidencia exacta, se ofrecen las parecidas con su porcentaje. */
const SEARCH_ROUTES: readonly Route[] = ["busqueda_compra", "busqueda_alquiler", "ficha_propiedad"];

/** Rutas donde la persona habla de SU propiedad: no se le muestran las del catálogo. */
const NO_LISTING_ROUTES: readonly Route[] = ["tasacion", "captacion_propietario"];

/** Leads calientes: siempre necesitan a alguien del equipo, aunque el bot conteste. */
const HOT_ROUTES: readonly Route[] = ["coordinar_visita", "tasacion", "captacion_propietario"];

/**
 * Promesas del bot que dependen de una persona. Si el texto dice esto, el equipo se entera sí o
 * sí: antes el bot decía "ya consulté con el equipo" y nadie recibía nada.
 * Se evalúa sobre el texto normalizado (sin tildes, minúsculas).
 */
const PROMISES_TEAM =
  /\b(?:(?:lo|la|te\s+lo|te\s+la)\s+consulto|consulte|consultare|voy\s+a\s+consultar|consultamos|le\s+(?:paso|aviso|consulto)|(?:paso|pasamos|traslado|derivo)\s+(?:tu|la|el)\s+(?:oferta|consulta|pedido|propuesta|caso)|(?:un|una|el|la)\s+(?:asesor|asesora|agente|persona)\s+(?:te|se)\s+(?:va\s+a\s+)?(?:contacta|comunica|llama|escribe|responde)|te\s+(?:va|van)\s+a\s+(?:contactar|llamar|escribir))/;

function emptyCriteria() {
  return { operation: null, propertyTypes: [], zones: [], priceMin: null, priceMax: null, currency: null, bedroomsMin: null };
}
export { PROMISES_TEAM as __PROMISES_TEAM_FOR_TESTS };
