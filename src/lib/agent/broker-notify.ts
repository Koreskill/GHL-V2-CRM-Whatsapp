import { alias } from "drizzle-orm/pg-core";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { getDb } from "@/db";
import {
  channelAccounts,
  contacts,
  conversations,
  deals,
  messages,
  networkMembers,
  networkPropertyListings,
  networks,
  organizations,
  properties,
  visitEvents,
  visits,
} from "@/db/schema";
import { readAttribution } from "@/lib/inbox/attribution";
import { deliverMessage } from "@/lib/inbox/deliver";
import { loadDerivations } from "@/lib/inbox/derivations";
import { computeWindow } from "@/lib/inbox/window";
import { reportIncident } from "@/lib/incidents/report";
import { createPresentation, requestVisit } from "@/lib/presentations/queries";
import { normalizePhone } from "@/lib/publications/logic";
import { safeError } from "@/lib/safe-error";
import { APP_TIME_ZONE } from "@/lib/tz";
import { createConversation } from "@/lib/zernio/inbox";
import {
  brokerTemplateParams,
  buildBrokerMessage,
  readDerivationSettings,
  resolveBroker,
  type BrokerMessageInput,
  type Derivation,
  type DerivationStatus,
  type HistoryLine,
  type NetworkMark,
} from "./triage/broker-handoff";
import { formatPrice } from "./triage/listing-cards";
import { markPropertyShown } from "./triage/tags";

/**
 * Aviso al corredor a cargo de una propiedad cuando un contacto pide visitarla (etapa 3) o, si la propiedad es de la
 * red, a la inmobiliaria dueña (etapa e1 de Cowin, 11/12).
 *
 * Corre en `run.ts` DESPUÉS de mandarle al contacto «un agente se va a poner en contacto», y solo en automático:
 * en borrador no sale nada solo. `compose.ts` no manda nada, así el Laboratorio y la evaluación no le escriben a
 * ningún corredor.
 *
 * Destino y remitente van por separado:
 *  - Destino: el corredor de la propiedad; si no tiene, el WhatsApp de respaldo de la inmobiliaria DUEÑA (la propia,
 *    o la dueña de la publicación de la red); si no hay ninguno, la campanita del bot dice «falta el número».
 *  - Remitente: siempre la cuenta de WhatsApp de la inmobiliaria del bot (Cowin), con su plantilla: las plantillas de
 *    Meta viven en la cuenta que envía.
 *
 * Cómo llega:
 *  - Si el corredor le escribió a ese número en las últimas 24 h, va el texto completo con el historial, por
 *    `deliverMessage` (el único camino de salida).
 *  - Si no, Meta solo deja abrir el chat con una plantilla aprobada: se manda la plantilla de utilidad
 *    (`organizations.metadata.derivacion.plantilla` del bot) con nombre, celular, propiedad, enlace y resumen. Esa
 *    plantilla abre un hilo NUEVO, que `deliverMessage` no sabe abrir (necesita una conversación), así que es la única
 *    salida que va directo por `createConversation` de Zernio. Cuando el corredor toca «Ver conversación», su respuesta
 *    abre la ventana y `handleBrokerInbound` le manda el historial completo por `deliverMessage`.
 *
 * La marca queda en `conversations.metadata.derivaciones[<id>]` del hilo del contacto (id de la propiedad o de la
 * publicación de la red). No se usa `message_derivations` (0026): esa tabla guarda lo que un modelo leyó de un audio
 * o una imagen, es única por mensaje y la bandeja la muestra como lectura del mensaje.
 */

type Db = ReturnType<typeof getDb>;

// Los últimos 120 mensajes: alcanzan para cualquier consulta y no le llegan al corredor 15 mensajes seguidos.
const HISTORY_MAX = 120;

/** Historial completo del hilo, con lo que se leyó de audios e imágenes. */
async function loadHistory(db: Db, organizationId: string, conversationId: string): Promise<HistoryLine[]> {
  const rows = await db
    .select({ id: messages.id, direction: messages.direction, body: messages.body, type: messages.type, sentAt: messages.sentAt, rawPayload: messages.rawPayload })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.organizationId, organizationId), ne(messages.status, "failed")))
    .orderBy(desc(messages.sentAt))
    .limit(HISTORY_MAX)
    .then((r) => r.reverse());
  const derived = await loadDerivations(organizationId, rows.filter((r) => !r.body?.trim()).map((r) => r.id)).catch(() => new Map());
  return rows.map((r) => {
    const read = derived.get(r.id);
    const texto = r.body?.trim() || (read ? `[${read.kind === "transcripcion" ? "audio" : "imagen"}] ${read.text}` : `[${r.type}]`);
    const source = (r.rawPayload as { source?: string } | null)?.source;
    const de: HistoryLine["de"] = r.direction === "inbound" ? "contacto" : source === "agent" ? "asistente" : "inmobiliaria";
    return { de, texto, at: r.sentAt };
  });
}

/** La propiedad a derivar: dónde está, quién es la dueña y con qué metadata se busca el corredor. */
type Target = {
  /** Propiedad propia, o la de origen (en la dueña) si es de la red. */
  propertyId: string;
  externalId: string | null;
  title: string | null;
  sourceUrl: string | null;
  price: string | null;
  metadata: unknown;
  ownerOrganizationId: string;
  ownerMetadata: unknown;
  red: { listingId: string; networkId: string; networkName: string; ownerName: string } | null;
};

/**
 * `key` es el id de una propiedad de la inmobiliaria del bot o el de una publicación de una red donde el bot es
 * miembro activo. Una publicación nunca es de la misma inmobiliaria: eso sería una propiedad propia.
 */
async function loadTarget(db: Db, organizationId: string, key: string): Promise<Target | null> {
  const [own] = await db
    .select({ id: properties.id, externalId: properties.externalId, title: properties.title, sourceUrl: properties.sourceUrl, price: properties.price, currency: properties.currency, metadata: properties.metadata })
    .from(properties)
    .where(and(eq(properties.id, key), eq(properties.organizationId, organizationId)));
  if (own) {
    const [org] = await db.select({ metadata: organizations.metadata }).from(organizations).where(eq(organizations.id, organizationId));
    return {
      propertyId: own.id,
      externalId: own.externalId,
      title: own.title,
      sourceUrl: own.sourceUrl,
      price: own.price === null ? null : formatPrice(Number(own.price), own.currency),
      metadata: own.metadata,
      ownerOrganizationId: organizationId,
      ownerMetadata: org?.metadata,
      red: null,
    };
  }

  const me = alias(networkMembers, "me");
  const [row] = await db
    .select({
      listingId: networkPropertyListings.id,
      networkId: networkPropertyListings.networkId,
      networkName: networks.name,
      presentationLink: networkPropertyListings.presentationLink,
      listingPrice: networkPropertyListings.price,
      listingCurrency: networkPropertyListings.currency,
      ownerOrganizationId: networkPropertyListings.ownerOrganizationId,
      ownerName: organizations.name,
      ownerMetadata: organizations.metadata,
      propertyId: properties.id,
      externalId: properties.externalId,
      title: properties.title,
      sourceUrl: properties.sourceUrl,
      metadata: properties.metadata,
    })
    .from(networkPropertyListings)
    .innerJoin(networks, eq(networks.id, networkPropertyListings.networkId))
    .innerJoin(me, and(eq(me.networkId, networkPropertyListings.networkId), eq(me.organizationId, organizationId), eq(me.status, "activa")))
    .innerJoin(organizations, eq(organizations.id, networkPropertyListings.ownerOrganizationId))
    .innerJoin(properties, and(eq(properties.id, networkPropertyListings.propertyId), eq(properties.organizationId, networkPropertyListings.ownerOrganizationId)))
    .where(and(eq(networkPropertyListings.id, key), ne(networkPropertyListings.ownerOrganizationId, organizationId)));
  if (!row) return null;
  // El enlace es el mismo que vio el prospecto en la ficha (el de la publicación); si no hay, el de la propiedad.
  const link = [row.presentationLink, row.sourceUrl].find((u) => u && /^https:\/\//i.test(u)) ?? null;
  return {
    propertyId: row.propertyId,
    externalId: row.externalId,
    title: row.title,
    sourceUrl: link,
    price: row.listingPrice === null ? null : formatPrice(Number(row.listingPrice), row.listingCurrency),
    metadata: row.metadata,
    ownerOrganizationId: row.ownerOrganizationId,
    ownerMetadata: row.ownerMetadata,
    red: { listingId: row.listingId, networkId: row.networkId, networkName: row.networkName, ownerName: row.ownerName },
  };
}

const firstContactAt = (d: Date) =>
  new Intl.DateTimeFormat("es-AR", { timeZone: APP_TIME_ZONE, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(d);

/** Todo lo que lleva el aviso de UNA derivación, leído de la base en el momento (el historial puede haber crecido). */
async function loadBrokerInput(db: Db, organizationId: string, conversationId: string, key: string, summary: string, quiere: string | null = null) {
  const [conv] = await db.select().from(conversations).where(and(eq(conversations.id, conversationId), eq(conversations.organizationId, organizationId)));
  if (!conv) return null;
  const [[contact], target, historial] = await Promise.all([
    conv.contactId
      ? db
          .select({ name: contacts.name, phone: contacts.phone, temperature: contacts.temperature })
          .from(contacts)
          .where(and(eq(contacts.id, conv.contactId), eq(contacts.organizationId, organizationId)))
      : Promise.resolve([] as { name: string | null; phone: string | null; temperature: "frio" | "tibio" | "caliente" | null }[]),
    loadTarget(db, organizationId, key),
    loadHistory(db, organizationId, conversationId),
  ]);
  if (!target) return null;
  const ad = readAttribution(conv.metadata);
  const first = historial.find((m) => m.de === "contacto");
  const origen = [ad ? (ad.title ? `anuncio «${ad.title}»` : "anuncio") : null, first ? firstContactAt(first.at) : null].filter(Boolean).join(" · ") || null;
  const input: BrokerMessageInput = {
    contacto: {
      nombre: contact?.name ?? conv.participantName ?? null,
      celular: contact?.phone ?? (conv.channel === "whatsapp" ? conv.participantId : null),
      canal: conv.channel,
      usuario: conv.participantHandle ? `@${conv.participantHandle.replace(/^@/, "")}` : null,
    },
    propiedad: { codigo: target.externalId, titulo: target.title, link: target.sourceUrl, precio: target.price },
    resumen: summary,
    historial,
    red: target.red ? { networkName: target.red.networkName } : null,
    quiere,
    origen,
    calificacion: contact?.temperature ?? null,
  };
  return { conv, target, input };
}

/** La cuenta de WhatsApp conectada de la inmobiliaria: la del hilo si es de WhatsApp, si no la primera. */
async function whatsappAccount(db: Db, organizationId: string, preferredId: string | null) {
  const rows = await db
    .select({ id: channelAccounts.id, externalId: channelAccounts.externalId, handle: channelAccounts.handle, name: channelAccounts.name })
    .from(channelAccounts)
    .where(and(eq(channelAccounts.organizationId, organizationId), eq(channelAccounts.channel, "whatsapp"), eq(channelAccounts.status, "connected")));
  return rows.find((r) => r.id === preferredId) ?? rows[0] ?? null;
}

/** El hilo de la inmobiliaria con ese número (el corredor ya le escribió alguna vez), o null. */
async function brokerConversation(db: Db, organizationId: string, accountId: string, phone: string) {
  const [row] = await db
    .select({ id: conversations.id, lastInboundAt: conversations.lastInboundAt })
    .from(conversations)
    .leftJoin(contacts, eq(contacts.id, conversations.contactId))
    .where(
      and(
        eq(conversations.organizationId, organizationId),
        eq(conversations.channel, "whatsapp"),
        eq(conversations.channelAccountId, accountId),
        sql`(regexp_replace(coalesce(${conversations.participantId}, ''), '\\D', '', 'g') = ${phone} or regexp_replace(coalesce(${contacts.phone}, ''), '\\D', '', 'g') = ${phone})`,
      ),
    )
    .orderBy(sql`${conversations.lastInboundAt} desc nulls last`)
    .limit(1);
  return row ?? null;
}

/** Escribe (o reescribe) la marca de UNA propiedad. Atómico: no pisa las demás derivaciones del hilo. */
async function writeMark(db: Db, conversationId: string, entry: Derivation) {
  await db.execute(sql`
    update conversations
    set metadata = jsonb_set(
          coalesce(metadata, '{}'::jsonb) || jsonb_build_object('derivaciones', coalesce(metadata->'derivaciones', '{}'::jsonb)),
          array['derivaciones', ${entry.propertyId}::text], ${JSON.stringify(entry)}::jsonb, true),
        updated_at = now()
    where id = ${conversationId}
  `);
}

/** Reclama la derivación: si otra corrida ya la marcó para esa propiedad, no se avisa dos veces. */
async function claimMark(db: Db, organizationId: string, conversationId: string, entry: Derivation): Promise<boolean> {
  const rows = await db.execute<{ id: string }>(sql`
    update conversations
    set metadata = jsonb_set(
          coalesce(metadata, '{}'::jsonb) || jsonb_build_object('derivaciones', coalesce(metadata->'derivaciones', '{}'::jsonb)),
          array['derivaciones', ${entry.propertyId}::text], ${JSON.stringify(entry)}::jsonb, true),
        updated_at = now()
    where id = ${conversationId} and organization_id = ${organizationId}
      and not (coalesce(metadata->'derivaciones', '{}'::jsonb) ? ${entry.propertyId})
    returning id
  `);
  return rows.length > 0;
}

async function sendFullText(conversationId: string, organizationId: string, parts: string[], key: string) {
  for (const [i, text] of parts.entries()) {
    const sent = await deliverMessage(conversationId, { text, source: "agent", organizationId, idempotencyKey: `${key}:${i}` });
    if (!sent.ok) return sent.error;
  }
  return null;
}

// ─── Registro de una derivación de la red (sin migración) ───────────────────

/** La oportunidad abierta del contacto en esa inmobiliaria, o una nueva. Una sola: no se duplica. */
async function openDeal(db: Db, input: { organizationId: string; contactId: string; conversationId: string | null; title: string | null; metadata: Record<string, unknown> }) {
  const [open] = await db
    .select({ id: deals.id })
    .from(deals)
    .where(and(eq(deals.contactId, input.contactId), eq(deals.organizationId, input.organizationId), eq(deals.status, "abierta")))
    .orderBy(desc(deals.updatedAt))
    .limit(1);
  if (open) return open.id;
  const [created] = await db
    .insert(deals)
    .values({ organizationId: input.organizationId, contactId: input.contactId, conversationId: input.conversationId, stage: "prospecto", title: input.title, metadata: input.metadata })
    .returning({ id: deals.id });
  return created.id;
}

const appendDealNote = (db: Db, organizationId: string, dealId: string, note: string) =>
  db.execute(sql`
    update deals set notes = left(concat_ws(E'\n', nullif(notes, ''), ${note}), 4000), updated_at = now()
    where id = ${dealId} and organization_id = ${organizationId}
  `);

/**
 * El contacto en la inmobiliaria dueña: el de una derivación anterior de este mismo hilo a esa dueña, o el que tenga
 * ese celular, o uno nuevo. Sin celular (Instagram) se crea con el nombre y el usuario.
 */
async function ownerContact(db: Db, ownerOrgId: string, conversationMeta: unknown, c: BrokerMessageInput["contacto"]): Promise<string> {
  const previous = Object.values(((conversationMeta ?? {}) as { derivaciones?: Record<string, Derivation> }).derivaciones ?? {}).find(
    (d) => d.red?.ownerOrganizationId === ownerOrgId && d.red.registro?.ownerContactId,
  )?.red?.registro?.ownerContactId;
  if (previous) {
    const [still] = await db.select({ id: contacts.id }).from(contacts).where(and(eq(contacts.id, previous), eq(contacts.organizationId, ownerOrgId)));
    if (still) return still.id;
  }
  const phone = normalizePhone(c.celular);
  if (phone) {
    const [byPhone] = await db
      .select({ id: contacts.id })
      .from(contacts)
      .where(and(eq(contacts.organizationId, ownerOrgId), sql`regexp_replace(coalesce(${contacts.phone}, ''), '\\D', '', 'g') = ${phone}`))
      .orderBy(desc(contacts.updatedAt))
      .limit(1);
    if (byPhone) return byPhone.id;
  }
  const name = [c.nombre?.trim() || null, !phone && c.usuario ? c.usuario : null].filter(Boolean).join(" ") || "Interesado de la red";
  const [created] = await db
    .insert(contacts)
    .values({ organizationId: ownerOrgId, name: name.slice(0, 120), phone: phone ? `+${phone}` : null })
    .returning({ id: contacts.id });
  return created.id;
}

/**
 * Deja la derivación de la red registrada en las dos inmobiliarias. Cada parte por separado: si una falla, las otras
 * igual quedan, y el error va a la marca y a Incidentes. Nunca frena el aviso.
 *  - Bot (Cowin): presentación de la red con la visita solicitada (`property_presentations`) y oportunidad del contacto.
 *  - Dueña: contacto (por celular), oportunidad, la propiedad de origen en la oportunidad y visita «solicitada» con
 *    origen «Red <nombre>».
 */
async function registerNetworkLead(
  db: Db,
  input: { organizationId: string; botName: string; conv: typeof conversations.$inferSelect; target: Target & { red: NonNullable<Target["red"]> }; contacto: BrokerMessageInput["contacto"]; summary: string; triggerMessageId: string },
): Promise<NonNullable<NetworkMark["registro"]>> {
  const { organizationId, conv, target } = input;
  const red = `Red ${target.red.networkName}`;
  const titulo = target.title?.trim() || "propiedad sin título";
  const registro: NonNullable<NetworkMark["registro"]> = { presentationId: null, dealId: null, ownerContactId: null, ownerDealId: null, ownerVisitId: null, error: null };
  const errors: string[] = [];
  const step = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      errors.push(`${name}: ${safeError(err)}`);
    }
  };

  if (conv.contactId) {
    const contactId = conv.contactId;
    await step("presentación", async () => {
      const created = await createPresentation(organizationId, { networkPropertyListingId: target.red.listingId, prospectContactId: contactId });
      if (!created.ok) throw new Error(created.error);
      registro.presentationId = created.presentation.id;
      await requestVisit(organizationId, created.presentation.id);
    });
    await step("oportunidad", async () => {
      registro.dealId = await openDeal(db, { organizationId, contactId, conversationId: conv.id, title: null, metadata: {} });
      await appendDealNote(db, organizationId, registro.dealId, `${red}: derivado a ${target.red.ownerName} por «${titulo}» (${firstContactAt(new Date())}).`);
    });
  }

  await step("contacto en la dueña", async () => {
    registro.ownerContactId = await ownerContact(db, target.ownerOrganizationId, conv.metadata, input.contacto);
  });
  if (registro.ownerContactId) {
    const ownerContactId = registro.ownerContactId;
    const origen = { red, presentadoPor: input.botName, presentationId: registro.presentationId, conversationId: null, messageId: null, por: "agente" };
    await step("oportunidad en la dueña", async () => {
      registro.ownerDealId = await openDeal(db, { organizationId: target.ownerOrganizationId, contactId: ownerContactId, conversationId: null, title: `${red}: ${titulo}`.slice(0, 200), metadata: { origen } });
      await markPropertyShown({ organizationId: target.ownerOrganizationId, dealId: registro.ownerDealId, propertyId: target.propertyId });
    });
    if (registro.ownerDealId) {
      const dealId = registro.ownerDealId;
      await step("visita en la dueña", async () => {
        const note = `Llegó por la ${red} (lo pasó ${input.botName}). ${input.summary}`.slice(0, 2000);
        const [existing] = await db
          .select({ id: visits.id, notes: visits.notes })
          .from(visits)
          .where(and(eq(visits.dealId, dealId), eq(visits.propertyId, target.propertyId), eq(visits.organizationId, target.ownerOrganizationId), inArray(visits.status, ["solicitada", "agendada"])))
          .limit(1);
        if (existing) {
          await db.update(visits).set({ notes: [existing.notes, note].filter(Boolean).join("\n").slice(0, 2000) }).where(eq(visits.id, existing.id));
          registro.ownerVisitId = existing.id;
          return;
        }
        const [visit] = await db
          .insert(visits)
          .values({
            organizationId: target.ownerOrganizationId,
            dealId,
            contactId: ownerContactId,
            propertyId: target.propertyId,
            propertyPresentationId: registro.presentationId,
            status: "solicitada",
            notes: note,
            metadata: { origen },
          })
          .returning({ id: visits.id });
        registro.ownerVisitId = visit.id;
        await db
          .insert(visitEvents)
          .values({ organizationId: target.ownerOrganizationId, visitId: visit.id, action: "solicitada", toValue: `por ${red}` })
          .catch(() => {});
      });
    }
  }

  if (errors.length) {
    registro.error = errors.join(" | ").slice(0, 500);
    await reportIncident({
      organizationId,
      module: "agente",
      key: "derivacion-red-registro",
      message: `No se pudo registrar completa una derivación de la ${red} a ${target.red.ownerName}`,
      detail: registro.error,
      severity: "advertencia",
      context: { listingId: target.red.listingId, triggerMessageId: input.triggerMessageId },
    });
  }
  return registro;
}

export type BrokerResult = { estado: DerivationStatus | "ya_derivada"; detalle: string };

/** Qué le queda escrito al equipo en la campanita, según cómo salió el aviso. `owner` = dueña, si es de la red. */
function describe(estado: BrokerResult["estado"], who: string, error?: string | null, owner?: string | null): string {
  const notify = owner ? `avisale vos a ${owner}` : "avisale vos al corredor";
  switch (estado) {
    case "enviado":
      return `Aviso con el historial enviado por WhatsApp a ${who}`;
    case "plantilla":
      return `Plantilla de aviso enviada a ${who}; el historial sale cuando toque «Ver conversación»`;
    case "sin_numero":
      return owner
        ? `Falta el número de ${owner}: la propiedad no tiene WhatsApp de corredor y ${owner} no cargó un WhatsApp de respaldo. ${notify}`
        : "La propiedad no tiene WhatsApp de corredor ni hay uno de respaldo: avisale vos al corredor";
    case "sin_canal":
      return `No hay una cuenta de WhatsApp conectada para avisarle al corredor: ${notify}`;
    case "sin_plantilla":
      return `${who} no le escribió al número en las últimas 24 h y no hay plantilla de aviso configurada: ${notify}`;
    case "ya_derivada":
      return "Esa visita ya estaba derivada al corredor";
    default:
      return `No se pudo avisar a ${who}${error ? ` (${error.slice(0, 120)})` : ""}: ${notify}`;
  }
}

/**
 * Deriva la visita al corredor: marca la conversación, registra (si es de la red) y le manda el aviso. Nunca tira: lo
 * que falle queda en la marca, en la campanita (el texto que devuelve) y, si es una falla del sistema, como incidente.
 */
export async function deriveToBroker(input: {
  organizationId: string;
  conversationId: string;
  /** Id de la propiedad propia o de la publicación de la red. */
  propertyId: string;
  summary: string;
  triggerMessageId: string;
  /** Qué pidió («visitarla», «hablar con un agente»): va en el aviso. */
  quiere?: string | null;
}): Promise<BrokerResult> {
  const db = getDb();
  const { organizationId, conversationId, propertyId } = input;
  try {
    const loaded = await loadBrokerInput(db, organizationId, conversationId, propertyId, input.summary, input.quiere ?? null);
    if (!loaded) return { estado: "error", detalle: describe("error", "el corredor", "no se encontró la conversación o la propiedad") };
    const { target } = loaded;
    const [org] = await db.select({ name: organizations.name, metadata: organizations.metadata }).from(organizations).where(eq(organizations.id, organizationId));
    // Corredor de la propiedad (de origen, si es de la red) → respaldo de la inmobiliaria dueña.
    const broker = resolveBroker(target.metadata, target.ownerMetadata);
    const owner = target.red?.ownerName ?? null;
    const who = broker ? `${broker.nombre ?? (owner ? `el corredor de ${owner}` : "el corredor")} (+${broker.whatsapp})` : (owner ?? "el corredor");

    const entry: Derivation = {
      propertyId,
      codigo: target.externalId,
      whatsapp: broker?.whatsapp ?? null,
      nombre: broker?.nombre ?? null,
      origen: broker?.origen ?? null,
      estado: "pendiente",
      resumen: input.summary,
      at: new Date().toISOString(),
      messageId: input.triggerMessageId,
      error: null,
      red: target.red
        ? {
            networkId: target.red.networkId,
            networkName: target.red.networkName,
            ownerOrganizationId: target.ownerOrganizationId,
            ownerName: target.red.ownerName,
            propertyId: target.propertyId,
            registro: null,
          }
        : null,
    };
    if (!(await claimMark(db, organizationId, conversationId, entry))) return { estado: "ya_derivada", detalle: describe("ya_derivada", who) };

    // Registro doble (solo red): queda aunque el aviso no salga, así nadie pierde el interesado.
    if (target.red && entry.red) {
      entry.red.registro = await registerNetworkLead(db, {
        organizationId,
        botName: org?.name ?? "la red",
        conv: loaded.conv,
        target: { ...target, red: target.red },
        contacto: loaded.input.contacto,
        summary: input.summary,
        triggerMessageId: input.triggerMessageId,
      });
      await writeMark(db, conversationId, entry);
    }

    const finish = async (estado: DerivationStatus, error: string | null = null): Promise<BrokerResult> => {
      await writeMark(db, conversationId, { ...entry, estado, error });
      return { estado, detalle: describe(estado, who, error, owner) };
    };

    if (!broker) return finish("sin_numero");
    // Siempre desde la cuenta del bot: es la que habló con el prospecto y la que tiene la plantilla.
    const account = await whatsappAccount(db, organizationId, loaded.conv.channel === "whatsapp" ? loaded.conv.channelAccountId : null);
    if (!account) return finish("sin_canal");
    // El respaldo no puede ser el mismo número del bot: se estaría escribiendo a sí mismo.
    if ([account.handle, account.name].some((v) => normalizePhone(v) === broker.whatsapp)) {
      return finish("error", "el WhatsApp del corredor es el mismo número de la inmobiliaria");
    }

    const key = `corredor:${conversationId}:${propertyId}`;
    const existing = await brokerConversation(db, organizationId, account.id, broker.whatsapp);
    if (existing && computeWindow("whatsapp", existing.lastInboundAt).state === "open") {
      const error = await sendFullText(existing.id, organizationId, buildBrokerMessage(loaded.input), key);
      return finish(error ? "error" : "enviado", error);
    }

    // La plantilla es la de la cuenta que envía (la del bot), aunque el corredor sea de otra inmobiliaria.
    const settings = readDerivationSettings(org?.metadata);
    if (!settings.plantilla) return finish("sin_plantilla");
    const sent = await createConversation(
      {
        accountId: account.externalId,
        participantId: broker.whatsapp,
        templateName: settings.plantilla,
        templateLanguage: settings.idioma,
        templateParams: brokerTemplateParams(loaded.input),
      },
      key,
    );
    if (!sent.success) {
      const error = [sent.error.code, sent.error.message].filter(Boolean).join(" · ");
      await reportIncident({
        organizationId,
        module: "mensajeria",
        key: "aviso-corredor",
        message: "No se pudo mandar la plantilla de aviso al corredor",
        detail: error,
        context: { plantilla: settings.plantilla, idioma: settings.idioma },
      });
      return finish("error", error);
    }
    return finish("plantilla");
  } catch (err) {
    await reportIncident({ organizationId, module: "agente", key: "aviso-corredor", message: "Falló la derivación de una visita al corredor", detail: err });
    return { estado: "error", detalle: describe("error", "el corredor", safeError(err)) };
  }
}

/**
 * Entró un mensaje: si es de un corredor (un número cargado como corredor o de respaldo, o uno al que este número ya le
 * derivó algo, como el corredor de una inmobiliaria de la red), el bot NO le contesta, y si tenía avisos por plantilla
 * esperando, ahora que la ventana está abierta se le manda cada historial. Devuelve true si era un corredor.
 */
export async function handleBrokerInbound(organizationId: string, conversationId: string): Promise<boolean> {
  const db = getDb();
  const [conv] = await db
    .select({ channel: conversations.channel, participantId: conversations.participantId, contactPhone: contacts.phone })
    .from(conversations)
    .leftJoin(contacts, eq(contacts.id, conversations.contactId))
    .where(and(eq(conversations.id, conversationId), eq(conversations.organizationId, organizationId)));
  if (!conv || conv.channel !== "whatsapp") return false;
  const phone = normalizePhone(conv.participantId) ?? normalizePhone(conv.contactPhone);
  if (!phone) return false;

  const [hit] = await db.execute<{ is_broker: boolean }>(sql`
    select (
      exists (select 1 from properties where organization_id = ${organizationId} and regexp_replace(coalesce(metadata->'corredor'->>'whatsapp', ''), '\\D', '', 'g') = ${phone})
      or exists (select 1 from organizations where id = ${organizationId} and regexp_replace(coalesce(metadata->'derivacion'->>'whatsapp', ''), '\\D', '', 'g') = ${phone})
      or exists (
        select 1 from conversations c, jsonb_each(coalesce(c.metadata->'derivaciones', '{}'::jsonb)) e
        where c.organization_id = ${organizationId} and e.value->>'whatsapp' = ${phone}
      )
    ) as is_broker
  `);
  if (!hit?.is_broker) return false;

  // Avisos por plantilla que esperaban que el corredor abriera la ventana.
  const pending = await db.execute<{ id: string; property_id: string; resumen: string | null }>(sql`
    select c.id, e.key as property_id, e.value->>'resumen' as resumen
    from conversations c, jsonb_each(coalesce(c.metadata->'derivaciones', '{}'::jsonb)) e
    where c.organization_id = ${organizationId} and e.value->>'whatsapp' = ${phone} and e.value->>'estado' = 'plantilla'
    order by e.value->>'at'
    limit 10
  `);
  for (const p of pending) {
    try {
      const loaded = await loadBrokerInput(db, organizationId, p.id, p.property_id, p.resumen ?? "Pidió visitar esta propiedad.");
      if (!loaded) continue;
      const mark = (loaded.conv.metadata as { derivaciones?: Record<string, Derivation> }).derivaciones?.[p.property_id];
      if (!mark) continue;
      const error = await sendFullText(conversationId, organizationId, buildBrokerMessage(loaded.input), `corredor:${p.id}:${p.property_id}:historial`);
      await writeMark(db, p.id, { ...mark, estado: error ? "error" : "enviado", error });
    } catch (err) {
      await reportIncident({ organizationId, module: "mensajeria", key: "aviso-corredor-historial", message: "No se pudo mandar el historial al corredor", detail: err });
    }
  }
  return true;
}
