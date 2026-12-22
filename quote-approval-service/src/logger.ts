export type LogLevel = "info" | "warn" | "error";
export type Log = (level: LogLevel, event: string, fields?: Record<string, unknown>) => void;

/**
 * One JSON object per line, so any log tool can search it. Log IDs only: never
 * customer names, prices, notes or request bodies. Uses real time even when APP_NOW is set.
 */
export const jsonLog: Log = (level, event, fields = {}) => {
  const line = JSON.stringify({ time: new Date().toISOString(), level, event, ...fields });
  if (level === "info") console.log(line);
  else console.error(line);
};
