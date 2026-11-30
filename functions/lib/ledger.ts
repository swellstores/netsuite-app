/**
 * The ledger: one record in the app's `salesorders` collection per Swell order.
 *
 * The record is written first, under a key that is unique in the collection; whoever comes
 * second finds it and continues it. The NetSuite id is saved on it as soon as it is known, so
 * an attempt that is cut short is picked up where it stopped. A create whose answer was lost
 * is covered by the sales order's external ID: the next attempt looks it up before sending.
 */

import type { StoreClient } from "./settings";

export type LedgerStatus = "pending" | "sent" | "failed" | "skipped" | "resolved";

export interface Line {
  order_item_id: string;
  item_id: string;
  sku: string;
  quantity: number;
}

export interface Invoice {
  id: string;
  number: string;
  date: string | null;
  date_due: string | null;
  total: number;
  unpaid: number;
  status: string;
}

export interface Fulfillment {
  id: string;
  number: string;
  date: string | null;
  tracking: string | null;
  shipment_id: string | null;
  note: string | null;
}

export interface SalesOrderRecord {
  id: string;
  key: string;
  name?: string;
  status: LedgerStatus;
  source?: string;
  order_id?: string;
  order_number?: string;
  account_id?: string | null;
  customer_name?: string | null;
  customer_email?: string | null;
  po_number?: string | null;
  amount?: number;
  currency?: string;
  customer_id?: string | null;
  netsuite_id?: string | null;
  number?: string | null;
  netsuite_status?: string | null;
  netsuite_total?: number | null;
  netsuite_url?: string | null;
  total_note?: string | null;
  lines?: Line[];
  invoices?: Invoice[];
  fulfillments?: Fulfillment[];
  invoiced_amount?: number | null;
  unpaid_amount?: number | null;
  payment_recorded?: number | null;
  payment_note?: string | null;
  open?: boolean;
  cancel?: "requested" | "closed" | "kept" | null;
  problem?: string | null;
  problem_code?: string | null;
  attempts?: number;
  date_attempted?: string | null;
  date_submitted?: string | null;
  date_pending?: string | null;
  date_sent?: string | null;
  date_checked?: string | null;
  locked_until?: string | null;
  date_created?: string;
}

const PATH = "/salesorders";

export function orderKey(orderId: string): string {
  return `order:${orderId}`;
}

/** The sales order's external ID in NetSuite */
export function externalId(orderId: string): string {
  return `swell-${orderId}`;
}

/** Records that are not finished: they need the merchant, another attempt, or their cancellation */
export const UNFINISHED = {
  $or: [{ status: "failed" }, { status: "pending" }, { status: "sent", cancel: "requested" }],
};

/** A run retries an order for some minutes by itself. Only what has had no attempt for longer is waiting for nobody */
export const STALE_MS = 15 * 60 * 1000;

/** Records that wait for another attempt and have had none since `before` (an ISO date) */
export function stale(before: string) {
  return {
    $and: [{ $or: [{ status: "pending" }, { status: "sent", cancel: "requested" }] }, { date_attempted: { $lt: before } }],
  };
}

export async function findByKey(swell: StoreClient, key: string): Promise<SalesOrderRecord | undefined> {
  const found = (await swell.get(PATH, { where: { key }, limit: 1 })) as { results?: SalesOrderRecord[] };
  return found?.results?.[0];
}

export async function findByOrder(swell: StoreClient, orderId: string): Promise<SalesOrderRecord | undefined> {
  return findByKey(swell, orderKey(orderId));
}

/**
 * Returns the record for the order, creating it when there is none. Two callers that arrive
 * together both get the same record: the unique key lets only one create it.
 */
export async function claim(
  swell: StoreClient,
  orderId: string,
  data: Partial<SalesOrderRecord>,
): Promise<{ rec: SalesOrderRecord; created: boolean }> {
  const key = orderKey(orderId);
  const existing = await findByKey(swell, key);
  if (existing) {
    return { rec: existing, created: false };
  }
  let created: any;
  let failure: unknown;
  try {
    created = await swell.post(PATH, { ...data, key, order_id: orderId, status: "pending", attempts: 0 });
  } catch (err) {
    failure = err;
  }
  if (created?.id && !created.errors) {
    return { rec: created as SalesOrderRecord, created: true };
  }
  const winner = await findByKey(swell, key);
  if (winner) {
    return { rec: winner, created: false };
  }
  throw failure || new Error(`Unable to create the sales order record: ${JSON.stringify(created?.errors || created)}`);
}

/**
 * Takes the record for one attempt. The attempt counter is raised by the store itself, so of
 * several callers that read the record at the same moment at most one finds it exactly one
 * higher than it was. Only that caller may go on; false tells the others to stop.
 */
export async function take(swell: StoreClient, rec: SalesOrderRecord, changes: Partial<SalesOrderRecord>): Promise<boolean> {
  const before = rec.attempts || 0;
  const stored: any = await swell.put(`${PATH}/${rec.id}`, { ...changes, $inc: { attempts: 1 } });
  if (stored?.errors) {
    throw new Error(`Unable to update the sales order record: ${JSON.stringify(stored.errors)}`);
  }
  Object.assign(rec, changes, { attempts: stored?.attempts ?? before + 1 });
  return rec.attempts === before + 1;
}

/** Writes `changes` and keeps `rec` in step with what was stored. Arrays are replaced, not merged */
export async function save(swell: StoreClient, rec: SalesOrderRecord, changes: Partial<SalesOrderRecord>): Promise<void> {
  const arrays = Object.fromEntries(Object.entries(changes).filter(([, value]) => Array.isArray(value)));
  const rest = Object.fromEntries(Object.entries(changes).filter(([, value]) => !Array.isArray(value)));
  const body = Object.keys(arrays).length > 0 ? { ...rest, $set: arrays } : rest;
  const stored: any = await swell.put(`${PATH}/${rec.id}`, body);
  if (stored?.errors) {
    throw new Error(`Unable to update the sales order record: ${JSON.stringify(stored.errors)}`);
  }
  Object.assign(rec, changes);
}

export function describe(rec: SalesOrderRecord): string {
  return rec.number ? `Sales order ${rec.number}` : `The sales order for order ${rec.order_number || rec.order_id || ""}`.trim();
}

export function provisionalName(orderNumber: string | undefined): string {
  return `Order ${orderNumber || "?"}`;
}
