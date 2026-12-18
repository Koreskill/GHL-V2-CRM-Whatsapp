/**
 * Respuesta fija de evento (pedido del CEO para el evento de Cowin del 18/12/2026).
 *
 * Si un mensaje de WhatsApp trae todas las frases disparadoras (sin mayúsculas, tildes ni signos), el bot manda el
 * texto tal cual, sin clasificador ni redactor, una sola vez por conversación. Se guarda en
 * `organizations.metadata.respuestaEvento` y nace APAGADA: prenderla es escribirle a terceros.
 *
 * Funciones puras (sin base).
 */

export const MAX_EVENT_PHRASES = 5;
export const MAX_EVENT_TEXT = 1000;
/** Marca en `conversations.metadata.evento` y etiqueta del contacto, para encontrarlos en la bandeja. */
export const EVENT_MARK = "2026-12-18";
export const EVENT_LABEL = "Evento 18/12";

/**
 * `soloEvento`: el bot solo manda la respuesta fija; todo lo demás (propiedades, calificación, derivaciones, parecidas)
 * queda en la campanita para una persona. Pausa reversible, no borra nada.
 */
export type EventReplyConfig = { enabled: boolean; frases: string[]; texto: string; soloEvento: boolean };

export const DEFAULT_EVENT_REPLY: EventReplyConfig = {
  enabled: false,
  soloEvento: false,
  frases: ["quiero agendarme", "evento del 18/12"],
  texto: "Excelente, mañana te vamos a mandar un PDF y un videíto de cómo trabajamos en Cowin",
};

/** Lo guardado, o el default apagado. Lo que no tenga la forma esperada no se usa. */
export function readEventReply(metadata: unknown): EventReplyConfig {
  const raw = (metadata as Record<string, unknown> | null | undefined)?.respuestaEvento;
  if (!raw || typeof raw !== "object") return DEFAULT_EVENT_REPLY;
  const r = raw as Record<string, unknown>;
  const frases = Array.isArray(r.frases)
    ? r.frases.filter((f): f is string => typeof f === "string").map((f) => f.trim()).filter(Boolean).slice(0, MAX_EVENT_PHRASES)
    : [];
  const texto = typeof r.texto === "string" ? r.texto.trim().slice(0, MAX_EVENT_TEXT) : "";
  return { enabled: r.enabled === true && frases.length > 0 && texto.length > 0, frases, texto, soloEvento: r.soloEvento === true };
}

/** Minúsculas, sin tildes y sin signos: «Evento del 18/12.» → «evento del 18 12». */
export function normalizeForMatch(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** El mensaje trae TODAS las frases, como palabras enteras. Sin frases, nunca dispara. */
export function matchesEventReply(text: string, frases: string[]): boolean {
  const parts = frases.map(normalizeForMatch).filter(Boolean);
  if (!parts.length) return false;
  const msg = ` ${normalizeForMatch(text)} `;
  return parts.every((p) => msg.includes(` ${p} `));
}

/**
 * Ruleta de la landing del evento: el mensaje trae «Quiero info de Cowin y mi premio 🎁 <premio>» (o el texto anterior,
 * «en la ruleta me tocó: <premio>»). Si trae uno de estos premios, la respuesta fija es la felicitación con el cupón de ESE
 * premio (imagen pública en la landing). Textos del CEO.
 */
export const CUPONES_URL = "https://koreskill.tech/cowin/cupones/";
/** Video de cada premio (aprobado por el CEO): sale después del cupón, sin texto. */
export const VIDEOS_URL = "https://koreskill.tech/cowin/videos/";
export const PRIZE_REPLY = "¡Felicitaciones! 🎉 Mañana te contactamos con toda la info de Cowin";
export const PRIZES = [
  { premio: "Un mes participando en Cowin", cupon: "cowin-cupon-1-mes-cowin.png", video: "premio-1-mes-cowin.mp4", tipo: "1 mes de Cowin", emoji: "📅" },
  { premio: "Un mes de contenido con KoreSkill", cupon: "cowin-cupon-1-mes-contenido.png", video: "premio-1-mes-contenido.mp4", tipo: "1 mes de contenido", emoji: "🎬" },
  { premio: "Una implementación de sistema", cupon: "cowin-cupon-implementacion.png", video: "premio-implementacion.mp4", tipo: "Implementación de sistema", emoji: "🤖" },
  { premio: "Tres visitas por semana a la oficina de Cowin", cupon: "cowin-cupon-3-visitas.png", video: "premio-3-veces.mp4", tipo: "3 veces por semana", emoji: "🏢" },
] as const;

/** El premio de la ruleta que trae el mensaje, o null. Sin la frase de la ruleta no cuenta (alguien que nombra un premio al pasar). */
export function matchPrize(text: string): (typeof PRIZES)[number] | null {
  const msg = ` ${normalizeForMatch(text)} `;
  if (!msg.includes(" en la ruleta me toco ") && !msg.includes(" mi premio ")) return null;
  return PRIZES.find((p) => msg.includes(` ${normalizeForMatch(p.premio)} `)) ?? null;
}

/**
 * Aviso de ganadores: cada premio nuevo se avisa por WhatsApp al número de `organizations.metadata.avisoGanadores`
 * (solo dígitos, con código de país). Clave aparte de `respuestaEvento` para que guardar la configuración no la borre.
 */
export function readPrizeAlert(metadata: unknown): string | null {
  const raw = (metadata as Record<string, unknown> | null | undefined)?.avisoGanadores;
  return typeof raw === "string" && /^\d{8,15}$/.test(raw) ? raw : null;
}

/** Etiqueta del contacto con su premio, para filtrar la bandeja por tipo. */
export const prizeLabel = (prize: { tipo: string }) => `Premio: ${prize.tipo}`;

/** Una línea por ganador: «🤖 Implementación de sistema · +549… · Nombre · 18/12 16:29» (hora de Argentina). */
export function prizeAlertLine(prize: { tipo: string; emoji: string }, numero: string, nombre: string | null, at: Date): string {
  const hora = new Intl.DateTimeFormat("es-AR", { timeZone: "America/Argentina/Buenos_Aires", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(at).replace(",", "");
  const num = `+${numero.replace(/\D/g, "")}`;
  return [`${prize.emoji} ${prize.tipo}`, num, nombre && nombre.replace(/\D/g, "") !== num.slice(1) ? nombre : null, hora].filter(Boolean).join(" · ");
}
