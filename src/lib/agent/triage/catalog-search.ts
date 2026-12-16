import { and, eq, inArray, notInArray } from "drizzle-orm";
import { getDb } from "@/db";
import { properties } from "@/db/schema";
import { mediaFromDescription } from "@/lib/properties/media";
import { listNetworkOffers } from "@/lib/properties/queries";

/**
 * Búsqueda en el catálogo de la inmobiliaria.
 *
 * Antes de esto el agente NUNCA miraba el catálogo: solo veía las propiedades ya vinculadas a una
 * oportunidad. Un cliente nuevo no tiene ninguna, así que el modelo recibía una lista vacía y
 * contestaba "no tengo" aunque la propiedad existiera. Y cuando el cliente insistía, inventaba
 * avisos para llenar el hueco.
 *
 * Dos caminos, porque son dos situaciones distintas:
 *
 *  1. REFERENCIA: el cliente nombra una propiedad puntual. Pegó el texto de la tarjeta
 *     ("venta · departamento · Pichincha, Rosario"), el título, el precio o el enlace.
 *  2. CRITERIOS: el cliente describe lo que busca ("un 2 ambientes en Centro hasta 80 mil").
 *
 * Las funciones de puntaje son PURAS (reciben filas, no tocan la base) para poder probarlas.
 */

export type CatalogProperty = {
  id: string;
  externalId: string | null;
  title: string | null;
  operation: string;
  propertyType: string;
  status: string;
  price: number | null;
  currency: string;
  zone: string | null;
  city: string | null;
  addressPublic: string | null;
  bedrooms: number | null;
  bathrooms: number | null;
  parking: number | null;
  areaM2: number | null;
  areaCoveredM2: number | null;
  amenities: string[];
  description: string | null;
  coverUrl: string | null;
  galleryUrls: string[];
  videoUrl: string | null;
  tour360Url: string | null;
  sourceUrl: string | null;
  mapUrl: string | null;
  features: Record<string, unknown>;
  /**
   * Solo en propiedades de la red (herramienta `buscar_en_red`). `id` es entonces el id de la PUBLICACIÓN,
   * no de una propiedad propia: no se registra en oportunidades ni visitas (cruzaría inmobiliarias).
   */
  network?: { ownerName: string; networkName: string } | null;
};

// Solo se ofrece lo que se puede ofrecer. Una vendida o alquilada no es una opción, y
// ofrecerla es peor que no ofrecer nada: el cliente se ilusiona con algo que no existe.
export const OFFERABLE_STATUSES = ["disponible", "reservada"] as const;

// ─── Normalización ──────────────────────────────────────────────────────────

export const normalize = (value: string) =>
  value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// Palabras que aparecen en cualquier título o mensaje y no identifican nada.
const STOPWORDS = new Set(
  "a al con de del el en la las lo los para por un una unos unas y o que es mi me te se su sus hola buenas buen dia tarde noche quiero queria busco estoy buscando me interesa intereso interesaria propiedad propiedades info informacion consulta sobre esta este esa ese hay tenes tienen tengo ver vi mas muy".split(
    " ",
  ),
);

const tokens = (value: string) =>
  normalize(value)
    .split(" ")
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));

// Sinónimos → valor canónico del catálogo. Así "depto", "dpto" y "departamento" son lo mismo.
const TYPE_SYNONYMS: Record<string, string> = {
  departamento: "departamento",
  depto: "departamento",
  dpto: "departamento",
  deptos: "departamento",
  departamentos: "departamento",
  monoambiente: "departamento",
  duplex: "departamento",
  casa: "casa",
  casas: "casa",
  chalet: "casa",
  ph: "ph",
  pasillo: "ph",
  terreno: "terreno",
  terrenos: "terreno",
  lote: "terreno",
  lotes: "terreno",
  local: "local",
  locales: "local",
  oficina: "oficina",
  oficinas: "oficina",
  cochera: "cochera",
  cocheras: "cochera",
  garage: "cochera",
  galpon: "otro",
};

const OPERATION_SYNONYMS: Record<string, string> = {
  venta: "venta",
  vender: "venta",
  vendo: "venta",
  compra: "venta",
  comprar: "venta",
  compro: "venta",
  alquiler: "alquiler",
  alquilar: "alquiler",
  alquilo: "alquiler",
  alquileres: "alquiler",
  renta: "alquiler",
  rentar: "alquiler",
  temporario: "temporario",
  temporal: "temporario",
  temporada: "temporario",
};

export function detectOperation(text: string): string | null {
  for (const t of normalize(text).split(" ")) if (OPERATION_SYNONYMS[t]) return OPERATION_SYNONYMS[t];
  return null;
}

export function detectTypes(text: string): string[] {
  const found = new Set<string>();
  const words = normalize(text).split(" ");
  words.forEach((t, i) => {
    if (!TYPE_SYNONYMS[t]) return;
    // "departamento CON cochera": la cochera es un amenity, no lo que busca. Sin esto, pegar el
    // título "Departamento con Cochera" buscaba también cocheras sueltas.
    if (i > 0 && (words[i - 1] === "con" || words[i - 1] === "y")) return;
    found.add(TYPE_SYNONYMS[t]);
  });
  return [...found];
}

/**
 * Montos mencionados en el texto, en unidades: "88 mil" → 88000, "88.000" → 88000,
 * "88k" → 88000, "1,5 millones" → 1500000. Sirve para reconocer "el de 88 mil".
 */
export function extractAmounts(text: string): number[] {
  const out: number[] = [];
  // Sin tildes: "1 millón" y "1 millon" son lo mismo. Se conservan puntos y comas, que separan miles.
  const lower = text
    // Los números de una URL (ids de fotos, de avisos) no son montos: uno leyó 114 cuatrillones.
    .replace(/https?:\/\/\S+/gi, " ")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();

  // "88 mil", "1,5 millones", "88k", "150 lucas", "3 palos".
  // Dos trampas que ya mordieron:
  //  - "millon" va ANTES que "mil" en la alternancia: si no, "mil" matchea el comienzo de
  //    "millones" y 1,5 millones daba 1.500.
  //  - NO hay "m" suelta para millón: en inmobiliaria "m" es METROS, y "65 m²" daba 65 millones.
  for (const m of lower.matchAll(/(\d+(?:[.,]\d+)?)\s*(millon(?:es)?|palos?|mil\b|lucas?|k\b)/g)) {
    const n = Number(m[1].replace(",", "."));
    if (!Number.isFinite(n)) continue;
    const factor = /millon|palo/.test(m[2]) ? 1_000_000 : 1_000;
    out.push(Math.round(n * factor));
  }

  // "88.000", "88,000", "88000", "1.250.000". Se ignoran números cortos (1, 2, 3 ambientes).
  for (const m of lower.matchAll(/\b\d{1,3}(?:[.,]\d{3})+\b|\b\d{4,}\b/g)) {
    const n = Number(m[0].replace(/[.,]/g, ""));
    if (Number.isFinite(n) && n >= 1000) out.push(n);
  }

  return [...new Set(out)];
}

// ─── 1. Referencia directa ──────────────────────────────────────────────────

export type ReferenceMatch = { property: CatalogProperty; score: number; signals: string[] };

/**
 * Qué tanto el texto apunta a UNA propiedad puntual.
 *
 * No alcanza con que coincida la zona: "algo en Centro" coincide con 20 propiedades y no es una
 * referencia, es una búsqueda. Una referencia se reconoce porque varias señales independientes
 * (zona + operación + tipo, o el título, o el precio) apuntan a la misma propiedad.
 */
export function scoreReference(text: string, p: CatalogProperty): ReferenceMatch {
  const norm = ` ${normalize(text)} `;
  const signals: string[] = [];
  let score = 0;

  // Enlace o id: decisivo. Si pegó el link del aviso, no hay dudas.
  if (p.sourceUrl && text.includes(p.sourceUrl)) {
    return { property: p, score: 100, signals: ["enlace"] };
  }
  // El código se normaliza igual que el mensaje: «RAP-123» se busca como «rap 123». Así además no lleva caracteres
  // especiales de regex (un código de otra inmobiliaria con «(» o «+» rompía la búsqueda entera).
  const code = p.externalId ? normalize(p.externalId) : "";
  if (code && new RegExp(`\\b(?:id|cod|codigo|ref|referencia|propiedad)\\s*${code.replace(/ /g, "\\s*")}\\b`).test(norm)) {
    return { property: p, score: 100, signals: ["property_id"] };
  }

  // Zona: con límite de palabra, para que "centro" no coincida dentro de otra palabra.
  if (p.zone) {
    const zone = normalize(p.zone);
    if (zone && norm.includes(` ${zone} `)) {
      score += 3;
      signals.push("zona");
    }
  }

  if (p.city) {
    const city = normalize(p.city);
    if (city && norm.includes(` ${city} `)) {
      score += 0.5;
      signals.push("ciudad");
    }
  }

  const op = detectOperation(text);
  if (op) {
    if (op === p.operation) {
      score += 2;
      signals.push("operacion");
    } else {
      // Pide venta y esta es alquiler: no es la que busca.
      score -= 4;
    }
  }

  const types = detectTypes(text);
  if (types.length) {
    if (types.includes(p.propertyType)) {
      score += 2;
      signals.push("tipo");
    } else {
      score -= 3;
    }
  }

  // Precio: si nombra un monto y coincide (±2%), es una señal fuerte.
  if (p.price !== null) {
    const amounts = extractAmounts(text);
    if (amounts.some((a) => Math.abs(a - p.price!) / p.price! <= 0.02)) {
      score += 4;
      signals.push("precio");
    }
  }

  // Título: cuántas palabras significativas del título aparecen en el mensaje.
  if (p.title) {
    const titleTokens = tokens(p.title);
    const msgTokens = new Set(tokens(text));
    if (titleTokens.length) {
      const hits = titleTokens.filter((t) => msgTokens.has(t)).length;
      const ratio = hits / titleTokens.length;
      if (ratio >= 0.6 && hits >= 3) {
        score += 6;
        signals.push("titulo");
      } else if (hits >= 2) {
        score += hits;
        signals.push("palabras_del_titulo");
      }
    }
  }

  // Dormitorios: "1 dormitorio", "2 dorm", "3 amb".
  if (p.bedrooms !== null) {
    const m = norm.match(/ (\d) (?:dormitorios?|dorm|habitaciones?|cuartos?) /);
    if (m) {
      if (Number(m[1]) === p.bedrooms) {
        score += 1.5;
        signals.push("dormitorios");
      } else {
        score -= 1.5;
      }
    }
  }

  return { property: p, score, signals };
}

/**
 * Propiedades a las que el texto se refiere.
 *
 * Devuelve la ganadora solo si se DESTACA: puntaje alto y clara ventaja sobre la segunda. Si
 * varias empatan, no es una referencia a una propiedad sino una búsqueda, y la maneja el otro camino.
 */
export function findReferencedProperties(text: string, catalog: CatalogProperty[]): ReferenceMatch[] {
  if (!text.trim()) return [];
  const ranked = catalog
    .map((p) => scoreReference(text, p))
    .filter((r) => r.score >= 5)
    .sort((a, b) => b.score - a.score);

  if (!ranked.length) return [];
  const [first, second] = ranked;

  // Enlace o id: se devuelve sin más.
  if (first.score >= 100) return [first];
  // Una sola candidata, o la primera le saca ventaja clara a la segunda.
  if (!second || first.score - second.score >= 2) return [first];
  // Empate entre pocas: se devuelven todas para que el agente pregunte cuál.
  const tied = ranked.filter((r) => first.score - r.score < 2);
  return tied.length <= 3 ? tied : [];
}

// ─── 2. Búsqueda por criterios ──────────────────────────────────────────────

export type SearchCriteria = {
  operation: string | null;
  propertyTypes: string[];
  zones: string[];
  priceMin: number | null;
  priceMax: number | null;
  currency: string | null;
  bedroomsMin: number | null;
};

export type SearchHit = {
  property: CatalogProperty;
  score: number;
  /** No cumple todo (otra zona, apenas fuera de presupuesto): se ofrece como alternativa, dicho así. */
  alternativa: boolean;
  motivo: string[];
};

const zoneMatches = (wanted: string, zone: string | null) => {
  if (!zone) return false;
  const a = normalize(wanted);
  const b = normalize(zone);
  // En los dos sentidos: "Pichincha" busca "Pichincha", y "Pichincha Norte" también cae en "Pichincha".
  return a === b || b.includes(a) || a.includes(b);
};

/**
 * Moneda del presupuesto cuando el cliente no la dijo.
 *
 * No se asume "alquiler = pesos" a ciegas, porque depende del país. Se mira qué moneda usa el
 * CATÁLOGO de esta inmobiliaria para esa operación: si todas sus ventas están en USD, un
 * presupuesto de venta sin moneda se compara contra USD.
 */
export function inferCurrency(catalog: CatalogProperty[], operation: string | null): string | null {
  const pool = catalog.filter((p) => p.price !== null && (!operation || p.operation === operation));
  if (!pool.length) return null;
  const counts = new Map<string, number>();
  for (const p of pool) counts.set(p.currency, (counts.get(p.currency) ?? 0) + 1);
  const [top] = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  // Solo si es claramente dominante; si está mezclado, mejor no suponer.
  return top && top[1] / pool.length >= 0.8 ? top[0] : null;
}

export type SearchResult = {
  hits: SearchHit[];
  /** Cuántas cumplen TODO. Si es mucho más que `hits`, conviene acotar antes de mostrar. */
  totalExact: number;
  /** Cuántas alternativas había (otra zona, apenas fuera de presupuesto). */
  totalAlternatives: number;
  /** Moneda con la que se comparó el presupuesto, dicha o inferida del catálogo. */
  currencyUsed: string | null;
};

export function searchCatalog(criteria: SearchCriteria, catalog: CatalogProperty[], limit = 3): SearchResult {
  const currency = criteria.currency ?? inferCurrency(catalog, criteria.operation);
  const hasBudget = criteria.priceMin !== null || criteria.priceMax !== null;

  const scored = catalog.map((p): SearchHit & { excluded: boolean } => {
    const motivo: string[] = [];
    let score = 0;
    let alternativa = false;
    let excluded = false;

    // Operación: excluyente. Comprar y alquilar no se mezclan nunca.
    if (criteria.operation) {
      if (p.operation !== criteria.operation) excluded = true;
      else score += 3;
    }

    // Tipo: excluyente si lo pidió.
    if (criteria.propertyTypes.length) {
      if (criteria.propertyTypes.includes(p.propertyType)) score += 2;
      else excluded = true;
    }

    // Zona: si no coincide, no se descarta: queda como alternativa, y el agente lo dice.
    if (criteria.zones.length) {
      if (criteria.zones.some((z) => zoneMatches(z, p.zone))) {
        score += 3;
        motivo.push(`en ${p.zone}`);
      } else {
        alternativa = true;
        motivo.push(`en otra zona (${p.zone ?? "sin zona"})`);
      }
    }

    // Presupuesto: SOLO se compara en la misma moneda. Comparar 60.000 pesos con USD 60.000
    // es un error de tres órdenes de magnitud.
    if (hasBudget && p.price !== null) {
      if (currency && p.currency !== currency) {
        excluded = true;
      } else {
        const over = criteria.priceMax !== null && p.price > criteria.priceMax;
        const under = criteria.priceMin !== null && p.price < criteria.priceMin;
        if (over) {
          // Hasta un 15% arriba se muestra como alternativa; más, se descarta.
          if (p.price <= criteria.priceMax! * 1.15) {
            alternativa = true;
            motivo.push("un poco arriba del presupuesto");
          } else excluded = true;
        } else if (under) {
          score += 0.5;
        } else {
          score += 2;
          motivo.push("dentro del presupuesto");
        }
      }
    }

    if (criteria.bedroomsMin !== null && p.bedrooms !== null) {
      if (p.bedrooms >= criteria.bedroomsMin) score += 1;
      else {
        alternativa = true;
        motivo.push(`${p.bedrooms} dormitorio(s)`);
      }
    }

    // Leve preferencia por las que están disponibles sobre las reservadas.
    if (p.status === "disponible") score += 0.5;

    return { property: p, score, alternativa, motivo, excluded };
  });

  const kept: SearchHit[] = scored
    .filter((h) => !h.excluded)
    .map((h) => ({ property: h.property, score: h.score, alternativa: h.alternativa, motivo: h.motivo }));
  // La cartera propia va primero; la red completa lo que falta.
  const ownFirst = (a: SearchHit, b: SearchHit) => Number(Boolean(a.property.network)) - Number(Boolean(b.property.network)) || b.score - a.score;
  const exact = kept.filter((h) => !h.alternativa).sort(ownFirst);
  const alternatives = kept.filter((h) => h.alternativa).sort(ownFirst);

  // Si hay coincidencias exactas, se muestran SOLO esas. Las alternativas aparecen únicamente
  // cuando no hay nada exacto: si no, a quien pidió Pichincha se le mezcla un penthouse de otra
  // zona que no tiene nada que ver.
  return {
    hits: (exact.length ? exact : alternatives).slice(0, limit),
    totalExact: exact.length,
    totalAlternatives: alternatives.length,
    currencyUsed: currency,
  };
}

// ─── 3. Parecidas: porcentaje de coincidencia ───────────────────────────────
//
// Cuando lo pedido no está (la propiedad se reservó o ya no está, o nada cumple lo que pide), se ordena el
// catálogo propio y la red por PARECIDO a un punto de partida: la propiedad que preguntó o lo que viene pidiendo.
// El porcentaje lo calcula el código (se le muestra al interesado); el modelo no lo escribe. Reglas: sección 9 del
// diseño del sistema conversacional de Cowin (11/12/2026). Pesos y umbral se editan por inmobiliaria.

export const SIMILARITY_KEYS = ["zona", "precio", "dormitorios", "tipo", "superficie", "caracteristicas", "banos_cocheras"] as const;
export type SimilarityKey = (typeof SIMILARITY_KEYS)[number];
export type SimilarityWeights = Record<SimilarityKey, number>;
export const DEFAULT_SIMILARITY_WEIGHTS: SimilarityWeights = {
  zona: 25,
  precio: 25,
  dormitorios: 15,
  tipo: 10,
  superficie: 10,
  caracteristicas: 10,
  banos_cocheras: 5,
};
/** Debajo de este porcentaje no se muestra: «62 % parecida» ya suena flojo. */
export const DEFAULT_SIMILARITY_THRESHOLD = 60;

export const FEATURE_KEYS = ["pileta", "cochera", "patio", "balcon", "apto_credito", "mascotas"] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];
export const FEATURE_LABEL: Record<FeatureKey, string> = {
  pileta: "pileta",
  cochera: "cochera",
  patio: "patio",
  balcon: "balcón",
  apto_credito: "apto crédito",
  mascotas: "acepta mascotas",
};
// Sobre texto normalizado (sin tildes). Las amenities vienen vacías en la cartera real: se lee también la descripción.
const FEATURE_PATTERNS: Record<FeatureKey, RegExp> = {
  pileta: /\b(?:pileta|piletas|piscina|piscinas)\b/g,
  cochera: /\b(?:cochera|cocheras|garage|garaje)\b/g,
  patio: /\b(?:patio|patios)\b/g,
  balcon: /\b(?:balcon|balcones)\b/g,
  apto_credito: /\bapt[oa]s? (?:para )?credito\b/g,
  mascotas: /\b(?:acepta|aceptan|se aceptan|admite|admiten|apto|apta) (?:mascotas|animales)\b|\bpet friendly\b/g,
};

/** Características (de la lista corta) que tiene la propiedad. «Sin pileta» o «no acepta mascotas» no cuentan. */
export function featuresOf(p: CatalogProperty): Set<FeatureKey> {
  const out = new Set<FeatureKey>();
  if (p.parking !== null && p.parking > 0) out.add("cochera");
  const featureText = Object.entries(p.features ?? {})
    .filter(([, v]) => v !== false && v !== null && v !== 0 && v !== "" && !/^no$/i.test(String(v)))
    .map(([k, v]) => `${k} ${typeof v === "string" || typeof v === "number" || v === true ? String(v) : ""}`);
  const text = normalize([p.title ?? "", ...p.amenities, ...featureText, p.description ?? ""].join(" . "));
  for (const key of FEATURE_KEYS) {
    for (const m of text.matchAll(FEATURE_PATTERNS[key])) {
      const at = m.index ?? 0;
      const before = text.slice(Math.max(0, at - 14), at);
      if (!/\b(?:sin|no|ni)\s+(?:\w+\s+)?$/.test(before)) {
        out.add(key);
        break;
      }
    }
  }
  return out;
}

const hasFeatureData = (p: CatalogProperty) =>
  Boolean(p.description?.trim() || p.amenities.length || Object.keys(p.features ?? {}).length || p.parking !== null);

/** Tabla de zonas vecinas: zona → vecinas. Se lee simétrica (si A es vecina de B, B es vecina de A). */
export type NeighborTable = Record<string, string[]>;

/** Punto de partida de la búsqueda de parecidas, con los ajustes de la charla. */
export type SimilaritySeed = {
  /** Propiedad de partida (aunque ya no esté): nunca es candidata de sí misma. */
  propertyId: string | null;
  title: string | null;
  operation: string | null;
  propertyTypes: string[];
  zones: string[];
  city: string | null;
  currency: string | null;
  /** Precio de la propiedad de partida (referencia, ±5 % es igual). */
  price: number | null;
  /** Presupuesto: más de 15 % arriba del máximo se descarta. */
  priceMin: number | null;
  priceMax: number | null;
  bedrooms: number | null;
  bedroomsMin: number | null;
  bathrooms: number | null;
  parking: number | null;
  areaM2: number | null;
  features: FeatureKey[];
  // Ajustes de la charla: filtros DUROS (no puntúan; lo que no cumple no se muestra).
  bedroomsExact: number | null;
  /** «Más barato»: tope estricto, sin el 15 % de tolerancia del presupuesto. */
  priceCap: number | null;
  areaMin: number | null;
  required: FeatureKey[];
  excludeZones: string[];
};

const emptySeed = (): SimilaritySeed => ({
  propertyId: null,
  title: null,
  operation: null,
  propertyTypes: [],
  zones: [],
  city: null,
  currency: null,
  price: null,
  priceMin: null,
  priceMax: null,
  bedrooms: null,
  bedroomsMin: null,
  bathrooms: null,
  parking: null,
  areaM2: null,
  features: [],
  bedroomsExact: null,
  priceCap: null,
  areaMin: null,
  required: [],
  excludeZones: [],
});

/** Partida = una propiedad (la que preguntó, aunque esté reservada o ya no esté). El presupuesto del perfil se respeta. */
export function seedFromProperty(p: CatalogProperty, criteria?: SearchCriteria | null): SimilaritySeed {
  const sameCurrency = !criteria?.currency || criteria.currency === p.currency;
  return {
    ...emptySeed(),
    propertyId: p.id,
    title: p.title,
    operation: p.operation,
    propertyTypes: [p.propertyType],
    zones: p.zone ? [p.zone] : [],
    city: p.city,
    currency: p.currency,
    price: p.price,
    priceMax: sameCurrency ? (criteria?.priceMax ?? null) : null,
    bedrooms: p.bedrooms,
    bathrooms: p.bathrooms,
    parking: p.parking,
    areaM2: p.areaM2,
    features: [...featuresOf(p)],
  };
}

/** Partida = lo que viene pidiendo (criterios acumulados del perfil y del mensaje). */
export function seedFromCriteria(c: SearchCriteria, catalog: CatalogProperty[]): SimilaritySeed {
  const cityOfZone = c.zones.length ? (catalog.find((p) => p.zone && c.zones.some((z) => sameZoneName(z, p.zone!)))?.city ?? null) : null;
  return {
    ...emptySeed(),
    operation: c.operation,
    propertyTypes: c.propertyTypes,
    zones: c.zones,
    city: cityOfZone,
    currency: c.currency ?? inferCurrency(catalog, c.operation),
    priceMin: c.priceMin,
    priceMax: c.priceMax,
    bedroomsMin: c.bedroomsMin,
  };
}

// «Cadaques (Funes Hills)» → base «cadaques», grupo «funes hills». Buscar «Funes Hills» cae en todo el grupo.
const zoneParts = (zone: string) => {
  const m = zone.match(/^(.*?)\s*\(([^)]*)\)\s*$/);
  return m ? { full: normalize(zone), base: normalize(m[1]), group: normalize(m[2]) } : { full: normalize(zone), base: normalize(zone), group: null };
};

/** Mismo nombre de zona, sin coincidencias parciales: «Macrocentro» no es «Centro». */
function sameZoneName(a: string, b: string): boolean {
  const A = zoneParts(a);
  const B = zoneParts(b);
  if (!A.base || !B.base) return false;
  return A.full === B.full || A.base === B.base || A.group === B.base || B.group === A.base;
}

/**
 * Localidad de una propiedad, con la carga real tal como viene: «Countries/B. Cerrado (Funes)» es Funes, y una zona
 * que se llama como una localidad del catálogo («Roldán» con ciudad «Santa Fe») es esa localidad.
 */
function localityOf(zone: string | null, city: string | null, cities: Set<string>): string | null {
  const paren = city?.match(/\(([^)]*)\)/);
  if (paren) return normalize(paren[1]) || null;
  if (zone) {
    const base = zoneParts(zone).base;
    if (cities.has(base)) return base;
  }
  return city ? normalize(city) || null : null;
}

const citySetOf = (catalog: CatalogProperty[]) =>
  new Set(catalog.map((p) => (p.city ? (p.city.match(/\(([^)]*)\)/)?.[1] ?? p.city) : "")).map(normalize).filter(Boolean));

/** Un nombre de la tabla coincide con la zona de la propiedad: «Centro» o, si hay dos, «Centro (Rosario)». */
const tableNameMatches = (name: string, zone: string, locality: string | null) => {
  const n = normalize(name);
  const z = normalize(zone);
  return n === z || (locality !== null && n === `${z} ${locality}`);
};

function areNeighbors(
  a: { zone: string; locality: string | null },
  b: { zone: string; locality: string | null },
  table: NeighborTable,
): boolean {
  for (const [key, list] of Object.entries(table)) {
    const keyIsA = tableNameMatches(key, a.zone, a.locality);
    const keyIsB = tableNameMatches(key, b.zone, b.locality);
    if (keyIsA && list.some((n) => tableNameMatches(n, b.zone, b.locality))) return true;
    if (keyIsB && list.some((n) => tableNameMatches(n, a.zone, a.locality))) return true;
  }
  return false;
}

/** Zonas vecinas de una zona según la tabla (para «¿y en otra zona?»), con el nombre tal como está cargado. */
export function neighborZonesOf(zone: string, catalog: CatalogProperty[], table: NeighborTable): string[] {
  const cities = citySetOf(catalog);
  const here = catalog.find((p) => p.zone && sameZoneName(zone, p.zone));
  const a = { zone, locality: here ? localityOf(here.zone, here.city, cities) : null };
  const out = new Set<string>();
  for (const p of catalog) {
    if (!p.zone || sameZoneName(zone, p.zone)) continue;
    if (areNeighbors(a, { zone: p.zone, locality: localityOf(p.zone, p.city, cities) }, table)) out.add(p.zone);
  }
  return [...out];
}

/**
 * Borrador de la tabla de zonas vecinas a partir de las zonas cargadas: sin coordenadas en la cartera, son vecinas
 * las zonas de la misma localidad. Es un punto de partida: en una ciudad grande hay que dejar solo las linderas.
 * Si un mismo nombre aparece en dos localidades («Centro» en Funes y en Rosario), va con la localidad entre paréntesis.
 */
export function draftNeighborTable(catalog: CatalogProperty[]): NeighborTable {
  const cities = citySetOf(catalog);
  // localidad → (zona normalizada → nombre tal como está cargado)
  const byLocality = new Map<string, Map<string, string>>();
  const localityLabel = new Map<string, string>();
  const localitiesOfZone = new Map<string, Set<string>>();
  for (const p of catalog) {
    if (!p.zone?.trim()) continue;
    const loc = localityOf(p.zone, p.city, cities) ?? "";
    const key = normalize(p.zone);
    if (!byLocality.has(loc)) byLocality.set(loc, new Map());
    if (!byLocality.get(loc)!.has(key)) byLocality.get(loc)!.set(key, p.zone.trim());
    if (!localityLabel.has(loc)) localityLabel.set(loc, (p.city?.match(/\(([^)]*)\)/)?.[1] ?? p.city ?? loc).trim());
    if (!localitiesOfZone.has(key)) localitiesOfZone.set(key, new Set());
    localitiesOfZone.get(key)!.add(loc);
  }
  const table: NeighborTable = {};
  for (const [loc, zones] of [...byLocality.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const name = (key: string) => {
      const zone = zones.get(key)!;
      return (localitiesOfZone.get(key)?.size ?? 0) > 1 && loc ? `${zone} (${localityLabel.get(loc) || loc})` : zone;
    };
    const keys = [...zones.keys()].sort();
    for (const key of keys) table[name(key)] = keys.filter((k) => k !== key).map(name);
  }
  return table;
}

// Departamento ↔ PH y casa ↔ dúplex se parecen; lo demás, no.
const NEAR_TYPES: [string, string][] = [
  ["departamento", "ph"],
  ["casa", "duplex"],
];
const typeScore = (wanted: string, actual: string) =>
  wanted === actual ? 1 : NEAR_TYPES.some(([a, b]) => (a === wanted && b === actual) || (b === wanted && a === actual)) ? 0.5 : 0;

/** 1 hasta `full` de diferencia relativa, baja parejo hasta 0 en `zero`. */
const decay = (d: number, full: number, zero: number) => (d <= full ? 1 : d >= zero ? 0 : 1 - (d - full) / (zero - full));

const bedroomStep = (diff: number) => (diff === 0 ? 1 : diff === 1 ? 0.6 : diff === 2 ? 0.2 : 0);

export type ZoneRelation = "misma" | "vecina" | "ciudad" | "otra";

export type SimilarHit = {
  property: CatalogProperty;
  /** 0..100, entero. Es lo que ve el interesado. */
  percent: number;
  zoneRelation: ZoneRelation | null;
};

type SimilarityOpts = { weights?: Partial<SimilarityWeights>; neighbors?: NeighborTable; cities?: Set<string> };

/**
 * Porcentaje de parecido de UNA candidata con el punto de partida, o null si no puede ser (excluyente): otra
 * operación, otra moneda, más de 15 % arriba del presupuesto, no disponible, o no cumple un ajuste pedido.
 * Cada característica suma su peso; la que no tiene dato (en la partida o en la candidata) no cuenta, y el resto se
 * reparte en proporción: una ficha incompleta no se castiga. Pura: no toca la base.
 */
export function similarity(seed: SimilaritySeed, c: CatalogProperty, opts: SimilarityOpts = {}): { percent: number; zoneRelation: ZoneRelation | null } | null {
  const w: SimilarityWeights = { ...DEFAULT_SIMILARITY_WEIGHTS, ...(opts.weights ?? {}) };
  const cities = opts.cities ?? new Set<string>();

  // ── Excluyentes ──
  if (!(OFFERABLE_STATUSES as readonly string[]).includes(c.status)) return null;
  if (seed.propertyId && c.id === seed.propertyId) return null;
  if (seed.operation && c.operation !== seed.operation) return null;
  if (seed.currency && c.price !== null && c.currency !== seed.currency) return null;
  if (seed.priceMax !== null && c.price !== null && c.price > seed.priceMax * 1.15) return null;
  if (seed.priceCap !== null && (c.price === null || c.price > seed.priceCap)) return null;
  if (seed.bedroomsExact !== null && c.bedrooms !== seed.bedroomsExact) return null;
  if (seed.areaMin !== null && (c.areaM2 === null || c.areaM2 < seed.areaMin)) return null;
  if (seed.required.length) {
    const has = featuresOf(c);
    if (!seed.required.every((f) => has.has(f))) return null;
  }
  if (seed.excludeZones.length && c.zone && seed.excludeZones.some((z) => sameZoneName(z, c.zone!))) return null;

  // ── Puntaje: [peso, 0..1 o null si falta el dato] ──
  const parts: [number, number | null][] = [];

  // Zona: misma 100 % · vecina (tabla) 60 % · otra de la misma localidad 20 % · otra localidad 0.
  let zoneRelation: ZoneRelation | null = null;
  if (seed.zones.length && c.zone) {
    const cLoc = localityOf(c.zone, c.city, cities);
    const seedLocs = seed.zones.map((z) => localityOf(z, seed.city, cities));
    const sameLoc = (i: number) => !seedLocs[i] || !cLoc || seedLocs[i] === cLoc;
    if (seed.zones.some((z, i) => sameZoneName(z, c.zone!) && sameLoc(i))) zoneRelation = "misma";
    else if (opts.neighbors && seed.zones.some((z, i) => areNeighbors({ zone: z, locality: seedLocs[i] }, { zone: c.zone!, locality: cLoc }, opts.neighbors!)))
      zoneRelation = "vecina";
    else if (cLoc && seedLocs.some((l) => l === cLoc)) zoneRelation = "ciudad";
    else zoneRelation = "otra";
    parts.push([w.zona, { misma: 1, vecina: 0.6, ciudad: 0.2, otra: 0 }[zoneRelation]]);
  } else parts.push([w.zona, null]);

  // Precio: ±5 % de la de partida (o dentro del presupuesto) es igual; baja parejo hasta 0 a ±25 %.
  let price: number | null = null;
  if (c.price !== null) {
    if (seed.priceCap !== null) price = 1;
    else if (seed.price !== null && seed.price > 0) price = decay(Math.abs(c.price - seed.price) / seed.price, 0.05, 0.25);
    else if (seed.priceMax !== null || seed.priceMin !== null) {
      const over = seed.priceMax !== null && seed.priceMax > 0 && c.price > seed.priceMax ? (c.price - seed.priceMax) / seed.priceMax : 0;
      const under = seed.priceMin !== null && seed.priceMin > 0 && c.price < seed.priceMin ? (seed.priceMin - c.price) / seed.priceMin : 0;
      price = decay(Math.max(over, under), 0.05, 0.25);
    }
  }
  parts.push([w.precio, price]);

  // Dormitorios: igual 100 % · ±1 60 % · ±2 20 %. Con mínimo pedido, tener más no resta.
  let bedrooms: number | null = null;
  if (c.bedrooms !== null) {
    if (seed.bedroomsExact !== null) bedrooms = 1;
    else if (seed.bedrooms !== null) bedrooms = bedroomStep(Math.abs(c.bedrooms - seed.bedrooms));
    else if (seed.bedroomsMin !== null) bedrooms = bedroomStep(Math.max(0, seed.bedroomsMin - c.bedrooms));
  }
  parts.push([w.dormitorios, bedrooms]);

  parts.push([w.tipo, seed.propertyTypes.length ? Math.max(...seed.propertyTypes.map((t) => typeScore(t, c.propertyType))) : null]);

  // Superficie: ±10 % es igual; baja parejo hasta 0 a ±40 %.
  let area: number | null = null;
  if (c.areaM2 !== null) {
    if (seed.areaMin !== null) area = 1;
    else if (seed.areaM2 !== null && seed.areaM2 > 0) area = decay(Math.abs(c.areaM2 - seed.areaM2) / seed.areaM2, 0.1, 0.4);
  }
  parts.push([w.superficie, area]);

  // Características: qué parte de las pedidas (o de las de la partida) tiene.
  const wanted = [...new Set([...seed.features, ...seed.required])];
  let feats: number | null = null;
  if (wanted.length && hasFeatureData(c)) {
    const has = featuresOf(c);
    feats = wanted.filter((f) => has.has(f)).length / wanted.length;
  }
  parts.push([w.caracteristicas, feats]);

  // Baños y cocheras: iguales o más 100 % · uno menos 50 %.
  const bc: number[] = [];
  if (seed.bathrooms !== null && c.bathrooms !== null) bc.push(c.bathrooms >= seed.bathrooms ? 1 : c.bathrooms === seed.bathrooms - 1 ? 0.5 : 0);
  if (seed.parking !== null && c.parking !== null) bc.push(c.parking >= seed.parking ? 1 : c.parking === seed.parking - 1 ? 0.5 : 0);
  parts.push([w.banos_cocheras, bc.length ? bc.reduce((a, b) => a + b, 0) / bc.length : null]);

  // Se normaliza por los pesos que SÍ tienen dato: así un peso editado nunca saca el resultado de 0..100.
  const counted = parts.filter((p): p is [number, number] => p[1] !== null && p[0] > 0);
  const total = counted.reduce((a, [wt]) => a + wt, 0);
  if (total <= 0) return { percent: 0, zoneRelation };
  const percent = Math.round((100 * counted.reduce((a, [wt, s]) => a + wt * s, 0)) / total);
  return { percent: Math.max(0, Math.min(100, percent)), zoneRelation };
}

/**
 * Las parecidas de TODO el catálogo (propio + red) sobre el umbral, de mayor a menor. Desempate: primero las
 * disponibles, después las reservadas; a igual, la cartera propia. `excludeIds`: lo que ya se le mostró.
 */
export function findSimilar(
  seed: SimilaritySeed,
  catalog: CatalogProperty[],
  opts: { weights?: Partial<SimilarityWeights>; threshold?: number; neighbors?: NeighborTable; excludeIds?: string[] } = {},
): { hits: SimilarHit[]; bestBelow: number | null } {
  const threshold = opts.threshold ?? DEFAULT_SIMILARITY_THRESHOLD;
  const exclude = new Set(opts.excludeIds ?? []);
  const cities = citySetOf(catalog);
  const scored: SimilarHit[] = [];
  let bestBelow: number | null = null;
  for (const p of catalog) {
    if (exclude.has(p.id)) continue;
    const s = similarity(seed, p, { weights: opts.weights, neighbors: opts.neighbors, cities });
    if (!s) continue;
    if (s.percent >= threshold) scored.push({ property: p, percent: s.percent, zoneRelation: s.zoneRelation });
    else bestBelow = Math.max(bestBelow ?? 0, s.percent);
  }
  scored.sort(
    (a, b) =>
      b.percent - a.percent ||
      Number(a.property.status !== "disponible") - Number(b.property.status !== "disponible") ||
      Number(Boolean(a.property.network)) - Number(Boolean(b.property.network)) ||
      a.property.id.localeCompare(b.property.id),
  );
  return { hits: scored, bestBelow };
}

// ─── Carga desde la base ────────────────────────────────────────────────────

/** Catálogo ofrecible de UNA inmobiliaria. Nunca mezcla carteras. */
export async function loadOfferableCatalog(orgId: string, opts: { network?: boolean } = {}): Promise<CatalogProperty[]> {
  const [own, network] = await Promise.all([loadOwnCatalog(orgId), opts.network ? loadNetworkCatalog(orgId) : []]);
  return [...own, ...network];
}

/**
 * Propiedades propias que YA NO se ofrecen (vendidas, alquiladas, pausadas). Solo sirven de punto de partida para
 * buscar parecidas cuando alguien pregunta por una de ellas: nunca se muestran.
 */
export async function loadUnavailableCatalog(orgId: string, opts: { network?: boolean } = {}): Promise<CatalogProperty[]> {
  const [own, network] = await Promise.all([loadOwnCatalog(orgId, "no_ofrecibles"), opts.network ? loadNetworkCatalog(orgId, true) : []]);
  return [...own, ...network];
}

/** Publicaciones de la red como propiedades ofrecibles. Solo lo que la proyección comparte: sin dirección ni notas. */
async function loadNetworkCatalog(orgId: string, unavailable = false): Promise<CatalogProperty[]> {
  const offers = await listNetworkOffers(orgId, 300, { unavailable });
  return offers.map((o) => {
    const photos = o.photos.filter((u) => /^https:\/\//i.test(u));
    const link = o.presentationLink && /^https:\/\//i.test(o.presentationLink) ? o.presentationLink : null;
    return {
      id: o.id,
      // El código de la dueña (Ramirez Loy, por ejemplo): «código 1234» o el texto del anuncio que lo trae la reconocen.
      externalId: o.ownerCode,
      title: o.title,
      operation: o.operation,
      propertyType: o.propertyType,
      status: o.availability,
      price: o.price === null ? null : Number(o.price),
      currency: o.currency,
      zone: o.zone,
      city: o.city,
      addressPublic: null,
      bedrooms: o.bedrooms,
      bathrooms: o.bathrooms,
      parking: null,
      areaM2: o.areaM2 === null ? null : Number(o.areaM2),
      areaCoveredM2: null,
      amenities: [],
      description: o.commercialDescription,
      coverUrl: photos[0] ?? null,
      galleryUrls: photos.slice(1),
      videoUrl: null,
      tour360Url: null,
      sourceUrl: link,
      mapUrl: null,
      features: o.features,
      network: { ownerName: o.ownerName, networkName: o.networkName },
    };
  });
}

async function loadOwnCatalog(orgId: string, which: "ofrecibles" | "no_ofrecibles" = "ofrecibles"): Promise<CatalogProperty[]> {
  const rows = await getDb()
    .select({
      id: properties.id,
      externalId: properties.externalId,
      title: properties.title,
      operation: properties.operation,
      propertyType: properties.propertyType,
      status: properties.status,
      price: properties.price,
      currency: properties.currency,
      zone: properties.zone,
      city: properties.city,
      addressPublic: properties.addressPublic,
      bedrooms: properties.bedrooms,
      bathrooms: properties.bathrooms,
      parking: properties.parking,
      areaM2: properties.areaM2,
      areaCoveredM2: properties.areaCoveredM2,
      amenities: properties.amenities,
      description: properties.description,
      coverUrl: properties.coverUrl,
      galleryUrls: properties.galleryUrls,
      videoUrl: properties.videoUrl,
      tour360Url: properties.tour360Url,
      sourceUrl: properties.sourceUrl,
      mapUrl: properties.mapUrl,
      features: properties.features,
    })
    .from(properties)
    .where(
      and(
        eq(properties.organizationId, orgId),
        which === "ofrecibles" ? inArray(properties.status, [...OFFERABLE_STATUSES]) : notInArray(properties.status, [...OFFERABLE_STATUSES]),
      ),
    );

  return rows.map((r) => {
    // Los campos cargados mandan; los vacíos se completan con los enlaces que la inmobiliaria
    // escribió en la descripción (en la cartera real, ahí estaban TODOS).
    const m = mediaFromDescription(r.description);
    return {
      ...r,
      price: r.price === null ? null : Number(r.price),
      areaM2: r.areaM2 === null ? null : Number(r.areaM2),
      areaCoveredM2: r.areaCoveredM2 === null ? null : Number(r.areaCoveredM2),
      sourceUrl: r.sourceUrl ?? m.ficha,
      videoUrl: r.videoUrl ?? m.video,
      tour360Url: r.tour360Url ?? m.tour,
      galleryUrls: r.galleryUrls.length ? r.galleryUrls : m.fotos,
    };
  });
}
