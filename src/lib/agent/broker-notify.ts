import { and, desc, eq, ne, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { channelAccounts, contacts, conversations, messages, organizations, properties } from "@/db/schema";
import { deliverMessage } from "@/lib/inbox/deliver";
import { loadDerivations } from "@/lib/inbox/derivations";
import { computeWindow } from "@/lib/inbox/window";
import { reportIncident } from "@/lib/incidents/report";
import { normalizePhone } from "@/lib/publications/logic";
import { safeError } from "@/lib/safe-error";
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
} from "./triage/broker-handoff";

/**
 * Aviso al corredor a cargo de una propiedad cuando un contacto pide visitarla (etapa 3).
 *
 * Corre en `run.ts` DESPUÉS de mandarle al contacto «un agente se va a poner en contacto», y solo en automático:
 * en borrador no sale nada solo. `compose.ts` no manda nada, así el Laboratorio y la evaluación no le escriben a
 * ningún corredor.
 *
 * Cómo llega al corredor (WhatsApp desde el número de la inmobiliaria):
 *  - Si el corredor le escribió a ese número en las últimas 24 h, va el texto completo con el historial, por
 *    `deliverMessage` (el único camino de salida).
 *  - Si no, Meta solo deja abrir el chat con una plantilla aprobada: se manda la plantilla de utilidad
 *    (`organizations.metadata.derivacion.plantilla`) con nombre, celular, propiedad, enlace y resumen. Esa plantilla
 *    abre un hilo NUEVO, que `deliverMessage` no sabe abrir (necesita una conversación), así que es la única salida
 *    que va directo por `createConversation` de Zernio. Cuando el corredor toca «Ver conversación», su respuesta
 *    abre la ventana y `handleBrokerInbound` le manda el historial completo por `deliverMessage`.
 *
 * La marca queda en `conversations.metadata.derivaciones[<propertyId>]` del hilo del contacto. No se usa
 * `message_derivations` (0026): esa tabla guarda lo que un modelo leyó de un audio o una imagen, es única por
 * mensaje y la bandeja la muestra como lectura del mensaje.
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

/** Todo lo que lleva el aviso de UNA derivación, leído de la base en el momento (el historial puede haber crecido). */
async function loadBrokerInput(db: Db, organizationId: string, conversationId: string, propertyId: string, summary: string) {
  const [conv] = await db.select().from(conversations).where(and(eq(conversations.id, conversationId), eq(conversations.organizationId, organizationId)));
  if (!conv) return null;
  const [[contact], [property], historial] = await Promise.all([
    conv.contactId
      ? db.select({ name: contacts.name, phone: contacts.phone }).from(contacts).where(and(eq(contacts.id, conv.contactId), eq(contacts.organizationId, organizationId)))
      : Promise.resolve([] as { name: string | null; phone: string | null }[]),
    db
      .select({ id: properties.id, externalId: properties.externalId, title: properties.title, sourceUrl: properties.sourceUrl, metadata: properties.metadata })
      .from(properties)
      .where(and(eq(properties.id, propertyId), eq(properties.organizationId, organizationId))),
    loadHistory(db, organizationId, conversationId),
  ]);
  if (!property) return null;
  const input: BrokerMessageInput = {
    contacto: {
      nombre: contact?.name ?? conv.participantName ?? null,
      celular: contact?.phone ?? (conv.channel === "whatsapp" ? conv.participantId : null),
      canal: conv.channel,
      usuario: conv.participantHandle ? `@${conv.participantHandle.replace(/^@/, "")}` : null,
    },
    propiedad: { codigo: property.externalId, titulo: property.title, link: property.sourceUrl },
    resumen: summary,
    historial,
  };
  return { conv, property, input };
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

export type BrokerResult = { estado: DerivationStatus | "ya_derivada"; detalle: string };

/** Qué le queda escrito al equipo en la campanita, según cómo salió el aviso. */
function describe(estado: BrokerResult["estado"], who: string, error?: string | null): string {
  switch (estado) {
    case "enviado":
      return `Aviso con el historial enviado por WhatsApp a ${who}`;
    case "plantilla":
      return `Plantilla de aviso enviada a ${who}; el historial sale cuando toque «Ver conversación»`;
    case "sin_numero":
      return "La propiedad no tiene WhatsApp de corredor ni hay uno de respaldo: avisale vos al corredor";
    case "sin_canal":
      return "No hay una cuenta de WhatsApp conectada para avisarle al corredor: avisale vos";
    case "sin_plantilla":
      return `${who} no le escribió al número en las últimas 24 h y no hay plantilla de aviso configurada: avisale vos`;
    case "ya_derivada":
      return "Esa visita ya estaba derivada al corredor";
    default:
      return `No se pudo avisar a ${who}${error ? ` (${error.slice(0, 120)})` : ""}: avisale vos`;
  }
}

/**
 * Deriva la visita al corredor: marca la conversación y le manda el aviso. Nunca tira: lo que falle queda en la
 * marca, en la campanita (el texto que devuelve) y, si es una falla del sistema, como incidente.
 */
export async function deriveToBroker(input: {
  organizationId: string;
  conversationId: string;
  propertyId: string;
  summary: string;
  triggerMessageId: string;
}): Promise<BrokerResult> {
  const db = getDb();
  const { organizationId, conversationId, propertyId } = input;
  try {
    const loaded = await loadBrokerInput(db, organizationId, conversationId, propertyId, input.summary);
    if (!loaded) return { estado: "error", detalle: describe("error", "el corredor", "no se encontró la conversación o la propiedad") };
    const [org] = await db.select({ metadata: organizations.metadata }).from(organizations).where(eq(organizations.id, organizationId));
    const broker = resolveBroker(loaded.property.metadata, org?.metadata);
    const who = broker ? `${broker.nombre ?? "el corredor"} (+${broker.whatsapp})` : "el corredor";

    const entry: Derivation = {
      propertyId,
      codigo: loaded.property.externalId,
      whatsapp: broker?.whatsapp ?? null,
      nombre: broker?.nombre ?? null,
      origen: broker?.origen ?? null,
      estado: "pendiente",
      resumen: input.summary,
      at: new Date().toISOString(),
      messageId: input.triggerMessageId,
      error: null,
    };
    if (!(await claimMark(db, organizationId, conversationId, entry))) return { estado: "ya_derivada", detalle: describe("ya_derivada", who) };

    const finish = async (estado: DerivationStatus, error: string | null = null): Promise<BrokerResult> => {
      await writeMark(db, conversationId, { ...entry, estado, error });
      return { estado, detalle: describe(estado, who, error) };
    };

    if (!broker) return finish("sin_numero");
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
 * Entró un mensaje: si es de un corredor (un número cargado como corredor o de respaldo), el bot NO le contesta,
 * y si tenía avisos por plantilla esperando, ahora que la ventana está abierta se le manda cada historial.
 * Devuelve true si era un corredor (el triaje no corre).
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
