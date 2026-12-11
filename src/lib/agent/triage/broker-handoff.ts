import { normalizePhone } from "@/lib/publications/logic";
import { APP_TIME_ZONE } from "@/lib/tz";
import { normalize } from "./catalog-search";

/**
 * Derivación de una visita al corredor a cargo de la propiedad (etapa 3, pedido del CEO del 09/12).
 *
 * Todo lo de acá es PURO (sin base ni red): lo usan `compose.ts` (qué se contesta), `broker-notify.ts`
 * (qué se le manda al corredor) y la simulación `scripts/simular-derivacion.ts`.
 *
 * Flujo: la ficha de UNA propiedad sale con la oferta al final (la agrega el código, no el modelo). Si la persona
 * contesta que sí, el código lo reconoce sin depender del clasificador, contesta que un agente lo va a contactar y
 * `run.ts` le avisa al corredor por WhatsApp con el historial. La conversación queda marcada en
 * `conversations.metadata.derivaciones[<id>]` y esa visita no se vuelve a ofrecer.
 *
 * Propiedades de la red (etapa e1 de Cowin, 11/12): el id es el de la PUBLICACIÓN. La oferta es «¿Te paso con el
 * agente que la tiene?», el acuse nombra a la inmobiliaria dueña y el aviso sale desde el número del bot hacia el
 * corredor de la propiedad de origen o el respaldo de la dueña (`broker-notify.ts`).
 */

// ─── Oferta de visita ───────────────────────────────────────────────────────

export const VISIT_OFFER = "¿Querés coordinar una visita para conocerla?";
/** Propiedad de la red: la tiene otra inmobiliaria, así que se ofrece pasarle el contacto a su agente. */
export const NETWORK_OFFER = "¿Te paso con el agente que la tiene?";

type NetworkInfo = { ownerName: string; networkName: string };

/** La oferta que corresponde a la propiedad: visita (propia) o pasarlo con el agente de la dueña (red). */
export const offerFor = (p: { network?: NetworkInfo | null }) => (p.network ? NETWORK_OFFER : VISIT_OFFER);

/** Respuesta al «sí». Sin canal ni plazo: el corredor puede escribirle o llamarlo, y nadie definió tiempos. */
export const HANDOFF_CONFIRMATION = "¡Perfecto! Un agente de la inmobiliaria se va a poner en contacto con vos para coordinar la visita.";
export const HANDOFF_ALREADY = "El agente que lleva la propiedad ya tiene tus datos y se va a poner en contacto con vos para coordinar la visita.";

/** Acuse al prospecto de una propiedad de la red: nombra a la inmobiliaria que lo va a contactar y a la red. */
export const networkHandoffReply = (n: NetworkInfo, already = false) =>
  already
    ? `${n.ownerName} ya tiene tus datos y te va a escribir para coordinar.`
    : `¡Perfecto! Le paso tus datos a ${n.ownerName}, la inmobiliaria de la red ${n.networkName} que tiene esta propiedad. Te van a escribir para coordinar.`;

/** Texto fijo al derivar: el de siempre para una propiedad propia, el que nombra a la dueña para una de la red. */
export const handoffReply = (p: { network?: NetworkInfo | null }, already: boolean) =>
  p.network ? networkHandoffReply(p.network, already) : already ? HANDOFF_ALREADY : HANDOFF_CONFIRMATION;

/** El texto ya habla de visitas: no se agrega la oferta otra vez. */
export const mentionsVisit = (text: string) => /\b(visit|conocerla|conocerlo|ir a verla|pasar a verla)/.test(normalize(text));

/** Agrega la oferta al final del mensaje, si corresponde. `true` = la de visita; un texto = esa oferta. */
export function withVisitOffer(text: string, offer: boolean | string): string {
  if (!offer) return text;
  return [text, offer === true ? VISIT_OFFER : offer].filter((p) => p && p.trim()).join("\n\n");
}

/** El texto nombra esa propiedad: por su enlace o por su título (un título muy corto no alcanza para saberlo). */
export const mentionsProperty = (text: string, p: { title: string | null; sourceUrl: string | null }) =>
  Boolean((p.sourceUrl && text.includes(p.sourceUrl)) || (p.title && p.title.trim().length >= 10 && text.includes(p.title)));

/** El último mensaje del bot le ofrecía una visita o pasarlo con el agente que tiene la propiedad. */
export function offeredVisit(lastBotMessage: string | null): boolean {
  if (!lastBotMessage) return false;
  const n = normalize(lastBotMessage);
  return (
    n.includes(normalize(VISIT_OFFER)) ||
    n.includes(normalize(NETWORK_OFFER)) ||
    /\b(queres|te gustaria|te interesa|queres que)\b[^?]{0,60}\b(visita|verla|verlo|conocerla|conocerlo|te contacte|te escriba)\b/.test(n) ||
    /\bte paso con (el|un|una|la) (agente|asesor|asesora)\b/.test(n)
  );
}

const NEGATIVE = /^(no|nop|nah)\b|\b(todavia no|aun no|ahora no|por ahora no|mas adelante|lo pienso|lo voy a pensar|dejame pensar|pero)\b/;
// Un sí claro al principio vale aunque siga algo («sí, ¿qué días se puede?»).
const STRONG_YES =
  /^(si+|sip|sisi|dale|claro|de una|obvio|perfecto|genial|buenisimo|joya|ok|okey|okay|oka|listo|por supuesto|me encantaria|me gustaria)\b/;
// Uno flojo («bueno», «me interesa») solo si es corto y no es una pregunta: «bueno, ¿aceptan mascotas?» no es un sí.
const WEAK_YES = /^(bueno|quiero|me interesa|podria ser|puede ser)\b/;
const YES_PHRASE = /\b(quiero (ir a )?(verla|verlo|visitarla|conocerla)|me gustaria (verla|visitarla|conocerla)|cuando (la )?puedo (ir|verla|pasar)|coordinemos|agendemos|agendame)\b/;

/** Contestó que sí a la oferta de visita. Un «no», un «más adelante» o un «sí, pero…» no cuentan. */
export function acceptsVisitOffer(text: string, lastBotMessage: string | null): boolean {
  if (!offeredVisit(lastBotMessage)) return false;
  const n = normalize(text);
  if (!n || n.length > 120 || NEGATIVE.test(n)) return false;
  if (STRONG_YES.test(n) || YES_PHRASE.test(n)) return true;
  return WEAK_YES.test(n) && n.length <= 30 && !text.includes("?");
}

/**
 * La propiedad de la oferta: la que aparece en el último mensaje del bot (por su enlace o su título). Si hay una
 * sola candidata, esa. Con varias y ninguna en el mensaje, null: el bot pregunta cuál, no adivina.
 */
export function pickOfferedProperty<P extends { id: string; title: string | null; sourceUrl: string | null }>(
  candidates: P[],
  lastBotMessage: string | null,
): P | null {
  const inMessage = lastBotMessage ? candidates.filter((p) => mentionsProperty(lastBotMessage, p)) : [];
  if (inMessage.length === 1) return inMessage[0];
  return candidates.length === 1 ? candidates[0] : null;
}

type Offerable = { id: string; title: string | null; sourceUrl: string | null; network?: NetworkInfo | null };

/**
 * ¿Este mensaje es el «sí» a la visita (o al «te paso con el agente») que le ofrecimos? Devuelve la propiedad (propia
 * o de la red) y el texto fijo a contestar, o null si no lo es o no está claro de cuál propiedad habla.
 */
export function visitAcceptance<P extends Offerable>(input: {
  text: string;
  lastBotMessage: string | null;
  offered: P[];
  derived: ReadonlySet<string>;
}): { property: P; already: boolean; reply: string } | null {
  if (!acceptsVisitOffer(input.text, input.lastBotMessage)) return null;
  const property = pickOfferedProperty(input.offered, input.lastBotMessage);
  if (!property) return null;
  const already = input.derived.has(property.id);
  return { property, already, reply: handoffReply(property, already) };
}

/**
 * La respuesta lleva la ficha de UNA propiedad (propia o de la red) todavía sin derivar y no habla ya de visitas: se
 * ofrece. Una sola vez por propiedad: si ya se le ofreció (y dijo que no, o preguntó otra cosa), no se repite.
 */
export function shouldOfferVisit(input: {
  selected: Offerable[];
  derived: ReadonlySet<string>;
  visitRequested: boolean;
  replyText: string;
  /** Mensajes anteriores del bot en el hilo. */
  previousBotMessages: string[];
}): boolean {
  const [only] = input.selected;
  if (input.selected.length !== 1 || input.derived.has(only.id) || input.visitRequested || mentionsVisit(input.replyText)) return false;
  const offeredBefore = input.previousBotMessages.some((m) => (m.includes(VISIT_OFFER) || m.includes(NETWORK_OFFER)) && mentionsProperty(m, only));
  return !offeredBefore;
}

// ─── Corredor a cargo ───────────────────────────────────────────────────────

export type BrokerContact = { nombre: string | null; whatsapp: string };
export type Broker = BrokerContact & { origen: "propiedad" | "inmobiliaria" };

/** `properties.metadata.corredor`, validado: sin un WhatsApp válido no hay corredor. */
export function readPropertyBroker(metadata: unknown): BrokerContact | null {
  const raw = ((metadata ?? {}) as Record<string, unknown>).corredor as Record<string, unknown> | null | undefined;
  const whatsapp = normalizePhone(raw?.whatsapp);
  if (!whatsapp) return null;
  const nombre = typeof raw?.nombre === "string" && raw.nombre.trim() ? raw.nombre.trim().slice(0, 80) : null;
  return { nombre, whatsapp };
}

export type DerivationSettings = {
  /** WhatsApp de respaldo de la inmobiliaria, para las propiedades sin corredor cargado. */
  whatsapp: string | null;
  nombre: string | null;
  /** Plantilla de utilidad aprobada por Meta para avisar fuera de la ventana de 24 h. */
  plantilla: string | null;
  idioma: string;
};

export const DEFAULT_TEMPLATE_LANGUAGE = "es_AR";

/** `organizations.metadata.derivacion`, validado campo por campo. */
export function readDerivationSettings(metadata: unknown): DerivationSettings {
  const raw = (((metadata ?? {}) as Record<string, unknown>).derivacion ?? {}) as Record<string, unknown>;
  const plantilla = typeof raw.plantilla === "string" && /^[a-z0-9_]{1,512}$/.test(raw.plantilla.trim()) ? raw.plantilla.trim() : null;
  const idioma = typeof raw.idioma === "string" && /^[a-z]{2,3}(_[A-Z]{2})?$/.test(raw.idioma.trim()) ? raw.idioma.trim() : DEFAULT_TEMPLATE_LANGUAGE;
  const nombre = typeof raw.nombre === "string" && raw.nombre.trim() ? raw.nombre.trim().slice(0, 80) : null;
  return { whatsapp: normalizePhone(raw.whatsapp), nombre, plantilla, idioma };
}

/** El corredor de la propiedad; si no tiene, el WhatsApp de respaldo de la inmobiliaria; si tampoco, null. */
export function resolveBroker(propertyMetadata: unknown, orgMetadata: unknown): Broker | null {
  const own = readPropertyBroker(propertyMetadata);
  if (own) return { ...own, origen: "propiedad" };
  const org = readDerivationSettings(orgMetadata);
  return org.whatsapp ? { nombre: org.nombre, whatsapp: org.whatsapp, origen: "inmobiliaria" } : null;
}

// ─── Marca de derivación en la conversación ─────────────────────────────────

/**
 * Estado del aviso: enviado (texto con historial) | plantilla (se mandó la plantilla; el historial sale cuando el
 * corredor la toca) | sin_numero | sin_canal | sin_plantilla | error. En todos los casos el equipo lo ve en la campanita.
 */
export type DerivationStatus = "pendiente" | "enviado" | "plantilla" | "sin_numero" | "sin_canal" | "sin_plantilla" | "error";

export type Derivation = {
  propertyId: string;
  codigo: string | null;
  whatsapp: string | null;
  nombre: string | null;
  origen: Broker["origen"] | null;
  estado: DerivationStatus;
  /** Resumen de lo que busca: el historial que sale después (al tocar la plantilla) lo vuelve a usar. */
  resumen: string | null;
  at: string;
  messageId: string | null;
  error: string | null;
  /**
   * Solo si la propiedad es de la red (la clave es el id de la publicación): a qué inmobiliaria y propiedad de origen
   * se derivó, y qué quedó registrado en cada inmobiliaria. Sin migración: vive en esta misma marca.
   */
  red?: NetworkMark | null;
};

export type NetworkMark = {
  networkId: string;
  networkName: string;
  ownerOrganizationId: string;
  ownerName: string;
  /** Propiedad de origen, en la inmobiliaria dueña. */
  propertyId: string;
  registro: {
    /** En la inmobiliaria del bot: presentación de la red con la visita solicitada, y su oportunidad. */
    presentationId: string | null;
    dealId: string | null;
    /** En la dueña: contacto, oportunidad y visita «solicitada». */
    ownerContactId: string | null;
    ownerDealId: string | null;
    ownerVisitId: string | null;
    error: string | null;
  } | null;
};

/** Ids de las propiedades cuya visita ya se derivó en esta conversación. */
export function derivedPropertyIds(metadata: unknown): string[] {
  const d = ((metadata ?? {}) as Record<string, unknown>).derivaciones;
  return d && typeof d === "object" && !Array.isArray(d) ? Object.keys(d) : [];
}

// ─── Mensaje al corredor ────────────────────────────────────────────────────

export type HistoryLine = { de: "contacto" | "asistente" | "inmobiliaria"; texto: string; at: Date };

export type BrokerMessageInput = {
  contacto: { nombre: string | null; celular: string | null; canal: string; usuario: string | null };
  propiedad: { codigo: string | null; titulo: string | null; link: string | null; precio?: string | null };
  resumen: string;
  historial: HistoryLine[];
  /** Propiedad de la red: el aviso dice de qué red viene. */
  red?: { networkName: string } | null;
  /** Qué pidió: «visitarla», «hablar con un agente». */
  quiere?: string | null;
  /** De dónde llegó: el anuncio de Meta, si lo hay, y cuándo escribió por primera vez. */
  origen?: string | null;
  /** Temperatura del contacto, si ya está calificado. */
  calificacion?: "frio" | "tibio" | "caliente" | null;
};

const TEMPERATURE: Record<NonNullable<BrokerMessageInput["calificacion"]>, string> = {
  caliente: "🔥 caliente",
  tibio: "🙂 tibia",
  frio: "❄️ fría",
};

const WHO: Record<HistoryLine["de"], string> = { contacto: "Contacto", asistente: "Asistente", inmobiliaria: "Inmobiliaria" };

const when = (d: Date) =>
  new Intl.DateTimeFormat("es-AR", { timeZone: APP_TIME_ZONE, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(d);

/** Lo que se ve del contacto: celular con wa.me si lo hay; si escribió por Instagram, su usuario. */
export function contactLine(c: BrokerMessageInput["contacto"]): string {
  const phone = normalizePhone(c.celular);
  if (phone) return `+${phone} (https://wa.me/${phone})`;
  return c.usuario ? `sin celular: escribió por ${c.canal} como ${c.usuario}` : `sin celular: escribió por ${c.canal}`;
}

/** «*WhatsApp:* +54… → wa.me» o «*Instagram:* @usuario»: cómo escribirle, con la etiqueta de su canal. */
function reachLine(c: BrokerMessageInput["contacto"]): string {
  const phone = normalizePhone(c.celular);
  if (phone) return `*WhatsApp:* +${phone} → https://wa.me/${phone}`;
  const canal = c.canal === "instagram" ? "Instagram" : c.canal;
  return c.usuario ? `*${canal}:* ${c.usuario} (sin celular)` : `*Canal:* ${canal} (sin celular)`;
}

export const propertyLine = (p: BrokerMessageInput["propiedad"]) =>
  [p.titulo?.trim() || "Propiedad sin título", p.codigo ? `(código ${p.codigo})` : null].filter(Boolean).join(" ");

/** Límite de WhatsApp para un texto: 4096. Se deja margen. */
export const WHATSAPP_TEXT_MAX = 4000;

/**
 * El aviso a la inmobiliaria (formato de la sección 4 del diseño de Cowin, sin franja horaria ni «RECIBIDO»), en partes
 * de hasta 4000 caracteres (el historial puede ser largo). Nada inventado: cada línea opcional sale solo si hay dato.
 */
export function buildBrokerMessage(input: BrokerMessageInput): string[] {
  const nombre = input.contacto.nombre?.trim();
  const head = [
    input.red ? `🏠 *Nuevo interesado · Red ${input.red.networkName}*` : "🏠 *Nuevo pedido de visita*",
    "",
    `*Contacto:* ${nombre ? `${nombre} (nombre de perfil)` : "sin nombre"}`,
    reachLine(input.contacto),
    input.quiere ? `*Quiere:* ${input.quiere}` : null,
    `*Propiedad:* ${[propertyLine(input.propiedad), input.propiedad.precio].filter(Boolean).join(" · ")}`,
    `*Ficha:* ${input.propiedad.link ?? "sin enlace cargado"}`,
    input.origen ? `*Origen:* ${input.origen}` : null,
    input.calificacion ? `*Calificación:* ${TEMPERATURE[input.calificacion]}` : null,
    "",
    `*Resumen:* ${input.resumen}`,
    "",
    "*Conversación*",
  ].filter((l): l is string => l !== null);
  const lines = input.historial.map((m) => `[${when(m.at)}] ${WHO[m.de]}: ${m.texto.trim()}`);

  const parts: string[] = [];
  let current = head.join("\n");
  for (const line of lines) {
    const piece = line.length > WHATSAPP_TEXT_MAX - 20 ? `${line.slice(0, WHATSAPP_TEXT_MAX - 21)}…` : line;
    if (current.length + 1 + piece.length > WHATSAPP_TEXT_MAX) {
      parts.push(current);
      current = `*Conversación (sigue)*\n${piece}`;
    } else {
      current = `${current}\n${piece}`;
    }
  }
  parts.push(current);
  return parts;
}

/** Resumen corto de lo que busca, armado con el perfil (nada inventado: solo lo que dijo). */
export function buildSummary(input: {
  operacion: string | null;
  tipos: string[];
  zonas: string[];
  presupuestoMax: number | null;
  moneda: string | null;
  dormitorios: number | null;
  /** Primer mensaje del contacto en el hilo: qué preguntó al llegar. */
  consulta: string | null;
  /** Qué pidió al final. Por defecto, visitarla. */
  pedido?: string | null;
}): string {
  const busca = [
    input.operacion === "venta" ? "comprar" : input.operacion === "alquiler" ? "alquilar" : input.operacion,
    input.tipos.join("/") || null,
    input.zonas.length ? `en ${input.zonas.join(", ")}` : null,
    input.dormitorios ? `${input.dormitorios}+ dormitorios` : null,
    input.presupuestoMax ? `hasta ${input.moneda ?? ""} ${input.presupuestoMax.toLocaleString("es-AR")}`.replace("  ", " ") : null,
  ].filter(Boolean);
  const out = [
    busca.length ? `Busca ${busca.join(", ")}.` : null,
    input.consulta ? `Consultó: «${input.consulta.trim().slice(0, 160)}».` : null,
    input.pedido ?? "Pidió visitar esta propiedad.",
  ];
  return out.filter(Boolean).join(" ");
}

// ─── Plantilla de utilidad (fuera de la ventana de 24 h) ────────────────────

/**
 * Meta rechaza variables con saltos de línea, tabulaciones o más de 4 espacios seguidos: cada valor va en una línea
 * y con tope de largo.
 */
export const oneLine = (value: string, max: number) =>
  value.replace(/[\r\n\t]+/g, " ").replace(/ {4,}/g, "   ").trim().slice(0, max) || "-";

/**
 * Borrador de la plantilla de utilidad para cargar en Meta (WhatsApp Manager → Plantillas). No se crea sola: la
 * aprueba Meta y su nombre va en Configuración → Marca. El cuerpo empieza y termina con texto (Meta rechaza una
 * variable en los extremos) y el botón de respuesta rápida es lo que abre la ventana para mandar el historial.
 */
export const BROKER_TEMPLATE = {
  name: "aviso_corredor_visita",
  category: "UTILITY",
  language: DEFAULT_TEMPLATE_LANGUAGE,
  body: [
    "Hola, entró un pedido de visita para una propiedad que llevás.",
    "Contacto: {{1}}",
    "Celular: {{2}}",
    "Propiedad: {{3}}",
    "Enlace: {{4}}",
    "Resumen: {{5}}",
    "Tocá «Ver conversación» y te mando el historial completo del chat.",
  ].join("\n"),
  footer: "Aviso automático de la inmobiliaria",
  quickReply: "Ver conversación",
} as const;

/** Cómo se ve la plantilla con sus valores (para la simulación y para revisar el borrador). */
export const renderBrokerTemplate = (params: string[]) => BROKER_TEMPLATE.body.replace(/\{\{(\d)\}\}/g, (_, n) => params[Number(n) - 1] ?? "");

/** Valores de {{1}}…{{5}} de `BROKER_TEMPLATE`, en orden. */
export function brokerTemplateParams(input: BrokerMessageInput): string[] {
  return [
    oneLine(input.contacto.nombre?.trim() || "sin nombre", 60),
    oneLine(contactLine(input.contacto), 80),
    oneLine(propertyLine(input.propiedad), 120),
    oneLine(input.propiedad.link ?? "sin enlace cargado", 200),
    oneLine(input.resumen, 300),
  ];
}
