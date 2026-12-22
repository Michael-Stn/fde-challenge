/** Starts the API. Run "npm run process" first to load the sample drafts. */
import { createApi } from "./api.ts";
import { createApp } from "./bootstrap.ts";
import { jsonLog } from "./logger.ts";

const REFRESH_MS = 15 * 60_000;

const { workflow, store, clock, monitor, refresh } = createApp(process.env.STOCK_API_URL || undefined);
refresh();
setInterval(() => {
  try {
    refresh();
  } catch (error) {
    jsonLog("error", "refresh_failed", { message: (error as Error).message });
  }
}, REFRESH_MS).unref();

// Local only by default, because the user header is not real authentication.
const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 3000);
const server = createApi(workflow, clock, monitor).listen(port, host, (error) => {
  if (error) {
    jsonLog("error", "start_failed", { message: error.message });
    process.exit(1);
  }
  jsonLog("info", "started", { url: `http://${host}:${port}` });
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close(() => {
      store.close();
      process.exit(0);
    });
  });
}
