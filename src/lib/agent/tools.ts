import { eq } from "drizzle-orm";
import type { ChatCompletionTool } from "openai/resources/chat/completions";
import { getDb } from "@/db";
import { conversations } from "@/db/schema";

export const TOOL_NAMES = ["handoff_to_human", "buscar_en_red"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

// Lo que tiene un canal sin herramientas configuradas. La búsqueda en la red NO va acá: mostrarle a un
// cliente propiedades de otra inmobiliaria es una decisión de cada inmobiliaria, se prende a mano.
export const DEFAULT_TOOLS: readonly ToolName[] = ["handoff_to_human"];

export const TOOL_LABELS: Record<ToolName, { label: string; description: string }> = {
  handoff_to_human: {
    label: "Derivar a una persona",
    description: "Pausa la IA en la conversación para que un vendedor la tome.",
  },
  buscar_en_red: {
    label: "Buscar en la red",
    description:
      "Además de la cartera propia, ofrece propiedades publicadas en la red por otras inmobiliarias, con la inmobiliaria que la comercializa en la ficha. La cartera propia va primero.",
  },
};

// Definiciones para function calling. Desde la Fase 12 el triaje no le pasa herramientas al modelo: la
// búsqueda en la red la hace el código (catalog-search), no el modelo.
export const TOOL_DEFINITIONS: Partial<Record<ToolName, ChatCompletionTool>> = {
  handoff_to_human: {
    type: "function",
    function: {
      name: "handoff_to_human",
      description:
        "Deriva la conversación a un vendedor humano y pausa las respuestas automáticas. Usala cuando la persona pide hablar con alguien, está molesta, o el tema requiere a un asesor.",
      parameters: {
        type: "object",
        properties: { reason: { type: "string", description: "Motivo breve de la derivación" } },
        required: ["reason"],
        additionalProperties: false,
      },
    },
  },
};

export type ToolContext = { conversationId: string };

// El motivo que escribe el modelo no se loguea: puede contener datos del cliente.
export async function runTool(name: string, _rawArgs: string, ctx: ToolContext): Promise<{ output: string; handoff?: boolean }> {
  if (name === "handoff_to_human") {
    await getDb()
      .update(conversations)
      .set({ aiEnabled: false })
      .where(eq(conversations.id, ctx.conversationId));
    console.log(`[agent] derivado a humano: ${ctx.conversationId}`);
    return { output: "Conversación derivada a un vendedor. Despedite brevemente avisando que una persona continúa.", handoff: true };
  }
  return { output: `Herramienta desconocida: ${name}` };
}
