"use server";

import { eq, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getDb } from "@/db";
import { agentConfigs, organizations } from "@/db/schema";
import { DEAL_STAGES } from "@/lib/pipeline";
import { isPresetId } from "@/lib/pipeline-colors";
import { parseReplyDelay } from "@/lib/agent/config";
import { MAX_FIRST_STEPS, MAX_STEP_CHARS } from "@/lib/agent/first-replies";
import { MAX_EVENT_PHRASES, MAX_EVENT_TEXT, normalizeForMatch } from "@/lib/agent/event-reply";
import { TOOL_NAMES } from "@/lib/agent/tools";
import { requireRole } from "@/lib/auth";
import { approveAsExample, closeFeedback } from "@/lib/agent/feedback";
import { recordVersion, restoreVersion } from "@/lib/agent/versions";
import { DEFAULT_TEMPLATE_LANGUAGE } from "@/lib/agent/triage/broker-handoff";
import { normalizePhone } from "@/lib/publications/logic";
import { DEFAULT_SIMILARITY_THRESHOLD, DEFAULT_SIMILARITY_WEIGHTS, SIMILARITY_KEYS } from "@/lib/agent/triage/catalog-search";
import { parseNeighborTable } from "@/lib/agent/triage/similar";

const SCOPES = new Set(["global", "whatsapp", "instagram", "facebook"]);
// Slugs de OpenRouter llevan barra (proveedor/modelo), p. ej. openai/gpt-4.1-mini.
const MODEL_RE = /^[a-zA-Z0-9._:/-]{1,80}$/;

export async function saveAgentConfig(formData: FormData) {
  const session = await requireRole("admin");
  if (!session) redirect("/");

  const scope = String(formData.get("scope") ?? "");
  if (!SCOPES.has(scope)) throw new Error("Pestaña inválida");

  const prompt = String(formData.get("systemPrompt") ?? "").trim().slice(0, 20_000);
  const modelRaw = String(formData.get("model") ?? "").trim();
  const model = modelRaw && MODEL_RE.test(modelRaw) ? modelRaw : null;
  const tools = formData.getAll("tools").map(String).filter((t) => (TOOL_NAMES as readonly string[]).includes(t));
  // `global` no tiene interruptor propio: cada canal se prende o apaga por separado.
  const enabled = scope === "global" ? true : formData.get("enabled") === "on";

  // Política de respuesta automática. Null = hereda de global; el 0 es un valor válido y no se
  // puede confundir con "vacío", así que se compara contra cadena vacía, no con truthiness.
  const AUTO_REPLY = new Set(["auto", "borrador", "off"]);
  const autoReplyRaw = String(formData.get("autoReply") ?? "").trim();
  const autoReply = AUTO_REPLY.has(autoReplyRaw) ? autoReplyRaw : null;

  const ratio = (key: string): string | null => {
    const raw = String(formData.get(key) ?? "").trim().replace(",", ".");
    if (raw === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 && n <= 1 ? String(n) : null;
  };
  const minConfidence = ratio("minConfidence");
  const humanThreshold = ratio("humanThreshold");
  // Espera antes de responder (0 a 60 s). Vacío = hereda; el 0 es un valor válido.
  const replyDelaySeconds = parseReplyDelay(formData.get("replyDelay"));
  const decisionModelRaw = String(formData.get("decisionModel") ?? "").trim();
  const decisionModel = decisionModelRaw && MODEL_RE.test(decisionModelRaw) ? decisionModelRaw : null;

  // Guion de primeras respuestas. "" = el canal hereda el de General (null); "on" / "off" lo fijan acá.
  const frState = String(formData.get("frState") ?? "");
  const firstReplies =
    frState === "on" || frState === "off"
      ? {
          enabled: frState === "on",
          appliesTo: formData.get("frApplies") === "todas" ? ("todas" as const) : ("anuncios" as const),
          steps: Array.from({ length: MAX_FIRST_STEPS }, (_, i) => String(formData.get(`frStep${i + 1}`) ?? "").trim().slice(0, MAX_STEP_CHARS)).filter(Boolean),
        }
      : null;
  if (firstReplies?.enabled && firstReplies.steps.length === 0) {
    redirect(`/configuracion?tab=${scope}&error=${encodeURIComponent("Para activar las primeras respuestas escribí al menos un paso.")}`);
  }

  await getDb()
    .insert(agentConfigs)
    .values({
      organizationId: session.organizationId,
      scope,
      enabled,
      systemPrompt: prompt || null,
      model,
      enabledTools: tools,
      autoReply,
      minConfidence,
      humanThreshold,
      decisionModel,
      firstReplies,
      replyDelaySeconds,
    })
    .onConflictDoUpdate({
      target: [agentConfigs.organizationId, agentConfigs.scope],
      set: {
        enabled,
        systemPrompt: prompt || null,
        model,
        enabledTools: tools,
        autoReply,
        minConfidence,
        humanThreshold,
        decisionModel,
        firstReplies,
        replyDelaySeconds,
        updatedAt: sql`now()`,
      },
    });

  // Cada guardado deja una versión: se puede ver qué cambió, quién y cuándo, y volver atrás.
  const note = String(formData.get("versionNote") ?? "").trim().slice(0, 200) || null;
  await recordVersion(session.organizationId, scope, session.user.id, note).catch(() => {});

  revalidatePath("/configuracion");
  redirect(`/configuracion?tab=${scope}&saved=1`);
}

export async function restoreAgentVersion(formData: FormData) {
  const session = await requireRole("admin");
  if (!session) redirect("/");
  const scope = String(formData.get("scope") ?? "");
  const versionId = String(formData.get("versionId") ?? "");
  if (!SCOPES.has(scope) || !/^[0-9a-f-]{36}$/i.test(versionId)) redirect("/configuracion/agente");
  const res = await restoreVersion(session.organizationId, scope, versionId, session.user.id);
  revalidatePath("/configuracion");
  revalidatePath("/configuracion/agente");
  redirect(`/configuracion/agente?scope=${scope}&${res.ok ? "ok=restaurada" : `error=${encodeURIComponent(res.error ?? "error")}`}`);
}

// Revisión de respuestas reportadas: aprobar una corrección como ejemplo, marcarla revisada o descartarla.
export async function reviewFeedbackAction(formData: FormData) {
  const session = await requireRole("admin");
  if (!session) redirect("/");
  const id = String(formData.get("id") ?? "");
  const decision = String(formData.get("decision") ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) redirect("/configuracion/agente");
  let error: string | null = null;
  if (decision === "ejemplo") {
    const res = await approveAsExample(session.organizationId, session.user.id, id, String(formData.get("correctedText") ?? ""));
    if (!res.ok) error = res.error;
  } else if (decision === "revisado" || decision === "descartado") {
    await closeFeedback(session.organizationId, session.user.id, id, decision === "revisado" ? "aprobado" : "descartado");
  }
  revalidatePath("/configuracion/agente");
  redirect(`/configuracion/agente${error ? `?error=${encodeURIComponent(error)}` : "?ok=revisada"}`);
}

// Colores de las columnas del pipeline: una preferencia de la inmobiliaria, guardada en
// organizations.metadata. Solo se aceptan ids de la paleta; el orden y los ids de las etapas no cambian.
export async function savePipelineColors(formData: FormData) {
  const session = await requireRole("admin");
  if (!session) redirect("/");

  const colors: Record<string, string> = {};
  for (const stage of DEAL_STAGES) {
    const value = formData.get(`color_${stage.id}`);
    if (isPresetId(value)) colors[stage.id] = value;
  }

  await getDb()
    .update(organizations)
    .set({ metadata: sql`coalesce(${organizations.metadata}, '{}'::jsonb) || ${JSON.stringify({ pipelineColors: colors })}::jsonb`, updatedAt: sql`now()` })
    .where(eq(organizations.id, session.organizationId));

  revalidatePath("/pipeline");
  redirect("/configuracion?tab=pipeline&saved=1");
}

// Parecidas: pesos, umbral y tabla de zonas vecinas de la inmobiliaria. Va en organizations.metadata.parecidas.
// «Volver al borrador» borra la tabla guardada: el agente usa de nuevo la generada desde las zonas cargadas.
export async function saveSimilarSettings(formData: FormData) {
  const session = await requireRole("admin");
  if (!session) redirect("/");
  const num = (key: string, fallback: number) => {
    const raw = String(formData.get(key) ?? "").trim().replace(",", ".");
    const n = Number(raw);
    return raw !== "" && Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : fallback;
  };
  const pesos = Object.fromEntries(SIMILARITY_KEYS.map((k) => [k, num(`peso_${k}`, DEFAULT_SIMILARITY_WEIGHTS[k])]));
  if (Object.values(pesos).every((v) => v === 0)) {
    redirect("/configuracion?tab=global&error=" + encodeURIComponent("Parecidas: al menos un peso tiene que ser mayor que 0."));
  }
  const parecidas = {
    pesos,
    umbral: num("umbral", DEFAULT_SIMILARITY_THRESHOLD),
    zonasVecinas: formData.get("accion") === "borrador" ? null : parseNeighborTable(String(formData.get("zonasVecinas") ?? "").slice(0, 60_000)),
    // Casilla: sin marcar no se envía.
    otrosTipos: formData.get("otrosTipos") === "on",
  };

  await getDb()
    .update(organizations)
    .set({ metadata: sql`coalesce(${organizations.metadata}, '{}'::jsonb) || ${JSON.stringify({ parecidas })}::jsonb`, updatedAt: sql`now()` })
    .where(eq(organizations.id, session.organizationId));

  revalidatePath("/configuracion");
  redirect("/configuracion?tab=global&saved=parecidas");
}

// Respuesta fija de evento (WhatsApp): interruptor, frases disparadoras y texto. Va en organizations.metadata.respuestaEvento.
// Casilla sin marcar = apagada.
export async function saveEventReply(formData: FormData) {
  const session = await requireRole("admin");
  if (!session) redirect("/");
  const frases = String(formData.get("frases") ?? "")
    .split(/\r?\n/)
    .map((f) => f.trim().slice(0, 200))
    .filter(Boolean)
    .slice(0, MAX_EVENT_PHRASES);
  const texto = String(formData.get("texto") ?? "").trim().slice(0, MAX_EVENT_TEXT);
  const enabled = formData.get("enabled") === "on";
  if (enabled && (!texto || !frases.some((f) => normalizeForMatch(f)))) {
    redirect("/configuracion?tab=whatsapp&error=" + encodeURIComponent("Respuesta de evento: para prenderla escribí al menos una frase y el texto."));
  }
  const respuestaEvento = { enabled, frases, texto, soloEvento: formData.get("soloEvento") === "on" };

  await getDb()
    .update(organizations)
    .set({ metadata: sql`coalesce(${organizations.metadata}, '{}'::jsonb) || ${JSON.stringify({ respuestaEvento })}::jsonb`, updatedAt: sql`now()` })
    .where(eq(organizations.id, session.organizationId));

  revalidatePath("/configuracion");
  redirect("/configuracion?tab=whatsapp&saved=evento");
}

// Aviso de visitas al corredor: WhatsApp de respaldo (propiedades sin corredor) y plantilla de utilidad aprobada
// por Meta para avisar fuera de la ventana de 24 h. Va en organizations.metadata.derivacion.
export async function saveDerivationSettings(formData: FormData) {
  const session = await requireRole("admin");
  if (!session) redirect("/");
  const field = (key: string, max: number) => String(formData.get(key) ?? "").trim().slice(0, max);

  const rawPhone = field("whatsapp", 30);
  const whatsapp = normalizePhone(rawPhone);
  if (rawPhone && !whatsapp) redirect("/configuracion?tab=marca&error=" + encodeURIComponent("El WhatsApp de respaldo tiene que tener código de país."));
  const plantilla = field("plantilla", 512).toLowerCase();
  if (plantilla && !/^[a-z0-9_]+$/.test(plantilla)) {
    redirect("/configuracion?tab=marca&error=" + encodeURIComponent("El nombre de la plantilla va como en Meta: minúsculas, números y guion bajo."));
  }
  const idioma = field("idioma", 8);
  const derivacion = {
    whatsapp,
    nombre: field("nombre", 80) || null,
    plantilla: plantilla || null,
    idioma: /^[a-z]{2,3}(_[A-Z]{2})?$/.test(idioma) ? idioma : DEFAULT_TEMPLATE_LANGUAGE,
  };

  await getDb()
    .update(organizations)
    .set({ metadata: sql`coalesce(${organizations.metadata}, '{}'::jsonb) || ${JSON.stringify({ derivacion })}::jsonb`, updatedAt: sql`now()` })
    .where(eq(organizations.id, session.organizationId));

  revalidatePath("/configuracion");
  redirect("/configuracion?tab=marca&saved=1");
}
