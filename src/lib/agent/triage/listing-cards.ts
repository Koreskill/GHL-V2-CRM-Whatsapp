import type { Channel } from "@/db/schema";
import { FEATURE_LABEL, featuresOf, type CatalogProperty, type SimilarHit, type SimilaritySeed } from "./catalog-search";

/**
 * Fichas de propiedades armadas por el CÓDIGO, no por el modelo.
 *
 * Esta es la garantía de fondo contra las propiedades inventadas: el modelo elige CUÁLES mostrar
 * (por una clave que solo existe si la propiedad salió de la búsqueda) y el texto de la ficha
 * se arma acá con los datos de la base. El modelo no puede poner un precio, unos metros o un
 * barrio en una ficha, porque no escribe las fichas.
 *
 * Solo se muestra lo que está cargado. Un dato vacío no se completa ni se estima: se omite, o se
 * dice "a consultar" cuando es el precio, que es lo primero que el cliente busca.
 */

const OPERATION_LABEL: Record<string, string> = {
  venta: "Venta",
  alquiler: "Alquiler",
  temporario: "Alquiler temporario",
};

const TYPE_LABEL: Record<string, string> = {
  departamento: "Departamento",
  casa: "Casa",
  ph: "PH",
  terreno: "Terreno",
  local: "Local",
  oficina: "Oficina",
  cochera: "Cochera",
  otro: "Propiedad",
};

export function formatPrice(price: number | null, currency: string): string {
  if (price === null) return "Precio a consultar";
  const amount = price.toLocaleString("es-AR", { maximumFractionDigits: 0 });
  return currency === "ARS" ? `$ ${amount}` : `${currency} ${amount}`;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

// Negrita de WhatsApp (*texto*). Instagram y Messenger no la interpretan y mostrarían los
// asteriscos, así que ahí va el texto plano.
const bold = (text: string, channel: Channel) => (channel === "whatsapp" ? `*${text}*` : text);

export function renderCard(p: CatalogProperty, channel: Channel): string {
  const lines: string[] = [];

  lines.push(bold(p.title?.trim() || `${TYPE_LABEL[p.propertyType] ?? "Propiedad"} en ${p.zone ?? "zona a consultar"}`, channel));

  const where = [p.zone, p.city].filter(Boolean).join(", ");
  lines.push(
    [OPERATION_LABEL[p.operation] ?? p.operation, TYPE_LABEL[p.propertyType] ?? p.propertyType, where]
      .filter(Boolean)
      .join(" · "),
  );

  // Precio y características en una línea: es lo que se compara de un vistazo.
  const facts = [formatPrice(p.price, p.currency)];
  if (p.bedrooms !== null && p.bedrooms > 0) facts.push(plural(p.bedrooms, "dormitorio", "dormitorios"));
  if (p.bathrooms !== null && p.bathrooms > 0) facts.push(plural(p.bathrooms, "baño", "baños"));
  if (p.parking !== null && p.parking > 0) facts.push(plural(p.parking, "cochera", "cocheras"));
  if (p.areaM2 !== null && p.areaM2 > 0) facts.push(`${p.areaM2} m²`);
  lines.push(facts.join(" · "));

  // Reservada: se ofrece, pero diciéndolo. Ocultarlo sería venderle algo que quizás no esté.
  if (p.status === "reservada") lines.push("⚠️ Reservada: consultá si sigue disponible");
  // De la red: quién la tiene va en la ficha, armado por código (auditoría H-03), nombrando a la inmobiliaria y la red.
  if (p.network) lines.push(`La tiene ${p.network.ownerName}, una inmobiliaria de la red ${p.network.networkName}`);

  // Un enlace por medio que exista. La ficha completa primero; si no hay, lo que haya. Así lo que
  // el modelo dice que hay ("tiene_video") es exactamente lo que el cliente encuentra abajo.
  if (p.sourceUrl) lines.push(`Ver ficha: ${p.sourceUrl}`);
  else if (p.coverUrl || p.galleryUrls.length) lines.push(`Fotos: ${p.coverUrl ?? p.galleryUrls[0]}`);
  if (p.videoUrl) lines.push(`Video: ${p.videoUrl}`);
  if (p.tour360Url) lines.push(`Tour 360°: ${p.tour360Url}`);

  return lines.join("\n");
}

/** Las fichas elegidas, separadas por una línea en blanco. Máximo 3: más es spam. */
export function renderCards(selected: CatalogProperty[], channel: Channel): string {
  return selected
    .slice(0, 3)
    .map((p) => renderCard(p, channel))
    .join("\n\n");
}

/**
 * Ficha corta de una parecida: «NN % parecida», qué cambia en palabras, quién la tiene y el link. Todo sale de la
 * base y del cálculo de `similarity`; el modelo no escribe nada de esto.
 */
export function renderSimilarCard(
  n: number,
  hit: SimilarHit,
  seed: SimilaritySeed,
  channel: Channel,
  ownName: string | null,
): string {
  const p = hit.property;
  const title = p.title?.trim() || `${TYPE_LABEL[p.propertyType] ?? "Propiedad"} en ${p.zone ?? "zona a consultar"}`;
  const facts: string[] = [];

  if (p.zone) {
    // «Cadaques (Funes Hills)» se lee «Cadaques, Funes Hills» para no anidar paréntesis.
    const zone = p.zone.replace(/\s*\(([^)]*)\)\s*$/, ", $1");
    // Después de «¿y en otra zona?» las vecinas pasan a ser la zona buscada: se las sigue llamando vecinas.
    const misma = seed.excludeZones.length ? `Zona vecina (${zone})` : `Misma zona (${zone})`;
    facts.push(hit.zoneRelation === "misma" ? misma : hit.zoneRelation === "vecina" ? `Zona vecina (${zone})` : `En ${zone}`);
  }
  if (seed.propertyTypes.length && !seed.propertyTypes.includes(p.propertyType)) facts.push(`Es ${TYPE_LABEL[p.propertyType] ?? p.propertyType}`);

  let price = formatPrice(p.price, p.currency);
  if (p.price !== null && seed.priceCap === null && seed.price !== null && seed.price > 0) {
    const d = (p.price - seed.price) / seed.price;
    if (Math.abs(d) >= 0.03) price += ` (${Math.round(Math.abs(d) * 100)} % ${d > 0 ? "más" : "menos"})`;
  } else if (p.price !== null && seed.priceMax !== null && p.price > seed.priceMax) {
    price += " (un poco arriba de tu presupuesto)";
  }
  facts.push(price);

  if (p.bedrooms !== null && p.bedrooms > 0) {
    const ref = seed.bedroomsExact ?? seed.bedrooms;
    const d = ref !== null ? p.bedrooms - ref : seed.bedroomsMin !== null && p.bedrooms < seed.bedroomsMin ? p.bedrooms - seed.bedroomsMin : 0;
    facts.push(`${p.bedrooms} dorm.${d ? ` (${Math.abs(d)} ${d > 0 ? "más" : "menos"})` : ""}`);
  }
  if (seed.bathrooms !== null && p.bathrooms !== null && p.bathrooms < seed.bathrooms) {
    facts.push(plural(seed.bathrooms - p.bathrooms, "baño menos", "baños menos"));
  }
  if (p.areaM2 !== null && p.areaM2 > 0) facts.push(`${p.areaM2} m²`);
  const wanted = [...new Set([...seed.features, ...seed.required])];
  if (wanted.length) {
    const has = featuresOf(p);
    for (const f of wanted) if (has.has(f)) facts.push(FEATURE_LABEL[f]);
  }
  if (p.status === "reservada") facts.push("⚠️ reservada");

  const owner = p.network?.ownerName ?? ownName;
  const link = p.sourceUrl ?? p.coverUrl ?? p.galleryUrls[0] ?? p.tour360Url ?? p.videoUrl;
  const who = [owner ? `La tiene ${owner}` : null, link].filter(Boolean).join(" → ");

  return [`${n}) ${bold(title, channel)} · ${hit.percent} % parecida`, `   ${facts.join(" · ")}`, who ? `   ${who}` : null]
    .filter(Boolean)
    .join("\n");
}

/**
 * Qué se puede afirmar sobre una propiedad en el texto libre.
 * El validador lo usa para saber si un número que escribió el modelo es real.
 */
export function factsOf(p: CatalogProperty) {
  return {
    price: p.price,
    currency: p.currency,
    bedrooms: p.bedrooms,
    bathrooms: p.bathrooms,
    parking: p.parking,
    areaM2: p.areaM2,
    areaCoveredM2: p.areaCoveredM2,
  };
}
