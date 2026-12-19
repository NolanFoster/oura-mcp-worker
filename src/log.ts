type LogValue = string | number | boolean | null;

export function logInfo(event: string, fields: Record<string, LogValue> = {}): void {
  console.log(JSON.stringify({ level: "info", event, ...fields }));
}

export function logWarn(event: string, fields: Record<string, LogValue> = {}): void {
  console.warn(JSON.stringify({ level: "warn", event, ...fields }));
}

export function logError(event: string, fields: Record<string, LogValue> = {}): void {
  console.error(JSON.stringify({ level: "error", event, ...fields }));
}
