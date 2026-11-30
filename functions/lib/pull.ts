/**
 * Reading NetSuite back into Swell, one page per workflow step:
 *
 *   customers → items (prices and stock) → the app's open sales orders (invoices, payments, shipments)
 *
 * A check for changes reads what changed since the last check began, with ten minutes to
 * spare, so nothing falls between two checks. A full sync reads every linked customer and
 * every item with a SKU. Every write is idempotent: reading the same change twice changes
 * nothing the second time.
 */

import { findTargets, priceChanges, setStockLevel, stockLevel, writePrices } from "./catalog";
import type { PriceRow, ResolvedRule, StockRow } from "./catalog";
import { customerChanges } from "./customers";
import type { NetSuiteCustomer } from "./customers";
import { save } from "./ledger";
import type { Fulfillment, Invoice, SalesOrderRecord } from "./ledger";
import { NetSuiteError, getRecord, suiteql, suiteqlAll } from "./netsuite";
import type { Connection } from "./netsuite";
import { round2 } from "./problem";
import type { SwellRecord } from "./problem";
import * as Q from "./queries";
import { APP_ID, currency, groupRules, paymentsOn, pricesOn, shipmentsOn, skuField, stockLocations, stockOn } from "./settings";
import type { Settings, StoreClient } from "./settings";

export interface PullContext {
  swell: StoreClient;
  settings: Settings;
  conn: Connection;
  now?: () => Date;
}

export interface PullRecord {
  id: string;
  kind: "changes" | "full";
  status: "running" | "done" | "failed";
  window_minutes?: number | null;
  /** ISO date: a check for changes reads what changed since then */
  since?: string | null;
  /** "running" while the pull runs: unique, so only one pull runs at a time */
  slot?: string;
  errors?: string[];
  date_started: string;
  locked_until?: string | null;
}

export interface Counts {
  customers: number;
  prices: number;
  stock: number;
  invoices: number;
  shipments: number;
  payments: number;
  unmatched: string[];
  errors: string[];
}

export function emptyCounts(): Counts {
  return { customers: 0, prices: 0, stock: 0, invoices: 0, shipments: 0, payments: 0, unmatched: [], errors: [] };
}

export function addCounts(total: Counts, page: Partial<Counts>): Counts {
  return {
    customers: total.customers + (page.customers || 0),
    prices: total.prices + (page.prices || 0),
    stock: total.stock + (page.stock || 0),
    invoices: total.invoices + (page.invoices || 0),
    shipments: total.shipments + (page.shipments || 0),
    payments: total.payments + (page.payments || 0),
    unmatched: [...new Set([...total.unmatched, ...(page.unmatched || [])])].slice(0, 200),
    errors: [...total.errors, ...(page.errors || [])].slice(0, 50),
  };
}

export interface Page {
  cursor: string;
  done: boolean;
  counts: Partial<Counts>;
  /** Part of the page could not be read: the next check reads the same window again */
  stopped?: boolean;
}

function now(ctx: PullContext): Date {
  return ctx.now ? ctx.now() : new Date();
}

// A check that overlaps the last one by this much loses nothing to clocks or slow writes
const OVERLAP_MINUTES = 10;
const FIRST_WINDOW_MINUTES = 24 * 60;
const MAX_WINDOW_MINUTES = 7 * 24 * 60;
// A pull that dies leaves its lock this long; the next check then runs
const PULL_LOCK_MS = 30 * 60 * 1000;
// Sales orders are followed this long at most
const FOLLOW_DAYS = 180;
// What counts as money received when it settles an invoice: a customer payment or an applied deposit
const PAYMENT_TYPES = new Set(["CustPymt", "DepAppl"]);

export const CUSTOMER_PAGE = 200;
export const ITEM_PAGE = 100;
export const ORDER_PAGE = 25;

/** How far back a check for changes reads */
export function windowMinutes(settings: Settings, at: Date): number {
  const last = settings.connection?.last_checked ? Date.parse(settings.connection.last_checked) : NaN;
  if (!Number.isFinite(last)) {
    return FIRST_WINDOW_MINUTES;
  }
  const minutes = Math.ceil((at.getTime() - last) / 60000) + OVERLAP_MINUTES;
  return Math.min(MAX_WINDOW_MINUTES, Math.max(OVERLAP_MINUTES * 3, minutes));
}

const SLOT = "running";

/** Minutes from `since` to now, for a "changed since" filter: measured when each query runs */
export function minutesSince(ctx: PullContext, since: string | null | undefined): number {
  const from = since ? Date.parse(since) : NaN;
  return Number.isFinite(from) ? Math.ceil((now(ctx).getTime() - from) / 60000) : FIRST_WINDOW_MINUTES;
}

async function createPull(ctx: PullContext, data: Record<string, unknown>): Promise<PullRecord | undefined> {
  try {
    const created = (await ctx.swell.post("/pulls", data)) as PullRecord & { errors?: unknown };
    return created?.id && !(created as any).errors?.slot ? created : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Starts a pull, or returns nothing while another one runs. The running pull holds the
 * unique slot "running", so of two that start together only one is created. A pull that died
 * holding the slot is retired once its lock has run out.
 */
export async function startPull(ctx: PullContext, kind: "changes" | "full", source: string): Promise<PullRecord | undefined> {
  const at = now(ctx);
  const window = kind === "changes" ? windowMinutes(ctx.settings, at) : null;
  const data = {
    name: `${kind === "full" ? "Full sync" : "Changes"} ${at.toISOString().slice(0, 16).replace("T", " ")} UTC`,
    kind,
    source,
    status: "running",
    slot: SLOT,
    window_minutes: window,
    since: window ? new Date(at.getTime() - window * 60000).toISOString() : null,
    date_started: at.toISOString(),
    locked_until: new Date(at.getTime() + PULL_LOCK_MS).toISOString(),
  };
  const created = await createPull(ctx, data);
  if (created) {
    return created;
  }
  const holder = ((await ctx.swell.get("/pulls", { where: { slot: SLOT }, limit: 1 })) as { results?: PullRecord[] })?.results?.[0];
  if (holder?.locked_until && Date.parse(holder.locked_until) > at.getTime()) {
    return undefined;
  }
  if (holder) {
    await ctx.swell.put(`/pulls/${holder.id}`, {
      slot: `stale:${holder.id}`,
      status: "failed",
      locked_until: null,
      $set: { errors: [...(holder.errors || []), "Stopped without finishing; the next check took over."] },
    });
  }
  return createPull(ctx, data);
}

export async function finishPull(ctx: PullContext, pull: PullRecord, counts: Counts, failed: boolean, stopped = false): Promise<void> {
  const changed = counts.customers + counts.prices + counts.stock + counts.invoices + counts.shipments + counts.payments;
  if (pull.kind === "changes" && changed === 0 && counts.errors.length === 0 && counts.unmatched.length === 0) {
    await ctx.swell.delete(`/pulls/${pull.id}`);
  } else {
    await ctx.swell.put(`/pulls/${pull.id}`, {
      status: failed ? "failed" : "done",
      customers: counts.customers,
      prices: counts.prices,
      stock: counts.stock,
      invoices: counts.invoices,
      shipments: counts.shipments,
      payments: counts.payments,
      $set: { unmatched: counts.unmatched, errors: counts.errors },
      slot: `done:${pull.id}`,
      date_finished: now(ctx).toISOString(),
      locked_until: null,
    });
  }
  // A window that was not read in full is read again by the next check
  if (!failed && !stopped && pull.kind === "changes") {
    await ctx.swell.put(`/settings/${APP_ID}`, { connection: { last_checked: pull.date_started } });
  }
}

// --- Customers ---

async function linkedAccounts(swell: StoreClient, customerIds: string[]): Promise<SwellRecord[]> {
  if (customerIds.length === 0) {
    return [];
  }
  const found = (await swell.get("/accounts", {
    where: { [`$app.${APP_ID}.customer_id`]: { $in: customerIds } },
    limit: 1000,
  })) as { results?: SwellRecord[] };
  return found?.results || [];
}

async function applyCustomers(ctx: PullContext, rows: NetSuiteCustomer[], accounts: SwellRecord[]): Promise<number> {
  const byCustomer = new Map(rows.map((row) => [String(row.id), row]));
  let updated = 0;
  for (const account of accounts) {
    const row = byCustomer.get(String(account.$app?.[APP_ID]?.customer_id));
    const changes = row && customerChanges(account, row, ctx.settings, now(ctx));
    if (changes) {
      await ctx.swell.put(`/accounts/${account.id}`, changes);
      updated += 1;
    }
  }
  return updated;
}

/** One page of customers. A check reads NetSuite's changed customers; a full sync reads Swell's linked accounts */
export async function pullCustomers(ctx: PullContext, pull: PullRecord, cursor: string): Promise<Page> {
  if (pull.kind === "changes") {
    const page = await suiteql<NetSuiteCustomer>(ctx.conn, Q.customersSince(minutesSince(ctx, pull.since), cursor || "0"), {
      limit: CUSTOMER_PAGE,
      what: "read customers",
    });
    const accounts = await linkedAccounts(ctx.swell, page.items.map((row) => String(row.id)));
    const updated = await applyCustomers(ctx, page.items, accounts);
    const last = page.items[page.items.length - 1];
    return { cursor: last ? String(last.id) : cursor, done: !page.hasMore, counts: { customers: updated } };
  }
  const accounts = (await ctx.swell.get("/accounts", {
    where: { [`$app.${APP_ID}.customer_id`]: { $ne: null }, ...(cursor ? { id: { $gt: cursor } } : {}) },
    sort: "id asc",
    limit: CUSTOMER_PAGE,
  })) as { results?: SwellRecord[] };
  const list = accounts?.results || [];
  const customerIds = list.map((account) => String(account.$app?.[APP_ID]?.customer_id)).filter((id) => /^\d+$/.test(id));
  const rows = customerIds.length > 0 ? await suiteqlAll<NetSuiteCustomer>(ctx.conn, Q.customersById(customerIds)) : [];
  const updated = await applyCustomers(ctx, rows, list);
  return { cursor: list.length > 0 ? list[list.length - 1].id : cursor, done: list.length < CUSTOMER_PAGE, counts: { customers: updated } };
}

// --- Items: prices and stock ---

/** The price level rules with NetSuite IDs: a rule may name a level by name */
export async function resolveRules(ctx: PullContext): Promise<{ rules: ResolvedRule[]; unknown: string[] }> {
  const rules = groupRules(ctx.settings);
  if (rules.length === 0) {
    return { rules: [], unknown: [] };
  }
  const levels = await suiteqlAll<{ id: string | number; name: string }>(ctx.conn, Q.PRICE_LEVELS);
  const resolved: ResolvedRule[] = [];
  const unknown: string[] = [];
  for (const rule of rules) {
    const level = levels.find((row) => String(row.id) === rule.priceLevel || String(row.name).toLowerCase() === rule.priceLevel.toLowerCase());
    if (level) {
      resolved.push({ ...rule, levelId: String(level.id) });
    } else {
      unknown.push(rule.priceLevel);
    }
  }
  return { rules: resolved, unknown };
}

export async function pullItems(ctx: PullContext, pull: PullRecord, cursor: string, rules: ResolvedRule[]): Promise<Page> {
  const field = skuField(ctx.settings);
  const page = await suiteql<{ id: string | number; sku: string }>(
    ctx.conn,
    Q.itemsChanged(field, pull.kind === "changes" ? minutesSince(ctx, pull.since) : undefined, cursor || "0"),
    { limit: ITEM_PAGE, what: "read items" },
  );
  const items = page.items.filter((row) => row.sku !== null && row.sku !== undefined && String(row.sku).trim());
  const last = page.items[page.items.length - 1];
  const next = { cursor: last ? String(last.id) : cursor, done: !page.hasMore };
  if (items.length === 0) {
    return { ...next, counts: {} };
  }

  const { targets, duplicates } = await findTargets(ctx.swell, items.map((row) => String(row.sku).trim()));
  const matched = items.filter((row) => targets.has(String(row.sku).trim()));
  const unmatched = items.map((row) => String(row.sku).trim()).filter((sku) => !targets.has(sku) && !duplicates.includes(sku));
  const counts: Partial<Counts> = {
    unmatched,
    errors: duplicates.length > 0 ? [`More than one Swell product or variant has the SKU ${duplicates.join(", ")}; they were left as they are.`] : [],
  };
  if (matched.length === 0) {
    return { ...next, counts };
  }
  const ids = matched.map((row) => String(row.id));

  // Prices and stock are read apart: one that NetSuite refuses leaves the other working
  let stopped = false;
  const refused = (what: string, err: unknown): void => {
    if (!(err instanceof NetSuiteError) || err.temporary) {
      throw err;
    }
    stopped = true;
    counts.errors = [...(counts.errors || []), `${what}: ${err.message}`];
  };

  let priceRows: PriceRow[] | undefined;
  if (pricesOn(ctx.settings) && rules.length > 0) {
    try {
      priceRows = await suiteqlAll<PriceRow>(ctx.conn, Q.prices(ids, rules.map((rule) => rule.levelId), currency(ctx.settings)));
    } catch (err) {
      refused("Prices", err);
    }
  }
  if (priceRows) {
    const rows = priceRows;
    let changed = 0;
    for (const item of matched) {
      const target = targets.get(String(item.sku).trim())!;
      const changes = priceChanges(target, rows.filter((row) => String(row.item) === String(item.id)), rules);
      if (changes) {
        await writePrices(ctx.swell, target, changes, String(item.id), now(ctx));
        changed += 1;
      }
    }
    counts.prices = changed;
  }

  let stockRows: StockRow[] | undefined;
  if (stockOn(ctx.settings)) {
    try {
      stockRows = await suiteqlAll<StockRow>(ctx.conn, Q.stock(ids, stockLocations(ctx.settings)));
    } catch (err) {
      refused("Stock", err);
    }
  }
  if (stockRows) {
    const rows = stockRows;
    const quantity = ctx.settings.catalog?.stock_quantity === "onhand" ? "onhand" : "available";
    let changed = 0;
    for (const item of matched) {
      const target = targets.get(String(item.sku).trim())!;
      const own = rows.filter((row) => String(row.item) === String(item.id));
      // No rows: not an inventory item, or not stocked at these locations. Never "sold out"
      if (own.length === 0) {
        continue;
      }
      const level = stockLevel(own, quantity);
      if (await setStockLevel(ctx.swell, target, level)) {
        changed += 1;
      }
    }
    counts.stock = changed;
  }
  return { ...next, counts, stopped };
}

// --- The app's sales orders: invoices, payments, shipments ---

interface FulfillmentLine {
  id: string | number;
  tranid?: string;
  trandate?: string;
  status?: string;
  createdfrom: string | number;
  item: string | number;
  quantity: string | number;
}

function day(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/** A fulfillment that is picked or packed has not left the warehouse (Pick, Pack and Ship) */
export function hasShipped(lines: FulfillmentLine[]): boolean {
  return !/picked|packed/i.test(String(lines[0]?.status || ""));
}

export function shipmentNote(number: string): string {
  return `NetSuite fulfillment ${number}`;
}

/**
 * The order items a NetSuite fulfillment ships, by the items each sales order line was sent
 * as, and never more of an item than Swell still has to deliver: Swell itself does not check
 * a shipment against the order
 */
export function shipmentItems(rec: SalesOrderRecord, lines: FulfillmentLine[], order?: SwellRecord): { order_item_id: string; quantity: number }[] {
  const deliverable = new Map<string, number>(
    (order?.items || []).map((item: SwellRecord) => [String(item.id), Number(item.quantity_deliverable ?? item.quantity) || 0]),
  );
  const left = new Map((rec.lines || []).map((line) => [line.order_item_id, order ? deliverable.get(line.order_item_id) || 0 : line.quantity]));
  const items: { order_item_id: string; quantity: number }[] = [];
  for (const line of lines) {
    let quantity = Math.abs(Number(line.quantity) || 0);
    for (const sent of rec.lines || []) {
      if (quantity <= 0) break;
      if (sent.item_id !== String(line.item)) continue;
      const take = Math.min(quantity, left.get(sent.order_item_id) || 0);
      if (take > 0) {
        items.push({ order_item_id: sent.order_item_id, quantity: take });
        left.set(sent.order_item_id, (left.get(sent.order_item_id) || 0) - take);
        quantity -= take;
      }
    }
  }
  return items;
}

async function tracking(ctx: PullContext, fulfillmentId: string): Promise<{ code: string | null; carrier: string | null }> {
  try {
    // VERIFY: package sublist and packageTrackingNumber on the REST item fulfillment
    const record = await getRecord(ctx.conn, "itemFulfillment", fulfillmentId, { expandSubResources: "true" });
    const packages: SwellRecord[] = record?.package?.items || [];
    const codes = packages.map((row) => row.packageTrackingNumber).filter(Boolean);
    return { code: codes.length > 0 ? codes.join(", ") : null, carrier: record?.shipMethod?.refName || null };
  } catch (err) {
    // NetSuite busy: the step is repeated, so the shipment gets its tracking
    if (err instanceof NetSuiteError && err.temporary) {
      throw err;
    }
    return { code: null, carrier: null };
  }
}

/** The shipment an earlier, interrupted attempt created for the fulfillment */
async function findShipment(ctx: PullContext, orderId: string, number: string): Promise<string | null> {
  const found = (await ctx.swell.get("/shipments", { where: { order_id: orderId }, fields: "id,notes,canceled", limit: 100 })) as { results?: SwellRecord[] };
  const own = (found?.results || []).find((row) => row.notes === shipmentNote(number) && !row.canceled);
  return own?.id || null;
}

async function createShipment(ctx: PullContext, order: SwellRecord, items: { order_item_id: string; quantity: number }[], number: string, track: { code: string | null; carrier: string | null }): Promise<{ id: string | null; note: string | null }> {
  const shipping = order.shipping || {};
  try {
    const shipment = (await ctx.swell.post("/shipments", {
      order_id: order.id,
      items,
      destination: {
        name: shipping.name,
        first_name: shipping.first_name,
        last_name: shipping.last_name,
        address1: shipping.address1,
        address2: shipping.address2,
        city: shipping.city,
        state: shipping.state,
        zip: shipping.zip,
        country: shipping.country,
        phone: shipping.phone,
      },
      ...(track.carrier ? { carrier_name: track.carrier } : {}),
      ...(track.code ? { tracking_code: track.code } : {}),
      notes: shipmentNote(number),
      // Where the platform supports it, it refuses items the order has no longer left to ship
      $validate_items: true,
      // A write in a workflow raises no events unless it asks: the shipment's own events and
      // e-mail follow it as they would a shipment made in the dashboard. VERIFY the e-mail
      $events: true,
    })) as SwellRecord;
    return { id: shipment?.id || null, note: null };
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status === 400) {
      return { id: null, note: "No Swell shipment: the items were already shipped, canceled or refunded in Swell." };
    }
    throw err;
  }
}

/** Records the amount paid in NetSuite on the Swell order, by the manual method the settings name */
async function recordPayment(ctx: PullContext, order: SwellRecord, amount: number): Promise<number> {
  const method = (ctx.settings.invoices?.payment_method || "").trim();
  if (!method || order.canceled) {
    return 0;
  }
  const due = round2(-Number(order.payment_balance ?? -(Number(order.grand_total) || 0)));
  const pay = round2(Math.min(amount, due));
  if (pay <= 0) {
    return 0;
  }
  // VERIFY on a test store: a payment by a manual method, recorded as received
  const payment = (await ctx.swell.post("/payments", {
    order_id: order.id,
    account_id: order.account_id,
    method,
    amount: pay,
    success: true,
    notes: "Paid in NetSuite",
    $events: true,
  })) as SwellRecord & { errors?: unknown };
  if (!payment?.id || payment.errors || payment.success === false) {
    throw new Error(`Swell did not record the payment: ${JSON.stringify(payment?.errors || payment?.error || "no details")}`);
  }
  return pay;
}

/** One page of the sales orders the app follows */
export async function pullOrders(ctx: PullContext, cursor: string): Promise<Page> {
  const page = (await ctx.swell.get("/salesorders", {
    where: { open: true, netsuite_id: { $ne: null }, ...(cursor ? { id: { $gt: cursor } } : {}) },
    sort: "id asc",
    limit: ORDER_PAGE,
  })) as { results?: SalesOrderRecord[] };
  const records = page?.results || [];
  const next = { cursor: records.length > 0 ? records[records.length - 1].id : cursor, done: records.length < ORDER_PAGE };
  if (records.length === 0) {
    return { ...next, counts: {} };
  }
  const soIds = records.map((rec) => String(rec.netsuite_id));
  const [statuses, invoiceRows, fulfillmentRows] = await Promise.all([
    suiteqlAll<{ id: string | number; tranid?: string; status?: string }>(ctx.conn, Q.salesOrderStatuses(soIds)),
    suiteqlAll<SwellRecord>(ctx.conn, Q.invoicesFor(soIds)),
    shipmentsOn(ctx.settings) ? suiteqlAll<FulfillmentLine>(ctx.conn, Q.fulfillmentLinesFor(soIds)) : Promise.resolve([] as FulfillmentLine[]),
  ]);

  const counts: Partial<Counts> = { invoices: 0, shipments: 0, payments: 0, errors: [] };
  const at = now(ctx);
  for (const rec of records) {
    try {
      const so = String(rec.netsuite_id);
      const status = statuses.find((row) => String(row.id) === so)?.status || rec.netsuite_status || null;
      const invoices: Invoice[] = invoiceRows
        .filter((row) => String(row.createdfrom) === so)
        .map((row) => ({
          id: String(row.id),
          number: String(row.tranid || ""),
          date: day(row.trandate),
          date_due: day(row.duedate),
          total: round2(Number(row.foreigntotal) || 0),
          unpaid: round2(Number(row.foreignamountunpaid) || 0),
          status: String(row.status || ""),
        }));
      const invoiced = round2(invoices.reduce((sum, row) => sum + row.total, 0));
      const unpaid = round2(invoices.reduce((sum, row) => sum + row.unpaid, 0));
      const changes: Partial<SalesOrderRecord> = {};
      if (JSON.stringify(invoices) !== JSON.stringify(rec.invoices || [])) {
        changes.invoices = invoices;
        changes.invoiced_amount = invoiced;
        changes.unpaid_amount = unpaid;
        counts.invoices = (counts.invoices || 0) + 1;
      }
      if (status !== rec.netsuite_status) {
        changes.netsuite_status = status;
      }

      const fulfillments: Fulfillment[] = [...(rec.fulfillments || [])];
      const known = new Set(fulfillments.map((row) => row.id));
      const fresh = [...new Set(fulfillmentRows.filter((row) => String(row.createdfrom) === so && !known.has(String(row.id))).map((row) => String(row.id)))];
      let order: SwellRecord | undefined;
      for (const id of fresh) {
        const lines = fulfillmentRows.filter((row) => String(row.id) === id);
        if (!hasShipped(lines)) {
          // Read again once it is shipped
          continue;
        }
        const number = String(lines[0]?.tranid || id);
        const track = await tracking(ctx, id);
        order = (await ctx.swell.get(`/orders/${rec.order_id}`)) as SwellRecord;
        let made: { id: string | null; note: string | null };
        const earlier = order?.id ? await findShipment(ctx, order.id, number) : null;
        if (earlier) {
          made = { id: earlier, note: null };
        } else {
          const items = order?.id ? shipmentItems(rec, lines, order) : [];
          made = items.length > 0 ? await createShipment(ctx, order!, items, number, track) : { id: null, note: "No Swell shipment: its items were already shipped, canceled or refunded in Swell, or not sent from Swell." };
          if (made.id) {
            counts.shipments = (counts.shipments || 0) + 1;
          }
        }
        fulfillments.push({ id, number, date: day(lines[0]?.trandate), tracking: track.code, shipment_id: made.id, note: made.note });
        // Saved at once: a failure after this never ships the same fulfillment again
        await save(ctx.swell, rec, { fulfillments });
      }

      const paidInNetSuite = round2(invoiced - unpaid);
      const recorded = round2(Number(rec.payment_recorded) || 0);
      if (paymentsOn(ctx.settings) && invoices.length > 0 && unpaid <= 0 && paidInNetSuite > recorded && !rec.payment_note) {
        // Nothing due is not the same as paid: a credit memo, a journal or a write-off settles an invoice too
        const applied = await suiteqlAll<{ invoice: string | number; type?: string }>(ctx.conn, Q.invoiceApplications(invoices.map((row) => row.id)));
        const kinds = [...new Set(applied.map((row) => String(row.type || "")))];
        if (kinds.length > 0 && kinds.every((kind) => PAYMENT_TYPES.has(kind))) {
          order = order || ((await ctx.swell.get(`/orders/${rec.order_id}`)) as SwellRecord);
          const paid = order?.id ? await recordPayment(ctx, order, round2(paidInNetSuite - recorded)) : 0;
          if (paid > 0) {
            counts.payments = (counts.payments || 0) + 1;
          }
          // Also when nothing was due in Swell: the NetSuite payment is accounted for
          changes.payment_recorded = paidInNetSuite;
          await save(ctx.swell, rec, { payment_recorded: paidInNetSuite });
        } else {
          changes.payment_note =
            kinds.length > 0
              ? "NetSuite shows nothing due on this order's invoices, but they were settled with something other than a customer payment, such as a credit memo or a journal. The app recorded no payment in Swell. If you received money for part of it, record that payment on the Swell order."
              : "NetSuite shows nothing due on this order's invoices, but the app found no customer payment applied to them. It recorded no payment in Swell. If you received the money, record the payment on the Swell order.";
          await save(ctx.swell, rec, { payment_note: changes.payment_note });
        }
      }

      const sentQuantity = (rec.lines || []).reduce((sum, line) => sum + line.quantity, 0);
      const shippedQuantity = fulfillmentRows
        .filter((row) => String(row.createdfrom) === so && hasShipped([row]))
        .reduce((sum, row) => sum + Math.abs(Number(row.quantity) || 0), 0);
      const settled = invoices.length > 0 && unpaid <= 0 && invoiced >= round2((rec.netsuite_total ?? rec.amount ?? 0) - 0.01);
      const shipped = !shipmentsOn(ctx.settings) || shippedQuantity >= sentQuantity;
      const tooOld = rec.date_sent ? at.getTime() - Date.parse(rec.date_sent) > FOLLOW_DAYS * 24 * 60 * 60 * 1000 : false;
      if ((settled && shipped) || tooOld || /closed|cancel/i.test(String(status || ""))) {
        changes.open = false;
      }
      changes.date_checked = at.toISOString();
      await save(ctx.swell, rec, changes);
      if (changes.netsuite_status !== undefined) {
        await ctx.swell.put(`/orders/${rec.order_id}`, { $app: { [APP_ID]: { netsuite_status: status } } });
      }
    } catch (err) {
      counts.errors = [...(counts.errors || []), `${rec.name || rec.order_number}: ${(err as Error)?.message || err}`];
    }
  }
  return { ...next, counts };
}
