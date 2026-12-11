import type { Channel } from "@/db/schema";
import {
  DEFAULT_SIMILARITY_THRESHOLD,
  DEFAULT_SIMILARITY_WEIGHTS,
  FEATURE_KEYS,
  FEATURE_LABEL,
  SIMILARITY_KEYS,
  detectOperation,
  detectTypes,
  extractAmounts,
  findSimilar,
  neighborZonesOf,
  normalize,
  seedFromCriteria,
  seedFromProperty,
  type CatalogProperty,
  type FeatureKey,
  type NeighborTable,
  type SearchCriteria,
  type SimilarHit,
  type SimilaritySeed,
  type SimilarityWeights,
} from "./catalog-search";
import { formatPrice, renderSimilarCard } from "./listing-cards";
import { detectZones } from "./retrieval";

/**
 * Parecidas en la charla: cuándo se buscan, cómo se ajustan («con un dormitorio más», «más barato», «en otra zona»,
 * «ver más», «volvé a la primera») y el mensaje con las 3 fichas. El cálculo está en `catalog-search.ts`
 * (`similarity`, `findSimilar`); acá solo se decide el punto de partida y se arma el texto. Todo es puro: la base la
 * toca `compose.ts` (leer lo no disponible, guardar el estado en `conversations.metadata.parecidas`).
 */

export const SIMILAR_PAGE = 3;

// ─── Configuración por inmobiliaria: organizations.metadata.parecidas ──────

export type SimilarSettings = {
  weights: SimilarityWeights;
  threshold: number;
  /** Null = sin revisar: se usa el borrador generado desde las zonas cargadas. */
  neighbors: NeighborTable | null;
};

const MAX_TABLE_ZONES = 400;
const MAX_NEIGHBORS = 40;

/** Lo guardado nunca se confía a ciegas: cada peso 0..100, umbral 0..100, tabla acotada. */
export function readSimilarSettings(metadata: unknown): SimilarSettings {
  const raw = (((metadata ?? {}) as Record<string, unknown>).parecidas ?? {}) as Record<string, unknown>;
  const pesos = (raw.pesos ?? {}) as Record<string, unknown>;
  const weights = { ...DEFAULT_SIMILARITY_WEIGHTS };
  for (const k of SIMILARITY_KEYS) {
    const n = Number(pesos[k]);
    if (pesos[k] !== undefined && pesos[k] !== null && Number.isFinite(n)) weights[k] = Math.max(0, Math.min(100, Math.round(n)));
  }
  const u = Number(raw.umbral);
  const threshold = raw.umbral !== undefined && raw.umbral !== null && Number.isFinite(u) ? Math.max(0, Math.min(100, Math.round(u))) : DEFAULT_SIMILARITY_THRESHOLD;
  return { weights, threshold, neighbors: readNeighborTable(raw.zonasVecinas) };
}

function readNeighborTable(value: unknown): NeighborTable | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out: NeighborTable = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, MAX_TABLE_ZONES)) {
    const key = String(k).trim().slice(0, 80);
    if (!key || !Array.isArray(v)) continue;
    out[key] = v.map((x) => String(x).trim().slice(0, 80)).filter(Boolean).slice(0, MAX_NEIGHBORS);
  }
  return out;
}

/** Tabla en texto, una zona por renglón: «Fisherton: Funes, Roldán». Así se edita en Configuración. */
export function formatNeighborTable(table: NeighborTable): string {
  return Object.entries(table)
    .map(([zone, list]) => `${zone}: ${list.join(", ")}`)
    .join("\n");
}

export function parseNeighborTable(text: string): NeighborTable {
  const out: NeighborTable = {};
  for (const line of text.split(/\r?\n/).slice(0, MAX_TABLE_ZONES)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const zone = line.slice(0, i).trim().slice(0, 80);
    if (!zone) continue;
    const list = line
      .slice(i + 1)
      .split(",")
      .map((s) => s.trim().slice(0, 80))
      .filter(Boolean);
    out[zone] = [...new Set([...(out[zone] ?? []), ...list])].slice(0, MAX_NEIGHBORS);
  }
  return out;
}

// ─── Ajustes en la charla ───────────────────────────────────────────────────

export type Adjustment =
  | { kind: "dormitorios"; delta: 1 | -1 }
  | { kind: "mas_barato" }
  | { kind: "mas_grande" }
  | { kind: "otra_zona" }
  | { kind: "zona"; zones: string[] }
  | { kind: "caracteristica"; features: FeatureKey[] };

const ROOM = "(?:dormitorio|dormitorios|dorm|habitacion|habitaciones|cuarto|cuartos|ambiente|ambientes)";
const MORE_ROOMS = new RegExp(`\\b(?:un|1|otro)\\s+${ROOM}\\s+(?:mas|extra)\\b|\\bmas\\s+${ROOM}\\b`);
const LESS_ROOMS = new RegExp(`\\b(?:un|1)\\s+${ROOM}\\s+menos\\b|\\bmenos\\s+${ROOM}\\b`);
const CHEAPER = /\bmas\s+(?:barat[oa]s?|economic[oa]s?|accesibles?)\b|\bmenos\s+(?:car[oa]s?|plata)\b|\bmas\s+bajo\s+de\s+precio\b/;
const BIGGER = /\bmas\s+(?:grandes?|ampli[oa]s?|espacios[oa]s?|metros|superficie)\b/;
const OTHER_ZONE = /\b(?:otr[ao]s?|distint[ao]s?|diferentes?)\s+(?:zonas?|barrios?|lados?|lugar(?:es)?)\b|\ben\s+otro\s+lado\b/;
// Pedida como condición («con pileta», «que tenga cochera», «apto crédito»), no preguntada («¿tiene cochera?»).
const REQUIRE: Record<FeatureKey, RegExp> = {
  pileta: /\b(?:con|que\s+tengan?|tengan?)\s+(?:una\s+)?(?:pileta|piscina)\b/,
  cochera: /\b(?:con|que\s+tengan?|tengan?)\s+(?:una\s+)?(?:cochera|garage|garaje)\b/,
  patio: /\b(?:con|que\s+tengan?|tengan?)\s+(?:un\s+)?patio\b/,
  balcon: /\b(?:con|que\s+tengan?|tengan?)\s+(?:un\s+)?balcon\b/,
  apto_credito: /\b(?:algo|una?|que\s+sea|sea|que\s+sean)\s+apt[oa]s?\s+(?:para\s+)?credito\b|\bcon\s+credito\b/,
  mascotas: /\b(?:que\s+acepten?|acepten?|con)\s+(?:mascotas|animales|perros?|gatos?)\b/,
};

// «¿Cuál es la más barata?» o «la que tiene más dormitorios» preguntan por lo mostrado: no son un ajuste.
const ABOUT_SHOWN = /\bcual(?:es)?\b|\b(?:la|el|las|los)\s+(?:que\s+tiene\s+)?mas\s+(?:barat|econom|grand|ampli|espacios|dormitorio|habitacion|cuarto|ambiente)/;

/** Ajustes relativos que nombra el mensaje. La zona nombrada solo cuenta si es una zona cargada. */
export function detectAdjustments(text: string, catalog: CatalogProperty[]): Adjustment[] {
  const n = ` ${normalize(text)} `;
  const out: Adjustment[] = [];
  const relative = !ABOUT_SHOWN.test(n);
  if (relative && MORE_ROOMS.test(n)) out.push({ kind: "dormitorios", delta: 1 });
  else if (relative && LESS_ROOMS.test(n)) out.push({ kind: "dormitorios", delta: -1 });
  if (relative && CHEAPER.test(n)) out.push({ kind: "mas_barato" });
  if (relative && BIGGER.test(n)) out.push({ kind: "mas_grande" });
  if (OTHER_ZONE.test(n)) out.push({ kind: "otra_zona" });
  else {
    const zones = detectZones(text, catalog);
    if (zones.length) out.push({ kind: "zona", zones });
  }
  const features = FEATURE_KEYS.filter((f) => REQUIRE[f].test(n));
  if (features.length) out.push({ kind: "caracteristica", features });
  return out;
}

/** Pinta de referencia a una propiedad puntual (un link o varias palabras): solo entonces se mira lo no disponible. */
export const looksLikeReference = (text: string) => /https?:\/\//i.test(text) || normalize(text).split(" ").filter((t) => t.length > 2).length >= 3;

/** Los ajustes RELATIVOS que el extractor lee mal («un dormitorio más» → dormitorios: 1). */
export const hasRelativeAdjustment = (adjustments: Adjustment[]) =>
  adjustments.some((a) => a.kind === "dormitorios" || a.kind === "mas_barato" || a.kind === "mas_grande" || a.kind === "otra_zona");

/**
 * Un ajuste de zona sola: «¿y en Fisherton?». No lo es si el mensaje trae una búsqueda nueva (otra operación, tipo o
 * monto), si no dice «en <zona>», o si la zona es la de una ficha que se acaba de mostrar: «me interesa la de
 * Kentucky» señala una ficha, no pide otra lista.
 */
export function isZoneChange(text: string, adjustments: Adjustment[], cardZones: (string | null)[]): boolean {
  const only = adjustments.length === 1 ? adjustments[0] : null;
  if (only?.kind !== "zona" || detectOperation(text) || detectTypes(text).length || extractAmounts(text).length) return false;
  const n = ` ${normalize(text)} `;
  const shown = new Set(cardZones.filter((z): z is string => Boolean(z)).map(normalize));
  return only.zones.every((z) => n.includes(` en ${normalize(z)} `) && !shown.has(normalize(z)));
}

// «Ver más» solo con un mensaje corto y explícito: «otra» suelta puede ser «otra zona» o «me interesa la otra».
const VER_MAS =
  /^(?:(?:si|dale|ok|bueno|joya)\s+)?(?:y\s+)?(?:(?:quiero|queria)\s+ver|ver|mostrame|pasame|mandame|tenes|tienen|hay|habra)?\s*(?:mas|otras|otras\s+mas|alguna\s+mas|algunas\s+mas|algo\s+mas|mas\s+opciones|otras\s+opciones)(?:\s+(?:opciones|propiedades|parecidas|por\s+favor|porfa|porfis))?$/;
const YES = /^(?:si|dale|ok|okey|bueno|obvio|claro|de\s+una|si\s+dale|si\s+porfa|si\s+por\s+favor|porfa|mostrame|pasame)$/;
export const SEE_MORE_QUESTION = "¿Querés ver más?";

/**
 * «Ver más», «¿hay otras?», o un «sí» justo después de «¿Querés ver más?». Se mira el estado (`hayMas`) y no el texto
 * del bot: el historial llega recortado y con 3 fichas la pregunta del final se pierde.
 */
export function isSeeMore(text: string, askedSeeMore: boolean): boolean {
  const n = normalize(text);
  if (!n || n.length > 60) return false;
  if (VER_MAS.test(n)) return true;
  return askedSeeMore && YES.test(n);
}

/** «Volvé a la primera», «lo del principio». */
export function isGoBack(text: string): boolean {
  const n = normalize(text);
  return /\bvolv(?:e|amos|er|emos)\s+a\s+(?:la|lo)\s+(?:primera|primero|de\s+antes|anterior|inicial|del\s+principio)\b|\b(?:la|lo)\s+del\s+principio\b/.test(n);
}

// ─── Estado de la búsqueda: conversations.metadata.parecidas ───────────────

export type SimilarState = {
  v: 1;
  /** Punto de partida original («volvé a la primera» vuelve acá). */
  origen: SimilaritySeed;
  /** Punto de partida con los ajustes de la charla. */
  seed: SimilaritySeed;
  /** Ids mostrados en esta búsqueda, en todas las páginas: «ver más» no los repite. */
  mostradas: string[];
  /** La última página, en el orden de las fichas (1, 2, 3). */
  ultima: string[];
  /** La última respuesta preguntó «¿Querés ver más?»: un «sí» pide las siguientes. */
  hayMas: boolean;
  at: string;
};

export function readSimilarState(metadata: unknown): SimilarState | null {
  const s = ((metadata ?? {}) as Record<string, unknown>).parecidas as Partial<SimilarState> | undefined;
  if (!s || s.v !== 1 || !s.origen || !s.seed || !Array.isArray(s.mostradas) || !Array.isArray(s.ultima)) return null;
  return { ...(s as SimilarState), hayMas: s.hayMas === true };
}

export const NO_SIMILAR = "No tengo algo parecido ahora. ¿Probamos con otra zona o presupuesto?";
export const NO_MORE_SIMILAR = "No tengo más parecidas por ahora. ¿Probamos con otra zona o presupuesto?";

/** El mensaje del bot fue una respuesta de parecidas: el «ver más» o el ajuste siguiente siguen esa búsqueda. */
export const isSimilarReply = (text: string | null) =>
  Boolean(text && (/\d{1,3} % parecida/.test(text) || text.includes(NO_SIMILAR) || text.includes(NO_MORE_SIMILAR)));

// ─── Plan: punto de partida, página y texto ─────────────────────────────────

export type SimilarTrigger =
  | { kind: "reservada"; property: CatalogProperty }
  | { kind: "no_disponible"; property: CatalogProperty }
  | { kind: "sin_coincidencia" }
  | { kind: "ajuste"; adjustments: Adjustment[]; base: CatalogProperty | null }
  | { kind: "ver_mas" }
  | { kind: "volver" };

export type SimilarPlan = { text: string; page: SimilarHit[]; state: SimilarState; applied: string[] };

/**
 * Aplica los ajustes al punto de partida. La base de «± 1», «más barato» y «más grande» es el punto de partida
 * (ajustado); si no tiene ese dato, la primera ficha de la última página (`top`). Lo que no se puede aplicar (sin
 * dato de referencia) no se aplica, y el texto no lo menciona.
 */
export function applyAdjustments(
  seed: SimilaritySeed,
  adjustments: Adjustment[],
  ctx: { top: CatalogProperty | null; catalog: CatalogProperty[]; neighbors: NeighborTable },
): { seed: SimilaritySeed; applied: string[] } {
  const next: SimilaritySeed = { ...seed, required: [...seed.required], excludeZones: [...seed.excludeZones], zones: [...seed.zones] };
  const applied: string[] = [];
  for (const a of adjustments) {
    if (a.kind === "dormitorios") {
      const base = next.bedroomsExact ?? next.bedrooms ?? next.bedroomsMin ?? ctx.top?.bedrooms ?? null;
      if (base === null || base + a.delta < 0) continue;
      next.bedroomsExact = base + a.delta;
      applied.push(`con ${next.bedroomsExact} ${next.bedroomsExact === 1 ? "dormitorio" : "dormitorios"}`);
    } else if (a.kind === "mas_barato") {
      const base = next.priceCap ?? next.price ?? next.priceMax ?? ctx.top?.price ?? null;
      if (base === null || base <= 0) continue;
      next.priceCap = Math.round(base * 0.9);
      applied.push(`hasta ${formatPrice(next.priceCap, next.currency ?? ctx.top?.currency ?? "USD")}`);
    } else if (a.kind === "mas_grande") {
      const base = next.areaMin ?? next.areaM2 ?? ctx.top?.areaM2 ?? null;
      if (base === null || base <= 0) continue;
      next.areaMin = Math.round(base * 1.1);
      applied.push(`de ${next.areaMin} m² o más`);
    } else if (a.kind === "otra_zona") {
      const from = next.zones.length ? next.zones : ctx.top?.zone ? [ctx.top.zone] : [];
      if (!from.length) continue;
      next.excludeZones = [...new Set([...next.excludeZones, ...from])];
      // Las vecinas pasan a ser «la zona»; sin vecinas en la tabla, cualquier otra (la zona deja de puntuar).
      next.zones = [...new Set(from.flatMap((z) => neighborZonesOf(z, ctx.catalog, ctx.neighbors)))].filter(
        (z) => !next.excludeZones.some((x) => normalize(x) === normalize(z)),
      );
      applied.push("en otra zona");
    } else if (a.kind === "zona") {
      next.zones = a.zones;
      next.excludeZones = next.excludeZones.filter((x) => !a.zones.some((z) => normalize(z) === normalize(x)));
      next.city = ctx.catalog.find((p) => p.zone && a.zones.includes(p.zone))?.city ?? next.city;
      applied.push(`en ${a.zones.join(" o ")}`);
    } else if (a.kind === "caracteristica") {
      next.required = [...new Set([...next.required, ...a.features])];
      applied.push(`con ${a.features.map((f) => FEATURE_LABEL[f]).join(" y ")}`);
    }
  }
  return { seed: next, applied };
}

export function planSimilar(input: {
  trigger: SimilarTrigger;
  /** Estado de la búsqueda en curso (solo si el último mensaje del bot fue de parecidas). */
  state: SimilarState | null;
  criteria: SearchCriteria;
  catalog: CatalogProperty[];
  settings: SimilarSettings;
  /** Tabla efectiva: la guardada o, si no hay, el borrador. */
  neighbors: NeighborTable;
  /** Todo lo ya mostrado en la conversación (oportunidad y red). */
  shownIds: string[];
  channel: Channel;
  ownName: string | null;
}): SimilarPlan | null {
  const { trigger, state, catalog, settings, neighbors } = input;
  const byId = new Map(catalog.map((p) => [p.id, p]));
  const top = state?.ultima.length ? (byId.get(state.ultima[0]) ?? null) : null;

  let origen: SimilaritySeed;
  let seed: SimilaritySeed;
  let previous: string[] = [];
  let exclude = new Set(input.shownIds);
  let applied: string[] = [];
  let intro: string;

  if (trigger.kind === "ver_mas" && state) {
    origen = state.origen;
    seed = state.seed;
    previous = state.mostradas;
    for (const id of previous) exclude.add(id);
    intro = "Te paso más parecidas:";
  } else if (trigger.kind === "volver" && state) {
    // Vuelve al punto de partida original, con su primera página aunque ya se haya mostrado.
    origen = state.origen;
    seed = state.origen;
    exclude = new Set();
    intro = "Volvemos a lo del principio. Te paso las más parecidas:";
  } else if (trigger.kind === "ajuste") {
    const from = state?.seed ?? (trigger.base ? seedFromProperty(trigger.base, input.criteria) : null);
    if (!from) return null;
    const adjusted = applyAdjustments(from, trigger.adjustments, { top: top ?? trigger.base, catalog, neighbors });
    if (!adjusted.applied.length) return null;
    origen = state?.origen ?? from;
    seed = adjusted.seed;
    applied = adjusted.applied;
    previous = state?.mostradas ?? [];
    for (const id of previous) exclude.add(id);
    intro = `Busqué ${applied.join(", ")}.`;
  } else if (trigger.kind === "reservada" || trigger.kind === "no_disponible") {
    origen = seed = seedFromProperty(trigger.property, input.criteria);
    const name = trigger.property.title?.trim() ? `«${trigger.property.title.trim()}»` : "Esa propiedad";
    intro = trigger.kind === "reservada" ? `${name} ya está reservada 😕` : `${name} ya no está disponible 😕`;
  } else if (trigger.kind === "sin_coincidencia") {
    origen = seed = seedFromCriteria(input.criteria, catalog);
    intro = "No tengo exactamente lo que buscás.";
  } else {
    return null;
  }

  const { hits } = findSimilar(seed, catalog, { weights: settings.weights, threshold: settings.threshold, neighbors, excludeIds: [...exclude] });
  const page = hits.slice(0, SIMILAR_PAGE);
  const hasMore = hits.length > page.length;
  const mostradas = [...new Set([...(trigger.kind === "volver" ? [] : previous), ...page.map((h) => h.property.id)])];
  const nextState: SimilarState = { v: 1, origen, seed, mostradas, ultima: page.map((h) => h.property.id), hayMas: hasMore, at: new Date().toISOString() };

  if (!page.length) {
    const none = trigger.kind === "ver_mas" ? NO_MORE_SIMILAR : NO_SIMILAR;
    // «Esa casa ya se reservó 😕 No tengo algo parecido ahora…». Con ajustes, se dice qué se buscó.
    const lead = trigger.kind === "ajuste" || trigger.kind === "reservada" || trigger.kind === "no_disponible" ? intro : null;
    return { text: [lead, none].filter(Boolean).join(" "), page, state: { ...nextState, ultima: state?.ultima ?? [] }, applied };
  }

  const where = page.some((h) => h.property.network) ? " que hay en la red" : "";
  const head = trigger.kind === "ver_mas" || trigger.kind === "volver" ? intro : `${intro} Te paso las más parecidas${where}:`;
  const cards = page.map((h, i) => renderSimilarCard(i + 1, h, seed, input.channel, input.ownName)).join("\n\n");
  // «¿Querés ver más?» va al final: un «sí» suelto responde a esa pregunta.
  const close = `¿Alguna te interesa? También te busco con un dormitorio más, más barata o en otra zona.${hasMore ? ` ${SEE_MORE_QUESTION}` : ""}`;
  return { text: `${head}\n\n${cards}\n\n${close}`, page, state: nextState, applied };
}
