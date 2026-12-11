import { getRootDb } from "@/db";
import { aiUsageLogs } from "@/db/schema";
import { reportIncident } from "@/lib/incidents/report";
import { safeError } from "@/lib/safe-error";

type UsageRow = typeof aiUsageLogs.$inferInsert;

/** Un entero para las columnas de tokens: un decimal o un texto ahí hace fallar el insert entero. */
const int = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.round(n) : null);

/** Costo en USD con la escala de la columna (numeric 12,6). `String(1e-7)` daría notación científica. */
export const usd = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n >= 0 && n < 1e6 ? n.toFixed(6) : null);

/**
 * Registra una llamada a un modelo en `ai_usage_logs`.
 *
 * - Va por la conexión normal (`getRootDb`), no por la del contexto: dentro del Laboratorio `getDb()` es una
 *   transacción que se revierte, así que el uso (y el costo) de cada corrida se perdía. Y si el insert fallaba ahí
 *   adentro, dejaba la transacción abortada y el resto de la corrida fallaba con otro error.
 * - Nunca rompe la respuesta, pero ya no falla en silencio: antes un `.catch(() => {})` escondía por qué no se
 *   guardaba nada. Ahora queda en el log del servidor y como incidente («No se pudo registrar el uso de IA»).
 */
export async function insertUsageLog(row: UsageRow): Promise<void> {
  try {
    await getRootDb()
      .insert(aiUsageLogs)
      .values({
        ...row,
        promptTokens: int(row.promptTokens),
        completionTokens: int(row.completionTokens),
        totalTokens: int(row.totalTokens),
        latencyMs: int(row.latencyMs),
      });
  } catch (err) {
    const detail = safeError(err);
    console.error(`[ai_usage_logs] No se pudo registrar el uso de ${row.function} (${row.model}): ${detail}`);
    await reportIncident({
      organizationId: row.organizationId,
      module: "agente",
      key: "ai-usage-log",
      message: "No se pudo registrar el uso de IA (ai_usage_logs): el consumo y el costo no se están midiendo",
      detail,
      severity: "advertencia",
      context: { funcion: row.function, modelo: row.model },
    }).catch(() => {});
  }
}
