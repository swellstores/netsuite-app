/**
 * Every SuiteQL query the app runs, in one place.
 *
 * NetSuite's tables and columns differ a little between accounts (OneWorld or not, Multiple
 * Currencies, Multi-Location Inventory). The queries use the columns of the SuiteQL Records
 * Catalog for a standard account. Ones marked VERIFY are the first to check against a real
 * sandbox; they are kept short so that a correction stays in this file.
 */

import { id, ids, num, str, strings } from "./sql";

/** Minutes back from now, for "changed since" filters. NetSuite compares in its own time zone, which SYSDATE shares */
function since(minutes: number): string {
  return `SYSDATE - (${num(Math.max(1, Math.ceil(minutes)))} / 1440)`;
}

// --- Test connection ---

export const SUBSIDIARIES = "SELECT id, name, isinactive FROM subsidiary ORDER BY id";
export const LOCATIONS = "SELECT id, name, isinactive FROM location ORDER BY id";
export const PRICE_LEVELS = "SELECT id, name, isinactive FROM pricelevel ORDER BY id";
export const TERMS = "SELECT id, name, isinactive FROM term ORDER BY id";

// --- Orders out ---

/** Items whose SKU field holds one of the SKUs */
export function itemsBySku(skuField: string, skus: string[]): string {
  return `SELECT id, ${skuField} AS sku, isinactive FROM item WHERE ${skuField} IN (${strings(skus)})`;
}

/** The customer the app created, or one with the e-mail address */
export function customerMatch(externalId: string, email: string | undefined): string {
  const byEmail = email ? ` OR LOWER(email) = ${str(email.toLowerCase())}` : "";
  return `SELECT id, entityid, email, externalid, companyname, isinactive FROM customer WHERE externalid = ${str(externalId)}${byEmail} ORDER BY CASE WHEN externalid = ${str(externalId)} THEN 0 ELSE 1 END, id`;
}

/** The app's sales order for a Swell order, found by its external ID after a lost answer */
export function salesOrderByExternalId(externalId: string): string {
  return `SELECT id, tranid, BUILTIN.DF(status) AS status, foreigntotal FROM transaction WHERE recordtype = 'salesorder' AND externalid = ${str(externalId)}`;
}

export function salesOrderById(salesOrderId: string): string {
  return `SELECT id, tranid, BUILTIN.DF(status) AS status, foreigntotal FROM transaction WHERE id = ${id(salesOrderId)}`;
}

// --- Customers in ---

const CUSTOMER_COLUMNS =
  "id, companyname, email, phone, BUILTIN.DF(terms) AS terms, creditlimit, pricelevel, BUILTIN.DF(pricelevel) AS pricelevelname, isinactive";

/** The customers, by internal ID: the full sync reads the ones linked to Swell accounts */
export function customersById(customerIds: string[]): string {
  return `SELECT ${CUSTOMER_COLUMNS} FROM customer WHERE id IN (${ids(customerIds)}) ORDER BY id`;
}

/** Customers changed in the window, among all. The app keeps the ones linked to Swell accounts. Pages by ID */
export function customersSince(minutes: number, after: string): string {
  return `SELECT ${CUSTOMER_COLUMNS} FROM customer WHERE id > ${id(after)} AND lastmodifieddate >= ${since(minutes)} ORDER BY id`;
}

// --- Items in: prices and stock ---

/**
 * Items whose price or stock may have changed in the window: edited items, and items on
 * transactions that moved inventory. Without a window, every item with a SKU. Pages by ID.
 * VERIFY: transactionline.isinventoryaffecting
 */
export function itemsChanged(skuField: string, minutes: number | undefined, after: string): string {
  const window = minutes
    ? ` AND (lastmodifieddate >= ${since(minutes)} OR id IN (SELECT tl.item FROM transactionline tl JOIN transaction t ON t.id = tl.transaction WHERE t.lastmodifieddate >= ${since(minutes)} AND tl.isinventoryaffecting = 'T'))`
    : "";
  return `SELECT id, ${skuField} AS sku FROM item WHERE id > ${id(after)} AND ${skuField} IS NOT NULL${window} ORDER BY id`;
}

/**
 * Prices of the items at the price levels, in one currency, with quantity breaks.
 * VERIFY: pricing.priceqty (the break's minimum quantity) and currency.symbol
 */
export function prices(itemIds: string[], priceLevelIds: string[], currencyCode: string): string {
  return `SELECT p.item, p.pricelevel, p.priceqty, p.unitprice FROM pricing p JOIN currency c ON c.id = p.currency WHERE p.item IN (${ids(itemIds)}) AND p.pricelevel IN (${ids(priceLevelIds)}) AND c.symbol = ${str(currencyCode)} ORDER BY p.item, p.pricelevel, p.priceqty`;
}

/** Stock of the items, per location. VERIFY: inventoryitemlocations on accounts without Multi-Location Inventory */
export function stock(itemIds: string[], locationIds: string[]): string {
  const where = locationIds.length > 0 ? ` AND location IN (${ids(locationIds)})` : "";
  return `SELECT item, location, quantityavailable, quantityonhand FROM inventoryitemlocations WHERE item IN (${ids(itemIds)})${where}`;
}

// --- Invoices and fulfillments of the app's sales orders ---

export function salesOrderStatuses(salesOrderIds: string[]): string {
  return `SELECT id, tranid, BUILTIN.DF(status) AS status FROM transaction WHERE id IN (${ids(salesOrderIds)})`;
}

/** VERIFY: transactionline.createdfrom on the main line of an invoice */
export function invoicesFor(salesOrderIds: string[]): string {
  return `SELECT t.id, t.tranid, t.trandate, t.duedate, t.foreigntotal, t.foreignamountunpaid, BUILTIN.DF(t.status) AS status, tl.createdfrom FROM transaction t JOIN transactionline tl ON tl.transaction = t.id AND tl.mainline = 'T' WHERE t.recordtype = 'invoice' AND tl.createdfrom IN (${ids(salesOrderIds)}) ORDER BY t.id`;
}

/**
 * The kinds of transaction applied to the invoices: customer payments (CustPymt), deposit
 * applications (DepAppl), credit memos (CustCred), journals. One row per invoice and kind.
 * VERIFY: nexttransactionlinelink, with linktype 'Payment' for what settles an invoice
 */
export function invoiceApplications(invoiceIds: string[]): string {
  return `SELECT DISTINCT previousdoc AS invoice, nexttype AS type FROM nexttransactionlinelink WHERE previousdoc IN (${ids(invoiceIds)}) AND linktype = 'Payment'`;
}

/** Lines of the item fulfillments made from the sales orders. Quantities on fulfillment lines are negative */
export function fulfillmentLinesFor(salesOrderIds: string[]): string {
  return `SELECT t.id, t.tranid, t.trandate, BUILTIN.DF(t.status) AS status, tl.createdfrom, tl.item, tl.quantity FROM transaction t JOIN transactionline tl ON tl.transaction = t.id WHERE t.recordtype = 'itemfulfillment' AND tl.mainline = 'F' AND tl.item IS NOT NULL AND tl.createdfrom IN (${ids(salesOrderIds)}) ORDER BY t.id`;
}
