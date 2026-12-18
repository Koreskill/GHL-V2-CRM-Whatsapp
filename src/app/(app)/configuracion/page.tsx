import Link from "next/link";
import { redirect } from "next/navigation";
import { eq } from "drizzle-orm";
import { Bot, CheckCircle2, Link2, Settings2 } from "lucide-react";
import { CHANNEL_META, type Channel } from "@/components/channel-icons";
import { AccountsPanel } from "@/components/settings/accounts-panel";
import { headers } from "next/headers";
import { CalendarForm } from "@/components/settings/calendar-form";
import { getIntegration, webhookSecretOf } from "@/lib/calendar/integration";
import { encryptionConfigured } from "@/lib/crypto/secrets";
import { originFromHeaders } from "@/lib/request-origin";
import { BrandingForm } from "@/components/settings/branding-form";
import { getOrgBranding } from "@/lib/publications/queries";
import { PipelineColorsForm } from "@/components/settings/pipeline-colors-form";
import { getOrganization } from "@/lib/agency/queries";
import { resolveStageColors } from "@/lib/pipeline-colors";
import { Button, Card, PageHeader } from "@/components/ui/primitives";
import { getDb } from "@/db";
import { agentConfigs, channelAccounts } from "@/db/schema";
import { requireRole } from "@/lib/auth";
import { DEFAULT_MODEL, DEFAULT_REPLY_DELAY_SECONDS, DEFAULT_SYSTEM_PROMPT, mergeAgentConfig } from "@/lib/agent/config";
import { DEFAULT_FIRST_STEPS, MAX_FIRST_STEPS, MAX_STEP_CHARS, parseFirstReplies } from "@/lib/agent/first-replies";
import { DEFAULT_TOOLS, TOOL_LABELS, TOOL_NAMES } from "@/lib/agent/tools";
import { cn } from "@/lib/utils";
import { saveAgentConfig, saveDerivationSettings, saveEventReply, savePipelineColors, saveSimilarSettings } from "./actions";
import { EVENT_LABEL, MAX_EVENT_TEXT, readEventReply } from "@/lib/agent/event-reply";
import { readDerivationSettings, type DerivationSettings } from "@/lib/agent/triage/broker-handoff";
import { SIMILARITY_KEYS, draftNeighborTable, loadOfferableCatalog, type SimilarityKey } from "@/lib/agent/triage/catalog-search";
import { formatNeighborTable, readSimilarSettings } from "@/lib/agent/triage/similar";

type AgentTab = "global" | Channel;
type Tab = "cuentas" | "pipeline" | "marca" | "calendario" | AgentTab;
const TABS: Tab[] = ["cuentas", "whatsapp", "instagram", "facebook", "global", "pipeline", "marca", "calendario"];

export default async function ConfiguracionPage({ searchParams }: PageProps<"/configuracion">) {
  // Solo administradores: la validación es del servidor, no solo ocultar el link del menú.
  const session = await requireRole("admin");
  if (!session) redirect("/");
  const orgId = session.organizationId;

  const params = await searchParams;
  const tab: Tab = TABS.includes(params.tab as Tab) ? (params.tab as Tab) : "cuentas";
  const saved = params.saved === "1";

  const db = getDb();
  const rows = await db.select().from(agentConfigs).where(eq(agentConfigs.organizationId, orgId));

  const tabs = (
    <div className="mb-5 flex gap-1.5">
      {TABS.map((t) => {
        const active = t === tab;
        const on = rows.find((r) => r.scope === t)?.enabled;
        const meta = t === "global" || t === "cuentas" || t === "pipeline" || t === "marca" || t === "calendario" ? null : CHANNEL_META[t];
        const TabIcon = t === "cuentas" ? Link2 : Settings2;
        return (
          <Link
            key={t}
            href={`/configuracion?tab=${t}`}
            className={cn(
              "inline-flex h-9 items-center gap-2 rounded-lg px-3.5 text-[13.5px] font-medium transition-colors",
              active ? "bg-primary text-white" : "border border-line bg-card text-muted hover:text-ink",
            )}
          >
            {meta ? <meta.Icon className={cn("size-4", active ? "text-white" : meta.color)} /> : <TabIcon className="size-4" strokeWidth={1.7} />}
            {meta ? `Agente ${meta.label}` : t === "cuentas" ? "Cuentas" : t === "pipeline" ? "Pipeline" : t === "marca" ? "Marca" : t === "calendario" ? "Calendario" : "Agente general"}
            {meta && <span className={cn("size-1.5 rounded-full", on ? "bg-accent-green" : "bg-muted/40")} />}
          </Link>
        );
      })}
    </div>
  );

  if (tab === "calendario") {
    const integration = await getIntegration(orgId);
    const origin = originFromHeaders(await headers());
    return (
      <>
        <PageHeader title="Configuración" subtitle="Cuentas conectadas por Zernio y agente de IA por canal" />
        {tabs}
        <Card className="p-6">
          <p className="text-[15px] font-semibold text-ink">Calendario de visitas (Cal.com)</p>
          <p className="mb-5 text-[13px] text-muted">
            Cada inmobiliaria conecta su propia cuenta: las visitas que agendes se reservan ahí y nadie más ve tus reservas.
            {params.saved === "1" && <span className="ml-2 font-medium text-accent-green">Guardado.</span>}
            {params.tested === "1" && <span className="ml-2 font-medium text-accent-green">Conexión correcta.</span>}
            {params.disconnected === "1" && <span className="ml-2 font-medium text-accent-green">Desconectado.</span>}
          </p>
          {typeof params.error === "string" && <p className="mb-4 rounded-lg bg-accent-red/10 px-3 py-2 text-[13px] text-accent-red">{params.error}</p>}
          <CalendarForm
            integration={integration}
            webhookUrl={integration ? `${origin}/api/webhooks/calcom/${integration.id}` : null}
            webhookSecret={integration ? webhookSecretOf(integration) : null}
            encryptionOk={encryptionConfigured()}
          />
        </Card>
      </>
    );
  }

  if (tab === "marca") {
    return (
      <>
        <PageHeader title="Configuración" subtitle="Cuentas conectadas por Zernio y agente de IA por canal" />
        {tabs}
        <Card className="p-6">
          <p className="text-[15px] font-semibold text-ink">Marca y contacto</p>
          <p className="mb-5 text-[13px] text-muted">
            Se usa en las fichas públicas de tus propiedades. El WhatsApp de contacto es obligatorio para poder publicar.
            {saved && <span className="ml-2 font-medium text-accent-green">Guardado.</span>}
          </p>
          <BrandingForm branding={await getOrgBranding(orgId)} />
        </Card>
        <Card className="mt-5 p-6">
          <p className="text-[15px] font-semibold text-ink">Aviso de visitas al corredor</p>
          <p className="mb-5 text-[13px] text-muted">
            Cuando alguien pide visitar una propiedad, el agente le avisa por WhatsApp al corredor cargado en esa propiedad. Si
            la propiedad no tiene corredor, el aviso va a este número de respaldo (no puede ser el mismo número del agente). Si
            el corredor no le escribió a tu número en las últimas 24 h, Meta solo deja mandarle una plantilla de utilidad
            aprobada: poné su nombre acá.
          </p>
          {typeof params.error === "string" && <p className="mb-4 rounded-lg bg-accent-red/10 px-3 py-2 text-[13px] text-accent-red">{params.error}</p>}
          <DerivationForm settings={readDerivationSettings((await getOrganization(orgId))?.metadata)} />
        </Card>
      </>
    );
  }

  if (tab === "pipeline") {
    const org = await getOrganization(orgId);
    return (
      <>
        <PageHeader title="Configuración" subtitle="Cuentas conectadas por Zernio y agente de IA por canal" />
        {tabs}
        <Card className="p-6">
          <p className="text-[15px] font-semibold text-ink">Colores del pipeline</p>
          <p className="mb-5 text-[13px] text-muted">
            Cada columna usa el color que elijas. Solo cambia cómo se ve: las etapas y su orden son los mismos para todas las inmobiliarias.
            {saved && <span className="ml-2 font-medium text-accent-green">Guardado.</span>}
          </p>
          <PipelineColorsForm initial={resolveStageColors(org?.metadata)} action={savePipelineColors} />
        </Card>
      </>
    );
  }

  if (tab === "cuentas") {
    const accounts = await db
      .select()
      .from(channelAccounts)
      .where(eq(channelAccounts.organizationId, orgId))
      .orderBy(channelAccounts.createdAt);
    return (
      <>
        <PageHeader title="Configuración" subtitle="Cuentas conectadas por Zernio y agente de IA por canal" />
        {tabs}
        <AccountsPanel
          accounts={accounts.map((a) => ({
            id: a.id,
            channel: a.channel,
            name: a.name,
            handle: a.handle,
            status: a.status,
            historyImportedAt: a.historyImportedAt?.toISOString() ?? null,
          }))}
        />
      </>
    );
  }
  const row = rows.find((r) => r.scope === tab);
  const globalRow = rows.find((r) => r.scope === "global");
  const isGlobal = tab === "global";

  // Lo que el canal hereda si deja un campo vacío.
  const inherited = isGlobal
    ? { systemPrompt: DEFAULT_SYSTEM_PROMPT, model: DEFAULT_MODEL() }
    : mergeAgentConfig(undefined, globalRow);

  // Primeras respuestas: lo guardado en este canal; si no hay nada, la secuencia sugerida (apagada) para editarla.
  const firstReplies = parseFirstReplies(row?.firstReplies);
  const frState = firstReplies ? (firstReplies.enabled ? "on" : "off") : isGlobal ? "off" : "";
  const frSource = firstReplies?.steps.length ? firstReplies.steps : DEFAULT_FIRST_STEPS;
  const frSteps = Array.from({ length: MAX_FIRST_STEPS }, (_, i) => frSource[i] ?? "");
  const error = typeof params.error === "string" ? params.error : null;

  return (
    <>
      <PageHeader title="Configuración" subtitle="Cuentas conectadas por Zernio y agente de IA por canal" />
      {tabs}
      {error && <p className="mb-4 rounded-lg bg-accent-red/10 px-3 py-2 text-[13px] text-accent-red">{error}</p>}

      <form action={saveAgentConfig}>
        <input type="hidden" name="scope" value={tab} />
        <Card className="divide-y divide-line">
          {!isGlobal && (
            <div className="flex items-center gap-4 p-6">
              <span className="grid size-10 place-items-center rounded-full bg-field text-muted">
                <Bot className="size-5" strokeWidth={1.6} />
              </span>
              <div className="flex-1">
                <p className="text-[15px] font-semibold text-ink">Agente activo en {CHANNEL_META[tab].label}</p>
                <p className="text-[13px] text-muted">
                  Apagado, nadie recibe respuestas automáticas por este canal. Cada conversación además se puede pausar desde la bandeja.
                </p>
              </div>
              <label className="relative inline-flex cursor-pointer items-center">
                <input type="checkbox" name="enabled" defaultChecked={row?.enabled ?? false} className="peer sr-only" />
                <span className="h-6 w-11 rounded-full bg-line transition-colors peer-checked:bg-primary peer-focus-visible:ring-2 peer-focus-visible:ring-primary/30" />
                <span className="absolute left-0.5 size-5 rounded-full bg-white shadow-card transition-transform peer-checked:translate-x-5" />
              </label>
            </div>
          )}

          <div className="p-6">
            <label htmlFor="systemPrompt" className="text-[15px] font-semibold text-ink">
              Prompt del sistema
            </label>
            <p className="mb-3 text-[13px] text-muted">
              {isGlobal
                ? "Base para los canales que no tengan uno propio. Vacío usa el prompt por defecto."
                : "Vacío hereda el de General."}
            </p>
            <textarea
              id="systemPrompt"
              name="systemPrompt"
              defaultValue={row?.systemPrompt ?? ""}
              placeholder={inherited.systemPrompt}
              rows={10}
              className="w-full rounded-xl border border-line bg-field px-4 py-3 text-[13.5px] leading-relaxed text-ink placeholder:text-muted/70 focus:border-primary focus:outline-none"
            />
          </div>

          <div className="grid gap-6 p-6 md:grid-cols-2">
            <div>
              <label htmlFor="model" className="text-[15px] font-semibold text-ink">
                Modelo de IA (OpenRouter)
              </label>
              <p className="mb-3 text-[13px] text-muted">
                {isGlobal ? "Slug de OpenRouter (ej. openai/gpt-4.1-mini). Vacío usa OPENROUTER_MODEL." : "Vacío hereda el de General."}
              </p>
              <input
                id="model"
                name="model"
                defaultValue={row?.model ?? ""}
                placeholder={inherited.model}
                className="h-10 w-full rounded-lg border border-line bg-field px-3 text-[13.5px] text-ink placeholder:text-muted/70 focus:border-primary focus:outline-none"
              />
            </div>

            <div>
              <p className="text-[15px] font-semibold text-ink">Derivación a una persona</p>
              <p className="mt-1 text-[13px] leading-relaxed text-muted">
                Es automática: el clasificador evalúa cada mensaje y, ante un reclamo, un pedido de hablar con
                alguien, un asunto delicado o poca certeza, prepara un borrador y pausa la IA en esa
                conversación en vez de responder. El umbral se ajusta más abajo.
              </p>
            </div>
          </div>

          {/* Sin estas casillas, cada guardado escribía enabled_tools = [] y apagaba las herramientas del canal.
              handoff_to_human no se muestra: desde la Fase 12 la derivación la decide el clasificador, no esta casilla. */}
          <div className="p-6">
            <p className="text-[15px] font-semibold text-ink">Herramientas</p>
            <input type="hidden" name="tools" value="handoff_to_human" />
            <div className="mt-3 flex flex-col gap-2">
              {TOOL_NAMES.filter((t) => t !== "handoff_to_human").map((t) => (
                <label key={t} className="flex items-start gap-2.5 text-[13px]">
                  <input
                    type="checkbox"
                    name="tools"
                    value={t}
                    defaultChecked={((row?.enabledTools ?? ("tools" in inherited ? inherited.tools : DEFAULT_TOOLS)) as readonly string[]).includes(t)}
                    className="mt-0.5"
                  />
                  <span>
                    <span className="block font-medium text-ink">{TOOL_LABELS[t].label}</span>
                    <span className="block text-[12px] text-muted">{TOOL_LABELS[t].description}</span>
                  </span>
                </label>
              ))}
            </div>
          </div>

          {/* Política de respuesta automática. Los umbrales viven acá, no repartidos por el
              código: son decisión de cada inmobiliaria y se calibran con mensajes reales. */}
          <div className="p-6">
            <p className="text-[15px] font-semibold text-ink">Respuesta automática</p>
            <p className="mb-4 text-[13px] text-muted">
              Antes de responder, un modelo clasifica el mensaje y el sistema elige el flujo. Un reclamo o un
              pedido de hablar con una persona nunca reciben respuesta automática.
            </p>

            <div className="grid gap-5 md:grid-cols-2">
              <div>
                <label htmlFor="autoReply" className="block text-[13.5px] font-medium text-ink">
                  Modo de envío
                </label>
                <select
                  id="autoReply"
                  name="autoReply"
                  defaultValue={row?.autoReply ?? ""}
                  className="mt-1.5 h-10 w-full rounded-lg border border-line bg-field px-3 text-[13.5px] text-ink focus:border-primary focus:outline-none"
                >
                  <option value="">{isGlobal ? "Automático (por defecto)" : "Heredar de General"}</option>
                  <option value="auto">Automático: responde solo</option>
                  <option value="borrador">Borrador: prepara y espera revisión</option>
                  <option value="off">Apagado: no redacta nada</option>
                </select>
              </div>

              <div>
                <label htmlFor="decisionModel" className="block text-[13.5px] font-medium text-ink">
                  Modelo de clasificación
                </label>
                <input
                  id="decisionModel"
                  name="decisionModel"
                  defaultValue={row?.decisionModel ?? ""}
                  placeholder="typesafe/jev-1.13"
                  className="mt-1.5 h-10 w-full rounded-lg border border-line bg-field px-3 text-[13.5px] text-ink placeholder:text-muted/70 focus:border-primary focus:outline-none"
                />
                <p className="mt-1.5 text-[12px] text-muted">
                  Usa la Decisions API, no la de chat. Vacío usa OPENROUTER_DECISION_MODEL.
                </p>
              </div>

              <div>
                <label htmlFor="minConfidence" className="block text-[13.5px] font-medium text-ink">
                  Confianza mínima
                </label>
                <input
                  id="minConfidence"
                  name="minConfidence"
                  inputMode="decimal"
                  defaultValue={row?.minConfidence ?? ""}
                  placeholder="0.60"
                  className="mt-1.5 h-10 w-full rounded-lg border border-line bg-field px-3 text-[13.5px] text-ink placeholder:text-muted/70 focus:border-primary focus:outline-none"
                />
                <p className="mt-1.5 text-[12px] text-muted">
                  Entre 0 y 1. Por debajo, el agente pide una aclaración en vez de suponer qué necesita.
                </p>
              </div>

              <div>
                <label htmlFor="humanThreshold" className="block text-[13.5px] font-medium text-ink">
                  Umbral de derivación
                </label>
                <input
                  id="humanThreshold"
                  name="humanThreshold"
                  inputMode="decimal"
                  defaultValue={row?.humanThreshold ?? ""}
                  placeholder="0.50"
                  className="mt-1.5 h-10 w-full rounded-lg border border-line bg-field px-3 text-[13.5px] text-ink placeholder:text-muted/70 focus:border-primary focus:outline-none"
                />
                <p className="mt-1.5 text-[12px] text-muted">
                  Cuánta señal de «esto lo tiene que ver una persona» alcanza para derivar. Más bajo, más cauto.
                </p>
              </div>

              <div>
                <label htmlFor="replyDelay" className="block text-[13.5px] font-medium text-ink">
                  Espera antes de responder (segundos)
                </label>
                <input
                  id="replyDelay"
                  name="replyDelay"
                  inputMode="numeric"
                  defaultValue={row?.replyDelaySeconds ?? ""}
                  placeholder={String("replyDelaySeconds" in inherited ? inherited.replyDelaySeconds : DEFAULT_REPLY_DELAY_SECONDS)}
                  className="mt-1.5 h-10 w-full rounded-lg border border-line bg-field px-3 text-[13.5px] text-ink placeholder:text-muted/70 focus:border-primary focus:outline-none"
                />
                <p className="mt-1.5 text-[12px] text-muted">
                  De 0 a 60. Si la persona manda varios mensajes seguidos (o un audio y después texto), el agente espera este
                  tiempo desde el último y contesta una sola vez.
                </p>
              </div>
            </div>

            <p className="mt-4 rounded-lg bg-field px-3 py-2 text-[12.5px] leading-relaxed text-muted">
              Los valores por defecto (0.60 y 0.50) son un punto de partida, no un número calibrado. Para
              ajustarlos con mensajes reales de esta inmobiliaria:{" "}
              <code className="text-[12px]">npx tsx scripts/triage-calibrar.ts mensajes.json</code>
            </p>
          </div>

          {/* Guion de las primeras respuestas: qué dice el bot en sus primeros mensajes de una conversación nueva. */}
          <div className="p-6">
            <p className="text-[15px] font-semibold text-ink">Primeras respuestas</p>
            <p className="mb-4 text-[13px] text-muted">
              Una secuencia corta para las primeras respuestas del bot en una conversación nueva, pensada para quien llega desde un
              anuncio. Cada paso es una guía: el bot la dice con sus palabras, responde primero lo que la persona preguntó y no vuelve
              a preguntar lo que ya sabe. Los datos de propiedades siguen saliendo siempre del catálogo.
            </p>

            <div className="grid gap-5 md:grid-cols-2">
              <div>
                <label htmlFor="frState" className="block text-[13.5px] font-medium text-ink">
                  Estado
                </label>
                <select
                  id="frState"
                  name="frState"
                  defaultValue={frState}
                  className="mt-1.5 h-10 w-full rounded-lg border border-line bg-field px-3 text-[13.5px] text-ink focus:border-primary focus:outline-none"
                >
                  {!isGlobal && <option value="">Heredar de General</option>}
                  <option value="off">Apagadas</option>
                  <option value="on">Activas</option>
                </select>
              </div>
              <div>
                <label htmlFor="frApplies" className="block text-[13.5px] font-medium text-ink">
                  Cuándo se usan
                </label>
                <select
                  id="frApplies"
                  name="frApplies"
                  defaultValue={firstReplies?.appliesTo ?? "anuncios"}
                  className="mt-1.5 h-10 w-full rounded-lg border border-line bg-field px-3 text-[13.5px] text-ink focus:border-primary focus:outline-none"
                >
                  <option value="anuncios">Solo si la conversación viene de un anuncio</option>
                  <option value="todas">En toda conversación nueva</option>
                </select>
              </div>
            </div>

            <div className="mt-5 grid gap-4">
              {frSteps.map((text, i) => (
                <div key={i}>
                  <label htmlFor={`frStep${i + 1}`} className="block text-[13.5px] font-medium text-ink">
                    Respuesta {i + 1}
                    {i > 0 && <span className="ml-1.5 text-[12px] font-normal text-muted">(opcional)</span>}
                  </label>
                  <textarea
                    id={`frStep${i + 1}`}
                    name={`frStep${i + 1}`}
                    defaultValue={text}
                    rows={2}
                    maxLength={MAX_STEP_CHARS}
                    className="mt-1.5 w-full rounded-xl border border-line bg-field px-3.5 py-2.5 text-[13.5px] leading-relaxed text-ink placeholder:text-muted/70 focus:border-primary focus:outline-none"
                  />
                </div>
              ))}
            </div>

            <p className="mt-4 rounded-lg bg-field px-3 py-2 text-[12.5px] leading-relaxed text-muted">
              Se aplica solo mientras nadie del equipo haya escrito en la conversación, y termina cuando el bot recorrió todos los
              pasos. Un reclamo, una tasación o un pedido de visita se atienden por su propio flujo, no por el guion. Probalo en el{" "}
              <Link href="/laboratorio" className="text-primary hover:underline">
                Laboratorio
              </Link>{" "}
              antes de activarlo.
            </p>
          </div>

          <div className="flex items-center justify-end gap-3 p-4">
            {saved && (
              <span className="mr-auto flex items-center gap-1.5 text-[13px] text-accent-green">
                <CheckCircle2 className="size-4" /> Cambios guardados
              </span>
            )}
            <a href={`/configuracion/agente?scope=${tab}`} className="text-[12.5px] text-primary hover:underline">
              Historial, reportes y ejemplos
            </a>
            <input
              name="versionNote"
              maxLength={200}
              placeholder="Qué cambiaste (queda en el historial)"
              className="h-9 w-64 rounded-lg border border-line bg-field px-3 text-[13px] text-ink focus:border-primary focus:outline-none"
            />
            <Button type="submit">Guardar cambios</Button>
          </div>
        </Card>
      </form>
      {isGlobal && <SimilarSettingsCard orgId={orgId} saved={params.saved === "parecidas"} />}
      {tab === "whatsapp" && <EventReplyCard orgId={orgId} saved={params.saved === "evento"} />}
    </>
  );
}

// Respuesta fija de evento (organizations.metadata.respuestaEvento). Va fuera del formulario del agente.
async function EventReplyCard({ orgId, saved }: { orgId: string; saved: boolean }) {
  const settings = readEventReply((await getOrganization(orgId))?.metadata);
  return (
    <Card className="mt-5 p-6">
      <p className="text-[15px] font-semibold text-ink">Respuesta fija de evento</p>
      <p className="mb-5 text-[13px] text-muted">
        Si un mensaje de WhatsApp trae todas las frases (sin importar mayúsculas, tildes ni signos), el agente contesta este
        texto tal cual, una sola vez por chat, y marca el chat y al contacto con la etiqueta «{EVENT_LABEL}». Los mensajes
        siguientes siguen el camino normal. Respeta el interruptor del agente, el de la IA del chat y el modo de respuesta.
        {saved && <span className="ml-2 font-medium text-accent-green">Guardado.</span>}
      </p>
      <form action={saveEventReply} className="grid gap-5">
        <label className="flex items-start gap-2.5 text-[13px]">
          <input type="checkbox" name="enabled" defaultChecked={settings.enabled} className="mt-0.5" />
          <span>
            <span className="block font-medium text-ink">Prendida</span>
            <span className="block text-[12px] text-muted">Prendida, le escribe sola a quien mande el mensaje del evento.</span>
          </span>
        </label>
        <label className="flex items-start gap-2.5 text-[13px]">
          <input type="checkbox" name="soloEvento" defaultChecked={settings.soloEvento} className="mt-0.5" />
          <span>
            <span className="block font-medium text-ink">Solo evento: pausar las respuestas sobre propiedades</span>
            <span className="block text-[12px] text-muted">
              En WhatsApp el agente solo manda esta respuesta fija. Todo lo demás (búsquedas, calificación, derivación a
              corredores, parecidas) no se contesta solo: queda en la campanita para una persona. Destildar lo vuelve a la normalidad.
            </span>
          </span>
        </label>
        <label className="flex flex-col gap-1 text-[12.5px] text-muted">
          Frases que tiene que traer el mensaje (todas), una por renglón
          <textarea name="frases" rows={3} defaultValue={settings.frases.join("\n")} className="w-full rounded-xl border border-line bg-field px-4 py-3 text-[13.5px] leading-relaxed text-ink focus:border-primary focus:outline-none" />
        </label>
        <label className="flex flex-col gap-1 text-[12.5px] text-muted">
          Texto que se manda, palabra por palabra
          <textarea name="texto" rows={3} maxLength={MAX_EVENT_TEXT} defaultValue={settings.texto} className="w-full rounded-xl border border-line bg-field px-4 py-3 text-[13.5px] leading-relaxed text-ink focus:border-primary focus:outline-none" />
        </label>
        <div>
          <Button type="submit">Guardar respuesta de evento</Button>
        </div>
      </form>
    </Card>
  );
}

const SIMILARITY_LABEL: Record<SimilarityKey, string> = {
  zona: "Zona",
  precio: "Precio",
  dormitorios: "Dormitorios",
  tipo: "Tipo",
  superficie: "Superficie (m²)",
  caracteristicas: "Características",
  banos_cocheras: "Baños y cocheras",
};

// Parecidas: pesos, umbral y zonas vecinas de la inmobiliaria (organizations.metadata.parecidas). Va fuera del
// formulario del agente: son dos formularios distintos.
async function SimilarSettingsCard({ orgId, saved }: { orgId: string; saved: boolean }) {
  const [org, catalog] = await Promise.all([getOrganization(orgId), loadOfferableCatalog(orgId, { network: true })]);
  const settings = readSimilarSettings(org?.metadata);
  const table = settings.neighbors ?? draftNeighborTable(catalog);
  return (
    <Card className="mt-5 p-6">
      <p className="text-[15px] font-semibold text-ink">Propiedades parecidas</p>
      <p className="mb-5 text-[13px] text-muted">
        Cuando lo que piden no está (reservada, vendida o sin coincidencia exacta), el agente manda las 3 más parecidas de tu
        cartera y de la red, con su porcentaje. Cada característica suma su peso; la que no tiene dato no cuenta y el resto se
        reparte. Debajo del umbral no se muestra.
        {saved && <span className="ml-2 font-medium text-accent-green">Guardado.</span>}
      </p>
      <form action={saveSimilarSettings} className="grid gap-5">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {SIMILARITY_KEYS.map((k) => (
            <label key={k} className="flex flex-col gap-1 text-[12.5px] text-muted">
              {SIMILARITY_LABEL[k]}
              <input name={`peso_${k}`} type="number" min={0} max={100} defaultValue={settings.weights[k]} className={settingsField} />
            </label>
          ))}
          <label className="flex flex-col gap-1 text-[12.5px] text-muted">
            Umbral (%)
            <input name="umbral" type="number" min={0} max={100} defaultValue={settings.threshold} className={settingsField} />
          </label>
        </div>
        <label className="flex items-start gap-2.5 text-[13px]">
          <input type="checkbox" name="otrosTipos" defaultChecked={settings.otherTypes} className="mt-0.5" />
          <span>
            <span className="block font-medium text-ink">Si no hay del tipo pedido, ofrecer otros tipos de la misma operación</span>
            <span className="block text-[12px] text-muted">
              Sin coincidencia ni parecidas, el agente dice lo que buscó («Casas en alquiler no tengo ahora»), manda hasta 3 de
              otro tipo en esa operación y, si tampoco hay, nombra lo que sí tenés.
            </span>
          </span>
        </label>
        <label className="flex flex-col gap-1 text-[12.5px] text-muted">
          Zonas vecinas: una zona por renglón, «Zona: vecina, vecina». Si un nombre está en dos localidades, va con la localidad
          entre paréntesis, como «Centro (Rosario)».
          {!settings.neighbors && (
            <span className="font-medium text-ink">Borrador generado desde las zonas cargadas, sin revisar: dejá solo las linderas y guardá.</span>
          )}
          <textarea
            name="zonasVecinas"
            rows={14}
            defaultValue={formatNeighborTable(table)}
            className="w-full rounded-xl border border-line bg-field px-4 py-3 font-mono text-[12.5px] leading-relaxed text-ink focus:border-primary focus:outline-none"
          />
        </label>
        <div className="flex items-center gap-3">
          <Button type="submit">Guardar parecidas</Button>
          <Button type="submit" name="accion" value="borrador" variant="secondary">
            Volver al borrador de zonas
          </Button>
        </div>
      </form>
    </Card>
  );
}

const settingsField = "h-9 rounded-lg border border-line bg-field px-3 text-[13.5px] text-ink focus:border-primary focus:outline-none";

function DerivationForm({ settings }: { settings: DerivationSettings }) {
  return (
    <form action={saveDerivationSettings} className="grid max-w-2xl gap-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-[12.5px] text-muted">
          WhatsApp de respaldo (con código de país)
          <input name="whatsapp" defaultValue={settings.whatsapp ?? ""} placeholder="5493415550000" inputMode="tel" className={settingsField} />
        </label>
        <label className="flex flex-col gap-1 text-[12.5px] text-muted">
          A nombre de
          <input name="nombre" defaultValue={settings.nombre ?? ""} maxLength={80} placeholder="Recepción" className={settingsField} />
        </label>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-[12.5px] text-muted">
          Plantilla de utilidad aprobada (nombre en Meta)
          <input name="plantilla" defaultValue={settings.plantilla ?? ""} placeholder="aviso_corredor_visita" className={settingsField} />
        </label>
        <label className="flex flex-col gap-1 text-[12.5px] text-muted">
          Idioma de la plantilla
          <input name="idioma" defaultValue={settings.idioma} placeholder="es_AR" className={settingsField} />
        </label>
      </div>
      <div>
        <Button type="submit">Guardar aviso</Button>
      </div>
    </form>
  );
}
