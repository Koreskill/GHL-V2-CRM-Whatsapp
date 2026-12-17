import { and, desc, eq, ilike, or, sql, type SQL } from "drizzle-orm";
import { getDb } from "@/db";
import { contacts, conversations, messageDerivations, messages, type Channel } from "@/db/schema";
import { originLabel, readAttribution, type AdOrigin, type OriginKind } from "./attribution";
import { attachmentsFromPayload, type MediaKind } from "./media";
import { computeWindow, type MessagingWindow } from "./window";

export type ConversationListItem = {
  id: string;
  channel: Channel;
  name: string;
  handle: string | null;
  phone: string | null;
  picture: string | null;
  lastMessageAt: string | null;
  unreadCount: number;
  preview: string | null;
  previewDirection: "inbound" | "outbound" | null;
  status: string;
  /** Anuncio o enlace de origen, resumido para la lista. */
  origin: { kind: OriginKind; label: string } | null;
};

// En la lista solo viaja el JSON de `attribution` (como texto: el driver no parsea jsonb en una expresión suelta).
function originFromJson(json: string | null): AdOrigin | null {
  if (!json) return null;
  try {
    return readAttribution({ attribution: JSON.parse(json) });
  } catch {
    return null;
  }
}

const summarizeOrigin = (o: AdOrigin | null) => (o ? { kind: o.kind, label: originLabel(o) } : null);

export async function listConversations(orgId: string, filters: { channel?: Channel; q?: string; limit?: number; tab?: "desactivas" | "activas" | "delegadas" | "archivadas" }) {
  const db = getDb();
  const where: SQL[] = [eq(conversations.organizationId, orgId)];
  // La pestaña es el estado operativo del hilo. "Delegadas" no lista conversaciones propias: son solicitudes de la red.
  if (filters.tab === "desactivas") where.push(eq(conversations.status, "desactiva"));
  else if (filters.tab === "archivadas") where.push(eq(conversations.status, "archivada"));
  else where.push(eq(conversations.status, "activa"));
  if (filters.channel) where.push(eq(conversations.channel, filters.channel));
  const q = filters.q?.trim();
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    where.push(
      or(
        ilike(conversations.participantName, like),
        ilike(conversations.participantHandle, like),
        ilike(conversations.participantId, like),
        ilike(contacts.name, like),
        ilike(contacts.phone, like),
      )!,
    );
  }

  // Última vista previa por conversación con LATERAL: una sola consulta, sin N+1.
  const last = sql`lateral (
    select m.body, m.direction from ${messages} m
    where m.conversation_id = ${conversations.id}
    order by m.sent_at desc limit 1
  ) as last`;

  const rows = await db
    .select({
      id: conversations.id,
      channel: conversations.channel,
      participantName: conversations.participantName,
      participantHandle: conversations.participantHandle,
      participantId: conversations.participantId,
      participantPicture: conversations.participantPicture,
      contactName: contacts.name,
      contactPhone: contacts.phone,
      lastMessageAt: conversations.lastMessageAt,
      unreadCount: conversations.unreadCount,
      status: conversations.status,
      preview: sql<string | null>`last.body`,
      previewDirection: sql<"inbound" | "outbound" | null>`last.direction`,
      attribution: sql<string | null>`${conversations.metadata}->>'attribution'`,
    })
    .from(conversations)
    .leftJoin(contacts, eq(contacts.id, conversations.contactId))
    .leftJoin(last, sql`true`)
    .where(where.length ? and(...where) : undefined)
    .orderBy(sql`${conversations.lastMessageAt} desc nulls last`)
    .limit(filters.limit ?? 100);

  return rows.map<ConversationListItem>((r) => ({
    id: r.id,
    channel: r.channel,
    name: r.contactName ?? r.participantName ?? r.participantHandle ?? r.participantId ?? "Sin nombre",
    handle: r.participantHandle,
    phone: r.channel === "whatsapp" ? (r.contactPhone ?? (r.participantId && /^\d{8,15}$/.test(r.participantId) ? `+${r.participantId}` : null)) : null,
    picture: r.participantPicture,
    lastMessageAt: r.lastMessageAt?.toISOString() ?? null,
    unreadCount: r.unreadCount,
    status: r.status,
    preview: r.preview,
    previewDirection: r.previewDirection,
    origin: summarizeOrigin(originFromJson(r.attribution)),
  }));
}

export async function countConversations(orgId: string) {
  const [row] = await getDb()
    .select({ n: sql<number>`count(*)::int` })
    .from(conversations)
    .where(eq(conversations.organizationId, orgId));
  return row.n;
}

export type ConversationDetail = ConversationListItem & {
  contactId: string | null;
  /** Nombre de la inmobiliaria de origen si es un expediente delegado (solo lectura). */
  delegatedFrom: string | null;
  aiEnabled: boolean;
  window: MessagingWindow;
  /** Detalle del anuncio o enlace de origen (la lista solo trae el resumen en `origin`). */
  adOrigin: AdOrigin | null;
};

export async function getConversation(id: string, orgId: string): Promise<ConversationDetail | null> {
  const db = getDb();
  const [r] = await db
    .select({ conv: conversations, contactName: contacts.name, contactPhone: contacts.phone })
    .from(conversations)
    .leftJoin(contacts, eq(contacts.id, conversations.contactId))
    .where(and(eq(conversations.id, id), eq(conversations.organizationId, orgId)));
  if (!r) return null;
  const c = r.conv;
  const adOrigin = readAttribution(c.metadata);
  return {
    id: c.id,
    channel: c.channel,
    name: r.contactName ?? c.participantName ?? c.participantHandle ?? c.participantId ?? "Sin nombre",
    handle: c.participantHandle,
    phone: c.channel === "whatsapp" ? (r.contactPhone ?? (c.participantId && /^\d{8,15}$/.test(c.participantId) ? `+${c.participantId}` : null)) : null,
    picture: c.participantPicture,
    lastMessageAt: c.lastMessageAt?.toISOString() ?? null,
    unreadCount: c.unreadCount,
    status: c.status,
    preview: null,
    previewDirection: null,
    contactId: c.contactId,
    delegatedFrom: ((c.metadata as Record<string, { fromOrganization?: string } | undefined>)?.delegation?.fromOrganization as string | undefined) ?? null,
    aiEnabled: c.aiEnabled,
    window: computeWindow(c.channel, c.lastInboundAt),
    origin: summarizeOrigin(adOrigin),
    adOrigin,
  };
}

export type ChatMessage = {
  id: string;
  direction: "inbound" | "outbound";
  type: string;
  body: string | null;
  status: string;
  error: string | null;
  sentAt: string;
  source: "human" | "agent" | "campaign" | "followup" | null;
  /** Medios del mensaje. Sin la URL: el navegador los pide por /api/messages/[id]/media. */
  attachments: { index: number; kind: MediaKind; available: boolean }[];
  /** Lo que un modelo leyó del medio (transcripción de un audio, descripción de una imagen). */
  transcript: { kind: "transcripcion" | "descripcion_imagen"; text: string } | null;
};

function parseAttachments(json: string | null): ChatMessage["attachments"] {
  if (!json) return [];
  try {
    return attachmentsFromPayload({ attachments: JSON.parse(json) }).map((a) => ({ index: a.index, kind: a.kind, available: a.url !== null }));
  } catch {
    return [];
  }
}

export async function listMessages(conversationId: string, orgId: string, limit = 200): Promise<ChatMessage[]> {
  const db = getDb();
  const rows = await db
    .select({
      id: messages.id,
      direction: messages.direction,
      type: messages.type,
      body: messages.body,
      status: messages.status,
      error: messages.error,
      sentAt: messages.sentAt,
      source: sql<string | null>`${messages.rawPayload}->>'source'`,
      // Como texto: el driver no parsea jsonb en una expresión suelta.
      attachmentsJson: sql<string | null>`${messages.rawPayload} #>> '{message,attachments}'`,
      derivedKind: messageDerivations.kind,
      derivedText: messageDerivations.text,
    })
    .from(messages)
    .leftJoin(messageDerivations, and(eq(messageDerivations.messageId, messages.id), eq(messageDerivations.status, "ok")))
    .where(and(eq(messages.conversationId, conversationId), eq(messages.organizationId, orgId)))
    .orderBy(desc(messages.sentAt))
    .limit(limit);

  return rows.reverse().map(({ attachmentsJson, derivedKind, derivedText, ...m }) => ({
    ...m,
    sentAt: m.sentAt.toISOString(),
    source: m.source === "agent" || m.source === "human" || m.source === "campaign" || m.source === "followup" ? m.source : null,
    attachments: parseAttachments(attachmentsJson),
    transcript: derivedText && (derivedKind === "transcripcion" || derivedKind === "descripcion_imagen") ? { kind: derivedKind, text: derivedText } : null,
  }));
}

export async function markConversationRead(id: string, orgId: string) {
  await getDb()
    .update(conversations)
    .set({ unreadCount: 0 })
    .where(and(eq(conversations.id, id), eq(conversations.organizationId, orgId)));
}

/**
 * Una persona prende o apaga la IA desde la bandeja. Al apagarla queda `metadata.pausaManual` (la fecha): un anuncio
 * nuevo no la vuelve a prender (ingest.ts). Al prenderla se borra. Las pausas del bot (derivar, reclamo) no la ponen.
 */
export async function setConversationAi(id: string, orgId: string, enabled: boolean) {
  await getDb()
    .update(conversations)
    .set({
      aiEnabled: enabled,
      metadata: enabled
        ? sql`coalesce(${conversations.metadata}, '{}'::jsonb) - 'pausaManual'`
        : sql`coalesce(${conversations.metadata}, '{}'::jsonb) || jsonb_build_object('pausaManual', now())`,
    })
    .where(and(eq(conversations.id, id), eq(conversations.organizationId, orgId)));
}

