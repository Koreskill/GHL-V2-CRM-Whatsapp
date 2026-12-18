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
