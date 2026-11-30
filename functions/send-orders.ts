import { STALE_MS, UNFINISHED, stale } from "./lib/ledger";
import type { SalesOrderRecord } from "./lib/ledger";
import { isRecordId } from "./lib/problem";
import { claimOrder, giveUp, run, waitedTooLong } from "./lib/send";
import type { Context, Outcome } from "./lib/send";
import { contextFor, readSettings } from "./lib/start";

export const config: SwellConfig = {
  kind: "workflow",
  description:
    "Send orders to NetSuite: the one an event or a dashboard action asks for, the selected orders or records, or every order that is not finished",
  action: true,
};

/**
 * The one place where orders are sent. A run is started
 * - by order-events, for one order's record
 * - by Send to NetSuite on an order, and Retry on a record (also through the Agent)
 * - by the bulk actions of the order list and of the NetSuite sales orders list
 * - by Retry failed orders on the app's page
 * - by the 15-minute schedule, for records that still wait for NetSuite
 *
 * A step is the unit that is repeated after a failure. Repeating one is safe: every record
 * continues from what the ledger holds.
 */

// NetSuite serves a development account 5 requests at a time, shared with other integrations;
// an order is about five requests
const BATCH = 5;
// A single order is retried for about ten minutes, then left to the schedule
const ONE = { retries: { limit: 5, delay: "20 seconds", backoff: "exponential" }, timeout: "5 minutes" } as const;
const MANY = { retries: { limit: 4, delay: "20 seconds", backoff: "exponential" }, timeout: "10 minutes" } as const;

type Target =
  | { kind: "record"; id: string }
  | { kind: "order"; id: string }
  | { kind: "records"; query: Record<string, any> }
  | { kind: "orders"; query: Record<string, any> }
  | { kind: "unfinished" }
  | { kind: "stale" };

interface Batch {
  cursor?: string;
  done: boolean;
  halted: boolean;
  sent: number;
  failed: number;
  skipped: number;
}

function readTarget(data: Record<string, any>, trigger: string | undefined): Target | undefined {
  if (trigger !== "action") {
    if (isRecordId(data.salesorder_id)) {
      return { kind: "record", id: data.salesorder_id };
    }
    return data.stale === true ? { kind: "stale" } : undefined;
  }
  const action = data.$action;
  if (action?.source === "bulk" && action.selection?.query) {
    return action.id === "send-selected" ? { kind: "orders", query: action.selection.query } : { kind: "records", query: action.selection.query };
  }
  if (action?.source === "settings") {
    return { kind: "unfinished" };
  }
  if (isRecordId(action?.record_id)) {
    return action.id === "send-order" ? { kind: "order", id: action.record_id } : { kind: "record", id: action.record_id };
  }
  return undefined;
}

async function context(swell: SwellWorkflowAPI): Promise<Context> {
  return contextFor(swell, await readSettings(swell));
}

function failStep(outcome: Outcome): never {
  // NetSuite is unreachable or busy, or another run holds the record: failing the step makes
  // the workflow wait and repeat it
  throw new Error(outcome.message);
}

async function processOne(swell: SwellWorkflowAPI, target: Extract<Target, { kind: "record" | "order" }>) {
  const ctx = await context(swell);
  let outcome: Outcome;
  if (target.kind === "order") {
    const { rec } = await claimOrder(ctx, target.id, "dashboard");
    outcome = await run(ctx, rec);
  } else {
    const rec = (await swell.get(`/salesorders/${target.id}`)) as SalesOrderRecord;
    if (!rec?.id) {
      return { result: "missing", message: "The record no longer exists." };
    }
    outcome = await run(ctx, rec);
  }
  if (outcome.result === "retry" || outcome.result === "busy") {
    failStep(outcome);
  }
  return { result: outcome.result, number: outcome.rec.number || null, message: outcome.message };
}

async function nextRecords(swell: SwellWorkflowAPI, target: Target, cursor: string | undefined): Promise<Record<string, any>[]> {
  const selection = target.kind === "records" || target.kind === "orders" ? target.query : {};
  const conditions = [
    ...(selection.$and || []),
    ...(target.kind === "unfinished" ? [UNFINISHED] : []),
    ...(target.kind === "stale" ? stale(new Date(Date.now() - STALE_MS).toISOString()).$and : []),
    ...(cursor ? [{ id: { $gt: cursor } }] : []),
  ];
  const page = (await swell.get(target.kind === "orders" ? "/orders" : "/salesorders", {
    ...selection,
    // The store refuses an empty $and
    ...(conditions.length > 0 ? { $and: conditions } : {}),
    sort: "id asc",
    limit: BATCH,
  })) as { results?: Record<string, any>[] };
  return page?.results || [];
}

async function processBatch(swell: SwellWorkflowAPI, target: Target, cursor: string | undefined): Promise<Batch> {
  const ctx = await context(swell);
  const batch: Batch = { cursor, done: false, halted: false, sent: 0, failed: 0, skipped: 0 };
  const records = await nextRecords(swell, target, cursor);
  for (const record of records) {
    if (target.kind === "stale" && waitedTooLong(ctx, record as SalesOrderRecord)) {
      await giveUp(ctx, record as SalesOrderRecord);
      batch.failed += 1;
      batch.cursor = record.id;
      continue;
    }
    let outcome: Outcome;
    try {
      if (target.kind === "orders") {
        const { rec } = await claimOrder(ctx, record.id, "dashboard");
        outcome = await run(ctx, rec);
      } else {
        outcome = await run(ctx, record as SalesOrderRecord);
      }
    } catch (err) {
      // A fault of the store or of the app on this one record, which now holds the message.
      // The records after it are not kept waiting
      console.error(`Unable to send ${target.kind === "orders" ? "order" : "record"} ${record.id}`, (err as Error)?.message || err);
      batch.failed += 1;
      batch.cursor = record.id;
      continue;
    }
    if (outcome.result === "retry" && target.kind !== "stale") {
      failStep(outcome);
    }
    if (outcome.result === "failed" && outcome.rec.problem_code === "connection") {
      batch.halted = true;
      batch.failed += 1;
      return batch;
    }
    batch.sent += outcome.result === "sent" ? 1 : 0;
    batch.failed += outcome.result === "failed" ? 1 : 0;
    batch.skipped += outcome.result === "skipped" ? 1 : 0;
    batch.cursor = record.id;
  }
  batch.done = records.length < BATCH;
  return batch;
}

export default class SendOrders {
  async run(req: SwellWorkflowRequest, step: SwellWorkflowStep) {
    const target = readTarget((req.data || {}) as Record<string, any>, req.workflow?.trigger);
    if (!target) {
      return { result: "ignored", message: "The run names nothing to send." };
    }
    if (target.kind === "record" || target.kind === "order") {
      return step.do("order", ONE, () => processOne(req.swell, target));
    }
    const totals = { sent: 0, failed: 0, skipped: 0, halted: false };
    let cursor: string | undefined;
    for (let index = 1; ; index++) {
      const batch = (await step.do(`orders ${index}`, MANY, () => processBatch(req.swell, target, cursor))) as Batch;
      totals.sent += batch.sent;
      totals.failed += batch.failed;
      totals.skipped += batch.skipped;
      cursor = batch.cursor;
      if (batch.halted) {
        totals.halted = true;
        break;
      }
      if (batch.done) {
        break;
      }
    }
    return totals;
  }
}
