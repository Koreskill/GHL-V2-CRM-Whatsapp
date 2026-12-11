// Resumen de un error apto para logs: sin los parámetros de la consulta (Drizzle los agrega como
// "params: ..." y ahí van nombres, teléfonos y textos de mensajes) ni el `detail` de Postgres.
export function safeError(err: unknown): string {
  // Un texto ya es un resumen armado por el código (p. ej. el `error` de aiDecide): se muestra tal cual, en una línea.
  // Antes salía «error desconocido» y escondía el motivo real (pasó en el Laboratorio).
  if (typeof err === "string") {
    // Por las dudas, sin números de teléfono (un error de un proveedor puede repetir el destinatario).
    const line = err.split("\n")[0].replace(/params:.*$/i, "").replace(/\+?\d[\d\s-]{7,}\d/g, "[número]").trim();
    return line.slice(0, 300) || "error desconocido";
  }
  if (!(err instanceof Error)) return "error desconocido";
  const cause = (err as { cause?: { code?: string; message?: string } }).cause;
  if (cause?.code || cause?.message) {
    return [cause.code, cause.message?.split("\n")[0]].filter(Boolean).join(" ").slice(0, 300);
  }
  const firstLine = err.message.split("\n")[0].replace(/params:.*$/i, "").trim();
  return `${err.name}: ${firstLine}`.slice(0, 300);
}
