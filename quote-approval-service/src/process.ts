/** Processes the sample drafts and writes ../outputs/routing_results.json. Run with: npm run process */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApp, DATA_PACK_DIR, SERVICE_DIR } from "./bootstrap.ts";
import { openStockApi } from "./mockStock.ts";
import { toRoutingResult, type RoutingResult } from "./routingResult.ts";

// The sample drafts only make sense at the date in approval_rules.md.
process.env.APP_NOW ||= "2026-10-12T09:30:00-05:00";

const stockApi = await openStockApi();
const { workflow, store } = createApp(stockApi.url);
try {
  const { drafts } = JSON.parse(readFileSync(join(DATA_PACK_DIR, "draft_quotes.json"), "utf8"));
  const known = new Set(workflow.list().map((q) => q.draftId));
  const results: RoutingResult[] = [];

  // One at a time, in file order, so a duplicate always points back to the earlier draft.
  for (const draft of drafts) {
    try {
      results.push(toRoutingResult(await workflow.submit(draft)));
    } catch (error) {
      // One bad draft must not stop the others.
      console.error(`${draft?.draft_id ?? "(no draft_id)"} failed: ${(error as Error).message}`);
      process.exitCode = 1;
    }
  }

  // At the top of the repository, next to the README.
  const outputDir = join(SERVICE_DIR, "../outputs");
  const outputPath = join(outputDir, "routing_results.json");
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(outputPath, JSON.stringify(results, null, 2) + "\n");

  console.table(results.map((r) => ({ ...r, specialist_review_flags: r.specialist_review_flags.length })));
  const reused = results.filter((r) => known.has(r.draft_id)).length;
  if (reused > 0) {
    console.log(`${reused} of these were processed in an earlier run and were not evaluated again.`);
  }
  console.log(`Wrote ${results.length} results to ${outputPath}`);
} finally {
  store.close();
  stockApi.stop();
}
