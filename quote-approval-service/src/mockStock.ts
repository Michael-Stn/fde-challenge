import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { DATA_PACK_DIR } from "./bootstrap.ts";

export interface StockApi {
  url: string;
  stop: () => void;
}

/**
 * Uses STOCK_API_URL when it is set. Otherwise starts the local mock from the data
 * pack on a free port, because there is no access to the real API.
 */
export async function openStockApi(): Promise<StockApi> {
  if (process.env.STOCK_API_URL) return { url: process.env.STOCK_API_URL, stop: () => {} };

  const port = await freePort();
  // The mock cannot start with a blank number, so blank settings are left out.
  const settings = Object.entries(process.env).filter(([name, value]) => !name.startsWith("MOCK_") || value);
  const mock = spawn("python3", [join(DATA_PACK_DIR, "mock_stock_api.py")], {
    env: { ...Object.fromEntries(settings), PORT: String(port) },
    stdio: "ignore",
  });
  let failure: string | null = null;
  mock.on("error", (error) => (failure = error.message));
  mock.on("exit", (code) => (failure ??= `it exited with code ${code}`));
  const stop = () => void mock.kill();
  process.once("exit", stop);

  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50 && failure === null; i++) {
    // Any answer means it is running, even one of its simulated 503s.
    const up = await fetch(`${url}/v1/health`).then(() => true, () => false);
    if (up) return { url, stop };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  stop();
  throw new Error(`could not start the stock mock (${failure ?? "no answer after 5 seconds"}); Python 3.9+ is required`);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}
