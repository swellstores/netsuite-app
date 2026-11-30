import { raiseAlert } from "./lib/alerts";
import { NetSuiteError } from "./lib/netsuite";
import { addCounts, emptyCounts, finishPull, pullCustomers, pullItems, pullOrders, resolveRules, startPull } from "./lib/pull";
import type { Counts, Page, PullContext, PullRecord } from "./lib/pull";
import { missingConnection } from "./lib/settings";
import { contextFor, readSettings } from "./lib/start";

export const config: SwellConfig = {
  kind: "workflow",
  description: "Read what changed in NetSuite: customers, prices, stock, and the invoices, payments and fulfillments of the app's sales orders",
  action: true,
};

/**
 * Started every 15 minutes by the schedule, by Get changes from NetSuite now, and by Sync all
 * prices and stock (a full sync). Each page is one step: a step that fails is repeated with
 * backoff, and a page already done is never read twice in the same run.
 */

const PAGE = { retries: { limit: 4, delay: "30 seconds", backoff: "exponential" }, timeout: "3 minutes" } as const;
// A full sync of a large catalog takes many pages; a check for changes takes a few
const MAX_PAGES = 500;

async function context(swell: SwellWorkflowAPI): Promise<PullContext> {
  return contextFor(swell, await readSettings(swell));
}

type Source = "customers" | "items" | "orders";

/** A page that NetSuite refuses for good ends that source, not the run: the others may still work */
async function page(source: Source, swell: SwellWorkflowAPI, pull: PullRecord, cursor: string, ruleIds: unknown): Promise<Page & { stop?: string; connection?: boolean }> {
  const ctx = await context(swell);
  try {
    if (source === "customers") return await pullCustomers(ctx, pull, cursor);
    if (source === "items") return await pullItems(ctx, pull, cursor, ruleIds as any);
    return await pullOrders(ctx, cursor);
  } catch (err) {
    if (err instanceof NetSuiteError && !err.temporary) {
      return { cursor, done: true, counts: { errors: [`${source}: ${err.message}`] }, stop: err.message, connection: err.connection };
    }
    throw err;
  }
}

export default class PullChanges {
  async run(req: SwellWorkflowRequest, step: SwellWorkflowStep) {
    const data = (req.data || {}) as Record<string, any>;
    const full = data.full === true || data.$action?.id === "full-sync";
    const source = req.workflow?.trigger === "action" ? "dashboard" : data.source || "schedule";

    const pull = (await step.do("start", async () => {
      const ctx = await context(req.swell);
      if (missingConnection(ctx.settings).length > 0) {
        return null;
      }
      return (await startPull(ctx, full ? "full" : "changes", source)) || null;
    })) as PullRecord | null;
    if (!pull) {
      return { result: "skipped", message: "Not connected yet, or another check is running." };
    }

    const rules = (await step.do("price levels", PAGE, async () => {
      const ctx = await context(req.swell);
      try {
        return await resolveRules(ctx);
      } catch (err) {
        if (err instanceof NetSuiteError && !err.temporary) {
          return { rules: [], unknown: [], error: err.message };
        }
        throw err;
      }
    })) as { rules: unknown[]; unknown: string[]; error?: string };

    let counts: Counts = emptyCounts();
    if (rules.unknown.length > 0) {
      counts = addCounts(counts, { errors: [`NetSuite has no price level ${rules.unknown.join(", ")}, named under Customers in the app's settings.`] });
    }
    let halted = false;
    // A source that stopped leaves its window unread: the next check reads it again
    let stopped = Boolean(rules.error);
    if (rules.error) {
      counts = addCounts(counts, { errors: [`Price levels: ${rules.error}`] });
    }
    for (const source of ["customers", "items", "orders"] as Source[]) {
      let cursor = "";
      for (let index = 1; index <= MAX_PAGES; index++) {
        const result = await step.do(`${source} ${index}`, PAGE, () => page(source, req.swell, pull, cursor, rules.rules));
        counts = addCounts(counts, result.counts);
        cursor = result.cursor;
        stopped = stopped || Boolean(result.stopped || result.stop);
        if (result.connection) {
          halted = true;
          await step.do(`alert ${source}`, async () => {
            await raiseAlert(req.swell, "connection", result.stop as string, "Reading changes from NetSuite");
            return true;
          });
        }
        if (result.done || result.stop) {
          break;
        }
      }
      if (halted) {
        break;
      }
    }

    await step.do("finish", async () => {
      await finishPull(await context(req.swell), pull, counts, halted, stopped);
      return true;
    });
    return { ...counts, unmatched: counts.unmatched.length, halted };
  }
}
