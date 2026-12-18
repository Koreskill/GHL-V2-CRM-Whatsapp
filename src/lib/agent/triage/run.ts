import { and, desc, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import { getDb } from "@/db";
import {
  agentConfigs,
  contactLabelLinks,
  contactLabels,
  contacts,
  conversations,
  deals,
  messages,
  messageTriage,
  organizations,
  visitEvents,
  visits,
  type TriageStatus,
} from "@/db/schema";
import { canAutomate } from "@/lib/agency/lifecycle";
import { OPT_OUT_ACK, isOptOutRequest } from "@/lib/crm/opt-out";
import { deriveEarlierMedia, deriveMessage, firstReadable, type Derivation } from "@/lib/inbox/derivations";
import { attachmentsFromPayload, MEDIA_WITH_ARTICLE } from "@/lib/inbox/media";
import { reportIncident } from "@/lib/incidents/report";
import { deliverMessage } from "@/lib/inbox/deliver";
import { computeWindow } from "@/lib/inbox/window";
import { clearAgentTyping, setAgentTyping } from "@/lib/inbox/typing";
import { safeError } from "@/lib/safe-error";
import { resolveAgentConfig } from "../config";
import { CUPONES_URL, VIDEOS_URL, EVENT_LABEL, EVENT_MARK, PRIZE_REPLY, matchPrize, matchesEventReply, prizeAlertLine, prizeLabel, readEventReply, readPrizeAlert } from "../event-reply";
import { composeReply, DEFAULT_DECISION_MODEL, type ComposeResult } from "./compose";
import { isUnsupportedMessage, planIncoming, UNSUPPORTED_REPLY, unusableAck, unusableReason, type IncomingPlan } from "./incoming";
import { markPropertyShown } from "./tags";
import { DEFAULT_POLICY, type RoutingPolicy } from "./routes";

/**
 * Flujo de un mensaje entrante, de punta a punta.
 *
 * Qué se contesta lo decide `composeReply` (clasificar, buscar en el catálogo, redactar,
 * validar). Este archivo pone los interruptores, reclama el mensaje para no procesarlo dos veces,
 * manda la respuesta y registra el resultado.
 *
 * El envío sigue saliendo por `deliverMessage`: un solo camino de salida.
 */

export { DEFAULT_DECISION_MODEL };

// Si el trabajo se procesa mucho después, no se contesta como si el mensaje fuera de recién.
const MAX_DELAY_MS = 10 * 60 * 1000;
const MAX_PER_CONVERSATION_HOUR = 20;
const maxPerOrgHour = () => Number(process.env.AGENT_MAX_REPLIES_PER_HOUR) || 300;
const maxGlobalHour = () => Number(process.env.AGENT_MAX_REPLIES_PER_HOUR_GLOBAL) || 3000;

export type TriageResult =
  | { status: "skipped"; reason: string }
  | { status: TriageStatus; triageId: string; route?: string; intent?: string };

export type Policy = RoutingPolicy & { autoReply: "auto" | "borrador" | "off" };

/** Política de la inmobiliaria: canal -> global -> default del código, como el resto de la cascada. */
export async function resolvePolicy(orgId: string, channel: string): Promise<Policy> {
  const rows = await getDb()
    .select({
      scope: agentConfigs.scope,
      autoReply: agentConfigs.autoReply,
      minConfidence: agentConfigs.minConfidence,
      humanThreshold: agentConfigs.humanThreshold,
    })
    .from(agentConfigs)
    .where(eq(agentConfigs.organizationId, orgId));

  const own = rows.find((r) => r.scope === channel);
  const global = rows.find((r) => r.scope === "global");
  const pick = <K extends keyof (typeof rows)[number]>(key: K) => own?.[key] ?? global?.[key] ?? null;

  const num = (value: unknown, fallback: number) => {
    const n = value === null || value === undefined ? NaN : Number(value);
    return Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback;
  };

  const mode = pick("autoReply");
  return {
    autoReply: mode === "borrador" || mode === "off" ? mode : "auto",
    minConfidence: num(pick("minConfidence"), DEFAULT_POLICY.minConfidence),
    humanThreshold: num(pick("humanThreshold"), DEFAULT_POLICY.humanThreshold),
    visitThreshold: DEFAULT_POLICY.visitThreshold,
  };
}

/**
 * Reclama el mensaje ANTES de gastar un token.
 * El índice único sobre message_id hace que dos corridas simultáneas del mismo mensaje
 * (un reintento del webhook, por ejemplo) no lo clasifiquen ni lo contesten dos veces.
 */
// Una corrida que reclamó y murió (reinicio, caída) deja la fila "en proceso". Pasado este tiempo, el
// reintento de la cola la retoma en vez de saltearla como "ya procesada": el cliente no queda sin respuesta.
const ABANDONED_CLAIM_MS = 5 * 60_000;

async function claim(input: { organizationId: string; conversationId: string; messageId: string }): Promise<string | null> {
  let [row] = await getDb()
    .insert(messageTriage)
    .values({ ...input, status: "error", error: "en proceso" })
    .onConflictDoNothing({ target: messageTriage.messageId })
    .returning({ id: messageTriage.id });
  if (!row) {
    [row] = await getDb()
      .update(messageTriage)
      .set({ updatedAt: sql`now()`, error: "en proceso (retomado)" })
      .where(
        and(
          eq(messageTriage.messageId, input.messageId),
          eq(messageTriage.organizationId, input.organizationId),
          eq(messageTriage.status, "error"),
          sql`${messageTriage.error} like 'en proceso%'`,
          sql`${messageTriage.updatedAt} < now() - (${ABANDONED_CLAIM_MS / 1000} * interval '1 second')`,
        ),
      )
      .returning({ id: messageTriage.id });
  }
  if (row) {
    // Un mensaje nuevo del cliente deja obsoleto cualquier borrador anterior de ese hilo: respondía a
    // otra cosa y mandarlo sería contestar fuera de contexto.
    await getDb()
      .update(messageTriage)
      .set({ status: "descartado", decision: "ignore", reviewAction: "obsoleto", updatedAt: sql`now()` })
      .where(
        and(
          eq(messageTriage.conversationId, input.conversationId),
          eq(messageTriage.organizationId, input.organizationId),
          eq(messageTriage.status, "borrador"),
          ne(messageTriage.id, row.id),
        ),
      )
      .catch(() => {});
  }
  return row?.id ?? null;
}

/** Derivar pausa la IA en el hilo: una persona tomó la conversación y el agente no la pisa. */
async function pauseAi(conversationId: string, orgId: string) {
  await getDb()
    .update(conversations)
    .set({ aiEnabled: false })
    .where(and(eq(conversations.id, conversationId), eq(conversations.organizationId, orgId)))
    .catch(() => {});
}

// Decisión tipada que corresponde a cada resultado: nada sale sin pasar por una de estas cuatro.
const DECISION: Record<string, "send" | "draft" | "handoff" | "ignore"> = {
  enviado: "send",
  borrador: "draft",
  derivado: "handoff",
  descartado: "ignore",
};

async function finish(triageId: string, patch: Record<string, unknown>) {
  const decision = typeof patch.status === "string" ? DECISION[patch.status] : undefined;
  await getDb()
    .update(messageTriage)
    .set({ ...patch, ...(decision ? { decision } : {}), updatedAt: sql`now()` })
    .where(eq(messageTriage.id, triageId))
    .catch(() => {});
}

/**
 * El bot no va a contestar este mensaje (demora, IA pausada, topes, sin clave del modelo): queda en la campanita para
 * una persona. Un aviso por conversación: si ya hay uno sin ver, no se suma otro por cada mensaje.
 * Solo cuentan los avisos (`derivado`): un borrador pendiente sí se reemplaza, porque `claim` lo deja obsoleto
 * (respondía a un mensaje anterior).
 */
async function notifyUnanswered(input: { organizationId: string; conversationId: string; messageId: string }, reason: string) {
  const [open] = await getDb()
    .select({ id: messageTriage.id })
    .from(messageTriage)
    .where(
      and(
        eq(messageTriage.conversationId, input.conversationId),
        eq(messageTriage.organizationId, input.organizationId),
        eq(messageTriage.status, "derivado"),
        isNull(messageTriage.seenAt),
      ),
    )
    .limit(1);
  if (open) return;
  const id = await claim(input);
  if (id) await finish(id, { status: "derivado", routeReason: reason, error: null });
}

/**
 * Alguien del equipo escribió en el hilo en las últimas 24 h: ya lo atiende una persona. Cuenta lo mandado desde la
 * bandeja (`source: human`) o desde la bandeja de Zernio (`sentVia: human`). Lo de las apps del teléfono no cuenta
 * (Zernio no distingue a una persona de un mensaje automático de ausencia): ahí se sigue avisando.
 */
async function personRepliedRecently(conversationId: string) {
  const [row] = await getDb()
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        eq(messages.direction, "outbound"),
        ne(messages.status, "failed"),
        gt(messages.sentAt, sql`now() - interval '24 hours'`),
        sql`(${messages.rawPayload}->>'source' = 'human' or ${messages.rawPayload} #>> '{message,sentVia}' = 'human')`,
      ),
    )
    .limit(1);
  return Boolean(row);
}

const UNANSWERED_REASON = {
  limit_conversation: "El bot llegó al tope de respuestas por hora en esta conversación: lo tiene que contestar una persona",
  limit_org: "El bot llegó al tope de respuestas por hora de la inmobiliaria: lo tiene que contestar una persona",
  limit_global: "El bot llegó al tope general de respuestas por hora: lo tiene que contestar una persona",
  openrouter_key_missing: "Falta la clave del modelo de IA y el bot no puede contestar: lo tiene que contestar una persona",
} as const;

// Otro mensaje del cliente o una respuesta ya enviada: esta corrida sobra.
async function superseded(conversationId: string, trigger: { id: string; sentAt: Date }) {
  const [newer] = await getDb()
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), gt(messages.sentAt, trigger.sentAt), ne(messages.id, trigger.id)))
    .limit(1);
  return Boolean(newer);
}

/**
 * Registra qué propiedades se le mostraron al contacto.
 *
 * Una propiedad mostrada es el comienzo de una oportunidad: si el contacto no tenía una abierta,
 * se crea. Sin esto, lo que se le mostró no quedaba en ningún lado, el turno siguiente no sabía
 * de qué propiedad se venía hablando ("¿tenés fotos?") y la ficha no lo listaba en Interesados.
 */
/** La oportunidad abierta del contacto, o una nueva si no tenía. Una sola: no se duplica. */
async function ensureDeal(input: { organizationId: string; contactId: string; conversationId: string }): Promise<string> {
  const db = getDb();
  const [open] = await db
    .select({ id: deals.id })
    .from(deals)
    .where(and(eq(deals.contactId, input.contactId), eq(deals.organizationId, input.organizationId), eq(deals.status, "abierta")))
    .orderBy(desc(deals.updatedAt))
    .limit(1);
  if (open) return open.id;

  const [created] = await db
    .insert(deals)
    .values({
      organizationId: input.organizationId,
      contactId: input.contactId,
      conversationId: input.conversationId,
      stage: "prospecto",
    })
    .returning({ id: deals.id });
  return created.id;
}

async function recordShown(input: {
  organizationId: string;
  contactId: string;
  conversationId: string;
  propertyIds: string[];
}) {
  if (!input.propertyIds.length) return;
  const dealId = await ensureDeal(input);
  for (const propertyId of input.propertyIds) {
    await markPropertyShown({ organizationId: input.organizationId, dealId, propertyId });
  }
}

/**
 * Registra el pedido de visita en el módulo Visitas, como "solicitada" y SIN fecha: el bot no
 * puede confirmar un horario, eso lo hace el asesor. Lo que pidió el cliente ("el sábado a las
 * 11") queda en la nota para que el asesor lo vea sin abrir el chat.
 *
 * No duplica: si ya hay una visita abierta (solicitada o agendada) a esa propiedad en esa
 * oportunidad, se le suma la nota en vez de crear otra.
 */
async function recordVisitRequest(input: {
  organizationId: string;
  contactId: string;
  conversationId: string;
  /** Mensaje del cliente que originó el pedido: queda en la visita para auditar y no duplicar. */
  messageId?: string;
  propertyId: string;
  note: string;
}) {
  const db = getDb();
  const dealId = await ensureDeal(input);
  await markPropertyShown({ organizationId: input.organizationId, dealId, propertyId: input.propertyId });

  const [existing] = await db
    .select({ id: visits.id, notes: visits.notes })
    .from(visits)
    .where(
      and(
        eq(visits.dealId, dealId),
        eq(visits.propertyId, input.propertyId),
        eq(visits.organizationId, input.organizationId),
        inArray(visits.status, ["solicitada", "agendada"]),
      ),
    )
    .limit(1);

  if (existing) {
    await db
      .update(visits)
      .set({ notes: [existing.notes, input.note].filter(Boolean).join("\n").slice(0, 2000) })
      .where(eq(visits.id, existing.id));
    return;
  }

  const [visit] = await db
    .insert(visits)
    .values({
      organizationId: input.organizationId,
      dealId,
      contactId: input.contactId,
      propertyId: input.propertyId,
      status: "solicitada",
      notes: input.note,
      metadata: { origen: { conversationId: input.conversationId, messageId: input.messageId ?? null, por: "agente" } },
    })
    .returning({ id: visits.id });

  await db
    .insert(visitEvents)
    .values({ organizationId: input.organizationId, visitId: visit.id, action: "solicitada", toValue: "por el agente" })
    .catch(() => {});
}

function persistable(c: ComposeResult) {
  return {
    intent: c.classification?.intent ?? null,
    intentConfidence: c.classification ? String(c.classification.intentConfidence) : null,
    intentProbabilities: c.classification?.intentProbabilities ?? {},
    containsVisitRequest: c.classification ? String(c.classification.containsVisitRequest) : null,
    requiresHuman: c.classification ? String(c.classification.requiresHuman) : null,
    urgency: c.classification?.urgency ?? null,
    decisionModel: c.classification?.decisionModel ?? null,
    decisionId: c.classification?.decisionId ?? null,
    route: c.routing?.route ?? null,
    routeReason: c.routing?.reason ?? null,
    replyModel: c.replyModel,
    draftText: c.text,
    internalSummary: c.reply?.internal_summary || null,
    missingInformation: c.reply?.missing_information ?? [],
    suggestedCrmUpdates: {
      ...(c.reply?.suggested_crm_updates ?? {}),
      // Rastro de cómo salió la respuesta: sirve para ver cuántas veces el validador tuvo que frenar.
      _origen: c.source,
      _busqueda: c.retrieval
        ? { modo: c.retrieval.mode, ofrecidas: c.retrieval.offered.length, coincidencias: c.retrieval.totalExact }
        : null,
      _bloqueos: c.violations.map((v) => v.code),
      // Si la respondió el guion de primeras respuestas: en qué paso iba.
      _guion: c.firstReply,
    },
    handoffReason: c.handoffReason,
  };
}

/**
 * El mensaje trae un medio que no se pudo usar (un video, un audio que falló o no se entiende…). No se pierde:
 * queda en la campanita con el motivo y, en modo automático, la persona recibe un acuse fijo. NO se pausa la IA:
 * si después escribe texto, el agente lo atiende; es el medio lo que tiene que ver una persona.
 */
async function answerUnusableMedia(input: {
  conv: typeof conversations.$inferSelect;
  triageId: string;
  triggerId: string;
  plan: Extract<IncomingPlan, { kind: "unusable" }>;
  autoReply: Policy["autoReply"];
}): Promise<TriageResult> {
  const { conv, triageId, triggerId, plan } = input;
  // Un sticker no es una consulta: se le pide el texto, sin molestar al equipo (pedido del CEO, 11/12).
  if (plan.media === "sticker") {
    return answerUnsupported({ conv, triageId, triggerId, autoReply: input.autoReply, reason: "Mandó un sticker: se le pidió que lo escriba" });
  }

  // Una falla del sistema (descarga, modelo caído) es un incidente; "no se entiende el audio" no lo es.
  if (plan.failed && !plan.unreadable) {
    await reportIncident({
      organizationId: conv.organizationId,
      module: "agente",
      key: `medios:${plan.media}`,
      message: `No se pudo leer ${MEDIA_WITH_ARTICLE[plan.media]} que mandó un contacto`,
      detail: plan.error ?? "sin detalle",
      severity: "advertencia",
      context: { channel: conv.channel },
    });
  }

  let ackId: string | null = null;
  const ack = unusableAck(plan.media);
  if (input.autoReply === "auto" && ack) {
    const sent = await deliverMessage(conv.id, { text: ack, source: "agent", organizationId: conv.organizationId, idempotencyKey: `media-ack:${triggerId}` });
    if (sent.ok) ackId = sent.message.id;
  }
  const reason = unusableReason(plan);
  await finish(triageId, { status: "derivado", routeReason: reason, handoffReason: reason, sentMessageId: ackId, error: null });
  return { status: "derivado", triageId };
}

/**
 * Mensaje que no se puede ver (sticker, «[Unsupported message]»): respuesta corta pidiendo el texto, en automático. Si
 * el último mensaje del bot ya era ese pedido, no se repite (dos stickers seguidos no son dos respuestas).
 */
async function answerUnsupported(input: {
  conv: typeof conversations.$inferSelect;
  triageId: string;
  triggerId: string;
  autoReply: Policy["autoReply"];
  reason: string;
}): Promise<TriageResult> {
  const { conv, triageId, triggerId } = input;
  let ackId: string | null = null;
  if (input.autoReply === "auto") {
    const [last] = await getDb()
      .select({ body: messages.body })
      .from(messages)
      .where(and(eq(messages.conversationId, conv.id), eq(messages.organizationId, conv.organizationId), eq(messages.direction, "outbound")))
      .orderBy(desc(messages.sentAt))
      .limit(1);
    if (last?.body?.trim() !== UNSUPPORTED_REPLY) {
      const sent = await deliverMessage(conv.id, { text: UNSUPPORTED_REPLY, source: "agent", organizationId: conv.organizationId, idempotencyKey: `unsupported:${triggerId}` });
      if (sent.ok) ackId = sent.message.id;
    }
  }
  await finish(triageId, { status: "descartado", routeReason: input.reason, sentMessageId: ackId, error: null });
  return { status: "descartado", triageId };
}

/** Pidió la baja de mensajes comerciales por audio: se marca al contacto y se confirma, sin pasar por el modelo. */
async function answerAudioOptOut(input: {
  conv: typeof conversations.$inferSelect;
  triageId: string;
  triggerId: string;
  autoReply: Policy["autoReply"];
}): Promise<TriageResult> {
  const { conv, triageId, triggerId } = input;
  if (conv.contactId) {
    await getDb().execute(sql`
      update contacts set marketing_opt_out_at = coalesce(marketing_opt_out_at, now()),
        marketing_opt_out_source = coalesce(marketing_opt_out_source, 'audio'), updated_at = now()
      where id = ${conv.contactId} and organization_id = ${conv.organizationId}
    `);
  }
  let ackId: string | null = null;
  if (input.autoReply === "auto") {
    const sent = await deliverMessage(conv.id, { text: OPT_OUT_ACK, source: "agent", organizationId: conv.organizationId, idempotencyKey: `optout:${triggerId}` });
    if (sent.ok) ackId = sent.message.id;
  }
  await finish(triageId, { status: "descartado", routeReason: "Pidió la baja de mensajes comerciales por audio", sentMessageId: ackId, error: null });
  return { status: "descartado", triageId };
}

/**
 * Mensaje pre-escrito de la landing del evento (ver event-reply.ts): el texto fijo sale tal cual, sin modelo. En
 * borrador queda listo para mandar. El chat queda marcado (`metadata.evento`) y el contacto con la etiqueta del evento;
 * la marca hace que sea una sola vez por chat. Los mensajes siguientes van por el camino normal.
 */
async function answerEventReply(input: {
  conv: typeof conversations.$inferSelect;
  triageId: string;
  triggerId: string;
  text: string;
  autoReply: Policy["autoReply"];
  /** Premio de la ruleta: sale el cupón como imagen y el chat queda marcado con el premio. */
  prize?: { premio: string; cupon: string; video: string; tipo: string; emoji: string };
  /** Número del CEO que recibe el aviso de cada ganador (avisoGanadores), o null. */
  aviso?: string | null;
}): Promise<TriageResult> {
  const { conv, triageId, triggerId, text, prize } = input;
  const db = getDb();
  await db
    .update(conversations)
    .set({ metadata: sql`coalesce(${conversations.metadata}, '{}'::jsonb) || ${JSON.stringify({ evento: EVENT_MARK, ...(prize ? { premioRuleta: prize.premio } : {}) })}::jsonb` })
    .where(and(eq(conversations.id, conv.id), eq(conversations.organizationId, conv.organizationId)))
    .catch(() => {});
  if (conv.contactId) {
    const contactId = conv.contactId;
    for (const name of prize ? [EVENT_LABEL, prizeLabel(prize)] : [EVENT_LABEL]) {
      await (async () => {
        await db.insert(contactLabels).values({ organizationId: conv.organizationId, name, color: "purple" }).onConflictDoNothing();
        const [label] = await db
          .select({ id: contactLabels.id })
          .from(contactLabels)
          .where(and(eq(contactLabels.organizationId, conv.organizationId), eq(contactLabels.name, name)));
        if (label) await db.insert(contactLabelLinks).values({ organizationId: conv.organizationId, labelId: label.id, contactId }).onConflictDoNothing();
      })().catch(() => {});
    }
  }
  // Aviso al CEO: una línea por ganador a su propio chat con este WhatsApp. Nunca al participante.
  let avisoError: string | null = null;
  if (prize && input.aviso) {
    const [ceoConv] = await db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.organizationId, conv.organizationId), eq(conversations.accountId, conv.accountId), eq(conversations.externalId, input.aviso)))
      .orderBy(desc(conversations.lastInboundAt))
      .limit(1);
    const [contact] = conv.contactId ? await db.select({ name: contacts.name }).from(contacts).where(eq(contacts.id, conv.contactId)) : [];
    const aviso = ceoConv
      ? await deliverMessage(ceoConv.id, { text: prizeAlertLine(prize, conv.externalId, contact?.name ?? null, new Date()), source: "agent", organizationId: conv.organizationId, idempotencyKey: `aviso:${triggerId}` })
      : { ok: false as const, error: "no hay chat del número de aviso" };
    if (!aviso.ok) avisoError = `Aviso al CEO: ${aviso.error}`;
  }

  const record = {
    draftText: text,
    routeReason: prize ? `Ruleta del ${EVENT_LABEL.toLowerCase()}: ganó «${prize.premio}» (sale con su cupón)` : `Respuesta fija del ${EVENT_LABEL.toLowerCase()}`,
    suggestedCrmUpdates: { _origen: "respuesta_evento", ...(prize ? { premioRuleta: prize.premio } : {}) },
  };
  if (input.autoReply !== "auto") {
    await finish(triageId, { ...record, status: "borrador", error: avisoError });
    return { status: "borrador", triageId };
  }
  const sent = await deliverMessage(conv.id, {
    text,
    source: "agent",
    organizationId: conv.organizationId,
    idempotencyKey: `evento:${triggerId}`,
    ...(prize ? { imageUrl: CUPONES_URL + prize.cupon } : {}),
  });
  if (!sent.ok) {
    await finish(triageId, { ...record, status: "borrador", error: sent.error });
    return { status: "borrador", triageId };
  }
  // Después del cupón, el video del premio. Si falla, la felicitación ya salió: queda anotado.
  const video = prize
    ? await deliverMessage(conv.id, { text: "", source: "agent", organizationId: conv.organizationId, idempotencyKey: `evento:${triggerId}:video`, videoUrl: VIDEOS_URL + prize.video })
    : null;
  await finish(triageId, { ...record, status: "enviado", sentMessageId: sent.message.id, error: [video && !video.ok ? `Video del premio: ${video.error}` : null, avisoError].filter(Boolean).join(" · ") || null });
  return { status: "enviado", triageId };
}

export async function triageIncomingMessage(conversationId: string, opts: { triggerMessageId: string }): Promise<TriageResult> {
  const db = getDb();

  const [trigger] = await db
    .select({ id: messages.id, sentAt: messages.sentAt, direction: messages.direction, body: messages.body, rawPayload: messages.rawPayload })
    .from(messages)
    .where(and(eq(messages.id, opts.triggerMessageId), eq(messages.conversationId, conversationId)));
  if (!trigger || trigger.direction !== "inbound") return { status: "skipped", reason: "trigger_not_found" };

  const [conv] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
  if (!conv) return { status: "skipped", reason: "conversation_not_found" };
  // Suspendida: el mensaje quedó guardado, pero nada automático contesta (ver agency/lifecycle.ts).
  if (!(await canAutomate(conv.organizationId))) return { status: "skipped", reason: "org_inactive" };

  // Vencido: ya no se contesta solo (sería fuera de contexto), pero NO se pierde en silencio: si el bot
  // tenía que contestar y nadie lo hizo, queda en la campanita para una persona.
  if (Date.now() - trigger.sentAt.getTime() > MAX_DELAY_MS) {
    if (conv.aiEnabled && !(await superseded(conversationId, trigger)) && (await resolveAgentConfig(conv.organizationId, conv.channel)).enabled) {
      await notifyUnanswered(
        { organizationId: conv.organizationId, conversationId, messageId: trigger.id },
        "No se respondió a tiempo (demora o caída del sistema): lo tiene que contestar una persona",
      );
    }
    return { status: "skipped", reason: "stale" };
  }

  // Doble interruptor: el hilo Y el canal.
  // IA pausada en el hilo: el bot no contesta, pero lo que escribe la persona no se pierde en silencio: queda en la
  // campanita, como la demora. No en un hilo desactivado (delegado a otra inmobiliaria o cerrado a mano), con el
  // agente del canal apagado ni si alguien del equipo escribió en el hilo en las últimas 24 h: ahí ya contesta una persona.
  if (!conv.aiEnabled) {
    const hasContent = Boolean(trigger.body?.trim()) || attachmentsFromPayload(trigger.rawPayload).length > 0;
    if (
      hasContent &&
      conv.status !== "desactiva" &&
      !(await superseded(conversationId, trigger)) &&
      (await resolveAgentConfig(conv.organizationId, conv.channel)).enabled &&
      !(await personRepliedRecently(conversationId))
    ) {
      await notifyUnanswered(
        { organizationId: conv.organizationId, conversationId, messageId: trigger.id },
        "La IA está pausada en esta conversación y la persona escribió: lo tiene que contestar alguien del equipo",
      );
    }
    return { status: "skipped", reason: "conversation_ai_off" };
  }
  const config = await resolveAgentConfig(conv.organizationId, conv.channel);
  if (!config.enabled) return { status: "skipped", reason: "channel_off" };
  if (computeWindow(conv.channel, conv.lastInboundAt).state !== "open") return { status: "skipped", reason: "window_closed" };
  if (await superseded(conversationId, trigger)) return { status: "skipped", reason: "superseded" };

  // Un mensaje sin texto pero con un adjunto (audio, foto…) NO se descarta: se lee más abajo, o queda para una persona.
  const caption = trigger.body?.trim() ?? "";
  const media = attachmentsFromPayload(trigger.rawPayload);
  const unsupported = isUnsupportedMessage(trigger.rawPayload, caption);
  if (!caption && media.length === 0 && !unsupported) return { status: "skipped", reason: "empty_message" };

  // Topes de gasto antes de llamar a ningún modelo.
  // Tres topes: por conversación, por inmobiliaria y GLOBAL (todas juntas). Antes el "global" se contaba
  // por inmobiliaria, así que con N clientes el techo real era N veces el configurado.
  const [usage] = await db.execute<{ conv: number; org: number; total: number }>(sql`
    select
      count(*) filter (where conversation_id = ${conversationId})::int as conv,
      count(*) filter (where organization_id = ${conv.organizationId})::int as org,
      count(*)::int as total
    from messages
    where direction = 'outbound' and raw_payload->>'source' = 'agent'
      and sent_at >= now() - interval '1 hour'
  `);
  // Topes o sin clave del modelo: no contesta, pero queda en la campanita (antes era silencio sin aviso).
  const blocked: keyof typeof UNANSWERED_REASON | null =
    usage.conv >= MAX_PER_CONVERSATION_HOUR
      ? "limit_conversation"
      : usage.org >= maxPerOrgHour()
        ? "limit_org"
        : usage.total >= maxGlobalHour()
          ? "limit_global"
          : !process.env.OPENROUTER_API_KEY
            ? "openrouter_key_missing"
            : null;
  if (blocked) {
    await notifyUnanswered({ organizationId: conv.organizationId, conversationId, messageId: trigger.id }, UNANSWERED_REASON[blocked]);
    return { status: "skipped", reason: blocked };
  }

  // Idempotencia: si ya lo reclamó otra corrida, se corta sin gastar nada.
  const triageId = await claim({ organizationId: conv.organizationId, conversationId, messageId: trigger.id });
  if (!triageId) return { status: "skipped", reason: "already_processed" };

  const policy = await resolvePolicy(conv.organizationId, conv.channel);
  if (policy.autoReply === "off") {
    await finish(triageId, { status: "descartado", error: null, routeReason: "La inmobiliaria tiene el envío automático apagado" });
    return { status: "descartado", triageId };
  }

  await setAgentTyping(conversationId, conv.organizationId, db);

  try {
    // Meta no deja ver el mensaje: no va al clasificador (antes terminaba en borrador y la persona sin respuesta).
    if (unsupported) {
      return await answerUnsupported({ conv, triageId, triggerId: trigger.id, autoReply: policy.autoReply, reason: "Mandó un mensaje que WhatsApp no deja ver: se le pidió que lo escriba" });
    }

    // Mensaje pre-escrito de la landing del evento: texto fijo, sin clasificador ni redactor, una vez por chat.
    if (conv.channel === "whatsapp") {
      const [org] = await db.select({ metadata: organizations.metadata }).from(organizations).where(eq(organizations.id, conv.organizationId));
      const eventReply = readEventReply(org?.metadata);
      // Ruleta: felicitación + cupón del premio, una vez por chat (aunque ya haya escrito antes por el evento).
      const prize = caption && eventReply.enabled && !conv.metadata?.premioRuleta ? matchPrize(caption) : null;
      if (prize) {
        return await answerEventReply({ conv, triageId, triggerId: trigger.id, text: PRIZE_REPLY, autoReply: policy.autoReply, prize, aviso: readPrizeAlert(org?.metadata) });
      }
      if (caption && !conv.metadata?.evento && eventReply.enabled && matchesEventReply(caption, eventReply.frases)) {
        return await answerEventReply({ conv, triageId, triggerId: trigger.id, text: eventReply.texto, autoReply: policy.autoReply });
      }
      // «Solo evento»: nada sobre propiedades sale solo; lo ve una persona en la campanita.
      if (eventReply.soloEvento) {
        await finish(triageId, { status: "derivado", error: null, routeReason: "Respuestas sobre propiedades pausadas (solo evento): lo contesta una persona" });
        return { status: "derivado", triageId };
      }
    }

    // ── Medios: leer el audio o la imagen ANTES de clasificar ──
    let text = caption;
    // Los medios de mensajes ANTERIORES de la ráfaga, siempre: un audio seguido de un texto genera dos trabajos pero
    // solo contesta el del texto, y ese tiene que ver lo que decía el audio. Sin medios pendientes no hace nada.
    await deriveEarlierMedia({ organizationId: conv.organizationId, conversationId, exceptMessageId: trigger.id }).catch(() => {});
    if (media.length) {
      const readable = firstReadable(trigger.rawPayload);
      let read: Derivation | null = null;
      if (readable) {
        read = await deriveMessage({ organizationId: conv.organizationId, conversationId, messageId: trigger.id, rawPayload: trigger.rawPayload });
      }
      const plan = planIncoming({ caption, media, read });

      if (plan.kind === "unusable") {
        return await answerUnusableMedia({ conv, triageId, triggerId: trigger.id, plan, autoReply: policy.autoReply });
      }
      // Pidió la baja por audio: se respeta igual que si la hubiera escrito.
      if (plan.transcript && isOptOutRequest(plan.transcript)) {
        return await answerAudioOptOut({ conv, triageId, triggerId: trigger.id, autoReply: policy.autoReply });
      }
      text = plan.text;
    }

    const composed = await composeReply({
      organizationId: conv.organizationId,
      conversationId,
      channel: conv.channel,
      contactId: conv.contactId,
      text,
      config,
      policy,
      sessionId: conversationId,
      requestRef: { conversationId, messageId: trigger.id },
    });

    const record = persistable(composed);
    const route = composed.routing?.route;
    const intent = composed.classification?.intent;

    // No se pudo ni clasificar: una persona tiene que verlo, y el cliente no queda en visto.
    if (composed.disposition === "error") {
      await finish(triageId, { ...record, status: "error", error: composed.error });
      await pauseAi(conversationId, conv.organizationId);
      if (policy.autoReply === "auto") {
        await deliverMessage(conversationId, {
          text: "Recibimos tu mensaje. En breve te responde una persona del equipo.",
          source: "agent",
          organizationId: conv.organizationId,
        });
      }
      return { status: "error", triageId };
    }

    if (composed.disposition === "descartar") {
      await finish(triageId, { ...record, status: "descartado", error: null });
      return { status: "descartado", triageId, route, intent };
    }

    // ── Derivación: acuse (si está en automático) y pausa ──
    if (composed.disposition === "derivar") {
      let ackId: string | null = null;
      if (policy.autoReply === "auto" && composed.text) {
        const ack = await deliverMessage(conversationId, { text: composed.text, source: "agent", organizationId: conv.organizationId });
        if (ack.ok) ackId = ack.message.id;
      }
      await finish(triageId, { ...record, status: "derivado", sentMessageId: ackId, error: null });
      await pauseAi(conversationId, conv.organizationId);
      return { status: "derivado", triageId, route, intent };
    }

    // ── Política de baja confianza (OPE-005 §7, cambio del 16/12/2026 con OK del CEO) ──
    // Queda de borrador solo lo dudoso: una aclaración con la intención por DEBAJO del umbral de la inmobiliaria, o
    // un texto armado por código porque el modelo falló o inventó datos. Una «otra cosa» segura (≥ umbral) sale sola
    // como pregunta de aclaración: el «Hola, quiero más info» de un anuncio cae ahí, y antes quedaba de borrador sin
    // aviso y el interesado sin respuesta.
    // Excepción: un paso del guion de primeras respuestas. Lo escribió un administrador: sale aunque la confianza
    // sea baja. Un texto armado por código sigue siendo borrador.
    // El «sí» a la oferta de visita (source «derivacion») es un texto fijo y verdadero: sale sin revisión, o el corredor
    // nunca se entera.
    // Las parecidas también: fichas, porcentajes y links los arma el código con datos de la base.
    // `aclaracion` sale de «otra cosa» con cualquier confianza o de la confianza baja (routes.ts): en los dos casos,
    // «dudoso» es exactamente la confianza de la intención por debajo del umbral.
    const doubtful = (composed.classification?.intentConfidence ?? 0) < policy.minConfidence;
    const needsReview =
      composed.source !== "derivacion" &&
      composed.source !== "parecidas" &&
      ((route === "aclaracion" && doubtful && !composed.firstReply) || (composed.source === "determinista" && composed.disposition === "responder"));
    if (needsReview && policy.autoReply === "auto" && composed.text) {
      await finish(triageId, {
        ...record,
        status: "borrador",
        routeReason: route === "aclaracion" ? "Confianza baja: lo revisa una persona antes de responder" : "El modelo no pudo redactar con datos verificados: lo revisa una persona",
        error: null,
      });
      return { status: "borrador", triageId, route, intent };
    }

    // ── Respuesta ──
    if (policy.autoReply === "borrador" || !composed.text) {
      await finish(triageId, { ...record, status: "borrador", error: null });
      return { status: "borrador", triageId, route, intent };
    }

    // Último control: mientras se redactaba pudo escribir el cliente, contestar una persona o
    // apagarse la IA. En esos casos queda como borrador, no se pisa a nadie.
    if (await superseded(conversationId, trigger)) {
      await finish(triageId, { ...record, status: "borrador", routeReason: "Llegó otro mensaje mientras se redactaba", error: null });
      return { status: "borrador", triageId, route, intent };
    }
    const [fresh] = await db.select({ aiEnabled: conversations.aiEnabled }).from(conversations).where(eq(conversations.id, conversationId));
    if (!fresh?.aiEnabled) {
      await finish(triageId, { ...record, status: "borrador", routeReason: "La IA se pausó mientras se redactaba", error: null });
      return { status: "borrador", triageId, route, intent };
    }

    const sent = await deliverMessage(conversationId, { text: composed.text, source: "agent", organizationId: conv.organizationId });
    if (!sent.ok) {
      await finish(triageId, { ...record, status: "borrador", error: sent.error });
      await reportIncident({
        organizationId: conv.organizationId,
        module: "mensajeria",
        key: `envio:${conv.channel}`,
        message: `No se pudo enviar la respuesta del agente por ${conv.channel}`,
        detail: sent.error,
        context: { channel: conv.channel },
      });
      return { status: "borrador", triageId, route, intent };
    }

    // Lo mostrado queda registrado en la oportunidad del contacto.
    if (conv.contactId && composed.shownPropertyIds.length) {
      await recordShown({
        organizationId: conv.organizationId,
        contactId: conv.contactId,
        conversationId,
        propertyIds: composed.shownPropertyIds,
      }).catch(() => {});
    }

    // Pidió visitar una propiedad concreta: queda en Visitas como "solicitada", para el asesor.
    if (conv.contactId && composed.visitRequest) {
      await recordVisitRequest({
        organizationId: conv.organizationId,
        contactId: conv.contactId,
        conversationId,
        messageId: trigger.id,
        propertyId: composed.visitRequest.propertyId,
        note: composed.visitRequest.note,
      }).catch(() => {
        // La visita es un registro de apoyo: si falla, el cliente ya tiene su respuesta y el
        // equipo igual recibe el aviso por la campanita.
      });
    }

    // Pidió la visita (o un agente) de una propiedad propia o de la red: se le avisa al corredor a cargo, o a la
    // inmobiliaria dueña, por WhatsApp desde este número, con el historial. Ya se le contestó quién lo contacta; cómo
    // salió el aviso queda en la campanita. El bot sigue activo.
    if (composed.brokerHandoff) {
      const { deriveToBroker } = await import("../broker-notify");
      const broker = await deriveToBroker({
        organizationId: conv.organizationId,
        conversationId,
        propertyId: composed.brokerHandoff.propertyId,
        summary: composed.brokerHandoff.summary,
        triggerMessageId: trigger.id,
        quiere: composed.brokerHandoff.quiere,
      });
      record.handoffReason = [record.handoffReason, broker.detalle].filter(Boolean).join(". ");
    }

    // Hay algo para que haga una persona (fotos que no están, un dato por confirmar): se contestó
    // igual, el bot sigue activo, y queda en la campanita. NO se pausa: eso es solo para derivar.
    const status = composed.notifyTeam ? "derivado" : "enviado";
    await finish(triageId, { ...record, status, sentMessageId: sent.message.id, error: null });
    return { status, triageId, route, intent };
  } catch (err) {
    const error = safeError(err);
    await finish(triageId, { status: "error", error });
    await reportIncident({
      organizationId: conv.organizationId,
      module: "agente",
      key: "triaje",
      message: "Falló el triaje de un mensaje entrante",
      detail: err,
      context: { channel: conv.channel },
    });
    return { status: "error", triageId };
  } finally {
    await clearAgentTyping(conversationId, conv.organizationId, db);
  }
}
export { ensureDeal as __ensureDeal, recordShown as __recordShown, recordVisitRequest as __recordVisitRequest };
