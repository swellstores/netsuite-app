/**
 * Sends one Swell order to NetSuite, one step at a time, with the ledger record as the state.
 *
 *   claim the record → customer → items → sales order → read it back → (close it, if canceled)
 *
 * Every step is saved before the next begins, so any caller (a store event, a dashboard
 * action, the Agent, a retry) can pick a record up where the last attempt stopped:
 * - a record that is being worked on is locked; of several attempts that start at the same
 *   moment only one gets it
 * - before the create call the record is marked as submitted. A record still marked on a
 *   later attempt means the answer never came, and the sales order is looked up by its
 *   external ID before it is sent again. NetSuite also refuses a second record with the
 *   same external ID, which the app then looks up the same way
 */

import { raiseAlert, settleAlerts } from "./alerts";
import { ensureCustomer } from "./customers";
import { describe, externalId, findByOrder, claim as claimRecord, provisionalName, save, take } from "./ledger";
import type { SalesOrderRecord } from "./ledger";
import { NetSuiteError, createRecord, getRecord, recordLink, suiteql, updateRecord } from "./netsuite";
import type { Connection } from "./netsuite";
import { Problem, round2 } from "./problem";
import type { SwellRecord } from "./problem";
import { salesOrderByExternalId, salesOrderById } from "./queries";
import { buildSalesOrder, poNumber, resolveItems, totalNote } from "./salesorder";
import { APP_ID, closeOnCancel } from "./settings";
import type { Settings, StoreClient } from "./settings";

// Longer than an attempt takes when NetSuite is slow. A run that dies leaves the record locked
// this long, then the next attempt takes it
const LOCK_MS = 5 * 60 * 1000;
// NetSuite may finish a create after the app stopped waiting for it: sales orders with
// user-event scripts can take minutes
const SETTLE_MS = 5 * 60 * 1000;
// How long an order that NetSuite cannot take right now is tried again before it is handed to the merchant
const GIVE_UP_MS = 24 * 60 * 60 * 1000;

export interface Context {
  swell: StoreClient;
  settings: Settings;
  conn: Connection;
  now?: () => Date;
}

export type Result =
  /** The sales order is in NetSuite, and closed if the order was canceled */
  | "sent"
  /** Nothing was left to do */
  | "exists"
  /** Another attempt is working on it */
  | "busy"
  /** It needs the merchant. The record says why */
  | "failed"
  /** The app does not send this order */
  | "skipped"
  /** NetSuite could not be reached or is busy. The same attempt can succeed later */
  | "retry";

export interface Outcome {
  rec: SalesOrderRecord;
  result: Result;
  message: string;
}

function now(ctx: Context): Date {
  return ctx.now ? ctx.now() : new Date();
}

function lock(from: Date): Partial<SalesOrderRecord> {
  return { locked_until: new Date(from.getTime() + LOCK_MS).toISOString(), date_attempted: from.toISOString() };
}

export function readOrder(swell: StoreClient, orderId: string): Promise<SwellRecord> {
  return swell.get(`/orders/${orderId}`, { expand: ["account", "items.product", "items.variant"] }) as Promise<SwellRecord>;
}

function orderDetails(order: SwellRecord): Partial<SalesOrderRecord> {
  return {
    name: provisionalName(String(order.number || "")),
    order_number: String(order.number || ""),
    account_id: order.account_id || null,
    amount: Number(order.grand_total) || 0,
    currency: order.currency,
    customer_name: order.account?.billing?.company || order.billing?.company || order.billing?.name || order.account?.name || null,
    customer_email: order.account?.email || null,
    po_number: poNumber(order) || null,
  };
}

/** True for a record with nothing left to do */
export function isComplete(rec: SalesOrderRecord): boolean {
  if (rec.status === "resolved") {
    return true;
  }
  if (rec.status === "skipped") {
    // A draft is sent once it is placed
    return rec.problem_code !== "draft";
  }
  return rec.status === "sent" && Boolean(rec.netsuite_id) && rec.cancel !== "requested";
}

/** The record for an order: found, or written now */
export async function claimOrder(ctx: Context, orderId: string, source: string): Promise<{ rec: SalesOrderRecord; created: boolean }> {
  const order = await readOrder(ctx.swell, orderId).catch(() => undefined);
  const at = now(ctx).toISOString();
  return claimRecord(ctx.swell, orderId, {
    source,
    ...(order?.id ? orderDetails(order) : { name: provisionalName(undefined) }),
    date_attempted: at,
    date_pending: at,
  });
}

/** Finds the app's sales order for the order, after an answer was lost or NetSuite refused a second copy */
async function lookUp(ctx: Context, orderId: string): Promise<{ id: string; tranid?: string; status?: string; total?: number } | undefined> {
  const { items } = await suiteql<{ id: string | number; tranid?: string; status?: string; foreigntotal?: string | number }>(
    ctx.conn,
    salesOrderByExternalId(externalId(orderId)),
    { limit: 2, what: "read sales orders" },
  );
  const row = items[0];
  return row ? { id: String(row.id), tranid: row.tranid, status: row.status, total: row.foreigntotal === undefined ? undefined : Number(row.foreigntotal) } : undefined;
}

async function readBack(ctx: Context, id: string): Promise<{ tranid?: string; status?: string; total?: number }> {
  const { items } = await suiteql<{ tranid?: string; status?: string; foreigntotal?: string | number }>(ctx.conn, salesOrderById(id), {
    limit: 1,
    what: "read sales orders",
  });
  const row = items[0] || {};
  return { tranid: row.tranid, status: row.status, total: row.foreigntotal === undefined || row.foreigntotal === null ? undefined : Number(row.foreigntotal) };
}

/** Creates the sales order, or adopts the one an earlier attempt created */
async function sendOrder(ctx: Context, rec: SalesOrderRecord): Promise<void> {
  const orderId = rec.order_id as string;
  const order = await readOrder(ctx.swell, orderId);
  if (!order?.id) {
    throw new Problem("failed", "no_order", "The order no longer exists.");
  }
  if (!rec.order_number) {
    await save(ctx.swell, rec, orderDetails(order));
  }
  if (order.draft && !rec.netsuite_id && !rec.date_submitted) {
    // order.submitted is also recorded for drafts. The record waits for the order to be placed
    throw new Problem("skipped", "draft", "The order is a draft. It is sent to NetSuite when it is placed.");
  }
  // A canceled order is never created now, but one whose create may have gone through is
  // looked up, so that it can be closed
  const canceled = Boolean(order.canceled) || rec.cancel === "requested";
  if (canceled && !rec.netsuite_id && !rec.date_submitted) {
    throw new Problem("skipped", "canceled", "The order was canceled before it was sent to NetSuite.");
  }
  if (ctx.settings.orders?.customers === "business" && order.account?.type !== "business") {
    throw new Problem("skipped", "not_business", "Only orders from business accounts are sent to NetSuite, under Orders in the app's settings.");
  }

  // A sales order the record knows is adopted; one whose create had no answer is looked up
  let found: { id: string; tranid?: string; status?: string; total?: number } | undefined = rec.netsuite_id ? { id: rec.netsuite_id } : undefined;
  if (!found && rec.date_submitted) {
    found = await lookUp(ctx, orderId);
    if (!found && now(ctx).getTime() - new Date(rec.date_submitted).getTime() < SETTLE_MS) {
      throw new NetSuiteError("unavailable", 0, "NetSuite has not confirmed the last attempt yet. The app tries again in a few minutes.");
    }
  }
  if (!found && canceled) {
    throw new Problem("skipped", "canceled", "The order was canceled, and NetSuite has no sales order for it.");
  }

  if (!found) {
    const customerId = await ensureCustomer(ctx.swell, ctx.conn, ctx.settings, order.account);
    const itemIds = await resolveItems(ctx.conn, ctx.settings, order);
    const built = buildSalesOrder(order, ctx.settings, customerId, itemIds);
    await save(ctx.swell, rec, { customer_id: customerId, lines: built.lines, date_submitted: now(ctx).toISOString() });
    try {
      const id = await createRecord(ctx.conn, "salesOrder", built.body);
      found = { id };
    } catch (err) {
      if (err instanceof NetSuiteError && err.kind === "duplicate") {
        found = await lookUp(ctx, orderId);
      }
      if (!found) {
        if (err instanceof NetSuiteError && !err.uncertain) {
          // NetSuite answered and created nothing
          await save(ctx.swell, rec, { date_submitted: null });
        }
        throw err;
      }
    }
  }

  const back = found.tranid ? found : { id: found.id, ...(await readBack(ctx, found.id)) };
  const amount = Number(rec.amount ?? order.grand_total) || 0;
  await save(ctx.swell, rec, {
    netsuite_id: found.id,
    number: back.tranid || null,
    name: back.tranid ? `Sales order ${back.tranid}` : rec.name,
    netsuite_status: back.status || null,
    netsuite_total: back.total === undefined ? null : round2(back.total),
    netsuite_url: recordLink(ctx.conn, "salesOrder", found.id),
    total_note: totalNote(amount, back.total, rec.currency || order.currency || ""),
    date_submitted: null,
    date_sent: now(ctx).toISOString(),
    open: true,
  });
  await ctx.swell.put(`/orders/${orderId}`, {
    $app: { [APP_ID]: { salesorder_id: rec.id, netsuite_number: back.tranid || null, netsuite_status: back.status || null } },
  });
}

/** The Swell order was canceled: closes the sales order while nothing was fulfilled or billed */
async function closeSalesOrder(ctx: Context, rec: SalesOrderRecord): Promise<string> {
  if (!rec.netsuite_id) {
    await save(ctx.swell, rec, { cancel: "closed" });
    return "The order was canceled before it reached NetSuite.";
  }
  if (!closeOnCancel(ctx.settings)) {
    await save(ctx.swell, rec, { cancel: "kept", problem: "The Swell order was canceled. Closing sales orders is off in the app's settings, so it stays open in NetSuite." });
    return "The sales order stays open in NetSuite.";
  }
  // VERIFY: line fields quantityFulfilled, quantityBilled, isClosed on the REST sales order
  const so = await getRecord(ctx.conn, "salesOrder", rec.netsuite_id, { expandSubResources: "true" });
  const lines: SwellRecord[] = so?.item?.items || [];
  const moved = lines.some((line) => Number(line.quantityFulfilled || 0) > 0 || Number(line.quantityBilled || 0) > 0);
  if (moved) {
    await save(ctx.swell, rec, {
      cancel: "kept",
      problem: `The Swell order was canceled, but NetSuite has already fulfilled or billed part of ${describe(rec).toLowerCase()}, so the app left it open. Close or credit it in NetSuite.`,
    });
    return "The sales order was left open in NetSuite: part of it is fulfilled or billed.";
  }
  const open = lines.filter((line) => line.isClosed !== true && line.line !== undefined);
  if (open.length > 0) {
    await updateRecord(ctx.conn, "salesOrder", rec.netsuite_id, { item: { items: open.map((line) => ({ line: line.line, isClosed: true })) } });
  }
  await save(ctx.swell, rec, { cancel: "closed", open: false, netsuite_status: "Closed" });
  return `${describe(rec)} is closed in NetSuite.`;
}

function alertSubject(rec: SalesOrderRecord): string {
  return `Order ${rec.order_number || rec.order_id || ""}`.trim();
}

/**
 * Works on one record until it is complete or something stops it. Never throws for a
 * NetSuite or data problem. `fresh` says the caller just created the record and nobody else
 * can hold it yet.
 */
export async function run(ctx: Context, rec: SalesOrderRecord): Promise<Outcome> {
  if (isComplete(rec)) {
    return { rec, result: "exists", message: rec.status === "sent" ? `${describe(rec)} is in NetSuite already.` : `Nothing to do: the order is ${rec.status}.` };
  }
  const started = now(ctx);
  const held = rec.locked_until && new Date(rec.locked_until).getTime() > started.getTime();
  if (held || !(await take(ctx.swell, rec, lock(started)))) {
    return { rec, result: "busy", message: `${describe(rec)} is being worked on right now. Try again in a moment.` };
  }

  const settled = { locked_until: null, date_pending: null };
  try {
    let message = "";
    if (rec.status !== "sent" || !rec.netsuite_id) {
      await sendOrder(ctx, rec);
      message = `${describe(rec)} is in NetSuite.${rec.total_note ? ` ${rec.total_note}` : ""}`;
    }
    if (rec.cancel === "requested") {
      message = await closeSalesOrder(ctx, rec);
    }
    await save(ctx.swell, rec, { status: "sent", ...(rec.cancel === "kept" ? {} : { problem: null }), problem_code: null, ...settled });
    await settleAlerts(ctx.swell);
    return { rec, result: "sent", message };
  } catch (err) {
    if (err instanceof Problem) {
      await save(ctx.swell, rec, {
        status: err.status,
        problem: err.message,
        problem_code: err.code,
        ...(err.code === "canceled" ? { cancel: "closed" } : {}),
        ...settled,
      });
      if (err.status === "failed") {
        await raiseAlert(ctx.swell, "orders", err.message, alertSubject(rec));
      }
      return { rec, result: err.status, message: err.message };
    }
    if (err instanceof NetSuiteError) {
      if (err.temporary) {
        await save(ctx.swell, rec, {
          problem: err.message,
          problem_code: "temporary",
          locked_until: null,
          date_pending: rec.date_pending || started.toISOString(),
        });
        return { rec, result: "retry", message: err.message };
      }
      const message = err.connection ? err.message : `NetSuite refused the ${rec.netsuite_id ? "request" : "sales order"}: ${err.message}`;
      await save(ctx.swell, rec, { status: "failed", problem: message, problem_code: err.connection ? "connection" : "rejected", ...settled });
      await raiseAlert(ctx.swell, err.connection ? "connection" : "orders", message, alertSubject(rec));
      return { rec, result: "failed", message };
    }
    // A fault of the store API or of the app itself. Release the record and let the caller see it
    try {
      await save(ctx.swell, rec, { locked_until: null, problem: String((err as Error)?.message || err), problem_code: "internal" });
    } catch {
      // The lock ends by itself
    }
    throw err;
  }
}

/** True for a record that has been waiting for NetSuite for a day */
export function waitedTooLong(ctx: Context, rec: SalesOrderRecord): boolean {
  return Boolean(rec.date_pending) && now(ctx).getTime() - new Date(rec.date_pending as string).getTime() > GIVE_UP_MS;
}

export async function giveUp(ctx: Context, rec: SalesOrderRecord): Promise<void> {
  const message = `The order could not be sent within a day. ${rec.problem || ""}`.trim();
  await save(ctx.swell, rec, { status: "failed", problem: message, problem_code: "unavailable", locked_until: null, date_pending: null });
  await raiseAlert(ctx.swell, "orders", message, alertSubject(rec));
}

/** Marks an order's sales order for closing, and returns its record when there is something to do */
export async function requestCancel(ctx: Context, orderId: string): Promise<SalesOrderRecord | undefined> {
  const rec = await findByOrder(ctx.swell, orderId);
  if (!rec || rec.status === "resolved" || rec.cancel === "closed" || rec.cancel === "kept") {
    return undefined;
  }
  if (rec.status === "skipped" || (rec.status === "failed" && !rec.netsuite_id && !rec.date_submitted)) {
    // Never reached NetSuite: nothing to close, and nothing left to send
    await save(ctx.swell, rec, { status: "skipped", cancel: "closed", problem: "The order was canceled before it was sent to NetSuite.", problem_code: "canceled" });
    await settleAlerts(ctx.swell);
    return undefined;
  }
  await save(ctx.swell, rec, { cancel: "requested", date_pending: rec.date_pending || now(ctx).toISOString(), date_attempted: now(ctx).toISOString() });
  return rec;
}
