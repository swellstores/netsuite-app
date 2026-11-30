/**
 * A Swell order as a NetSuite sales order.
 *
 * Items are matched by SKU. Each line carries the price the buyer saw, after the item's
 * discounts, as a custom price (price level -1), so NetSuite's own price levels don't change
 * what was agreed. NetSuite calculates the tax, so the tax of an order whose prices include it
 * is taken out of the amounts first; the app compares NetSuite's total with the
 * order's and notes a difference without blocking the order.
 */

import { externalId } from "./ledger";
import type { Line } from "./ledger";
import { suiteql } from "./netsuite";
import type { Connection } from "./netsuite";
import { Problem, pick, round2 } from "./problem";
import type { SwellRecord } from "./problem";
import { itemsBySku } from "./queries";
import { extraFields, internalId, orderStatus, shipItemFor, skuField } from "./settings";
import type { Settings } from "./settings";
import { toAddress } from "./customers";

/** The order's items that go to NetSuite: every item with a quantity */
export function orderItems(order: SwellRecord): SwellRecord[] {
  return (order.items || []).filter((item: SwellRecord) => Number(item.quantity) > 0);
}

export function skuOf(item: SwellRecord): string {
  const sku = item.variant?.sku || item.product?.sku || item.sku || "";
  return typeof sku === "string" ? sku.trim() : String(sku);
}

function itemName(item: SwellRecord): string {
  return [item.product?.name || item.product_name || item.product_id, item.variant?.name].filter(Boolean).join(", ");
}

/** The NetSuite item ID for each SKU of the order. Throws what the merchant has to correct */
export async function resolveItems(conn: Connection, settings: Settings, order: SwellRecord): Promise<Map<string, string>> {
  const items = orderItems(order);
  if (items.length === 0) {
    throw new Problem("skipped", "no_items", "The order has no items to send.");
  }
  const withoutSku = items.filter((item) => !skuOf(item));
  if (withoutSku.length > 0) {
    throw new Problem(
      "failed",
      "no_sku",
      `These items have no SKU in Swell, so the app cannot find them in NetSuite: ${withoutSku.map(itemName).join(", ")}. Give each the SKU of its NetSuite item, then retry.`,
    );
  }
  const skus = [...new Set(items.map(skuOf))];
  const field = skuField(settings);
  const found = new Map<string, string[]>();
  const inactive = new Set<string>();
  for (let i = 0; i < skus.length; i += 200) {
    const { items: rows } = await suiteql<{ id: string | number; sku: string; isinactive?: string }>(conn, itemsBySku(field, skus.slice(i, i + 200)), {
      what: "read items",
    });
    for (const row of rows) {
      const sku = String(row.sku);
      if (row.isinactive === "T") {
        inactive.add(sku);
        continue;
      }
      found.set(sku, [...(found.get(sku) || []), String(row.id)]);
    }
  }
  const missing = skus.filter((sku) => !found.has(sku));
  if (missing.length > 0) {
    const inactiveOnes = missing.filter((sku) => inactive.has(sku));
    throw new Problem(
      "failed",
      "unknown_sku",
      `NetSuite has no active item with the ${field === "itemid" ? "item name/number" : field} ${missing.join(", ")}${inactiveOnes.length ? ` (inactive: ${inactiveOnes.join(", ")})` : ""}. Correct the SKU in Swell or the item in NetSuite, then retry.`,
    );
  }
  const doubled = skus.filter((sku) => (found.get(sku) || []).length > 1);
  if (doubled.length > 0) {
    throw new Problem("failed", "duplicate_sku", `More than one NetSuite item has the SKU ${doubled.join(", ")}. Make each SKU unique in NetSuite, then retry.`);
  }
  return new Map(skus.map((sku) => [sku, (found.get(sku) as string[])[0]]));
}

/** The order's PO number, as Wholesale Desk or another app writes it */
export function poNumber(order: SwellRecord): string | undefined {
  const value = order.$app?.wholesale_desk?.po_number ?? order.po_number;
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 45) : undefined;
}

/** The line's amount before tax. With prices that include tax, Swell's amounts hold the tax NetSuite adds itself */
function lineAmount(item: SwellRecord, order: SwellRecord): number {
  const total = Number(item.price_total ?? Number(item.price || 0) * Number(item.quantity || 0));
  const includedTax = order.item_tax_included ? Number(item.tax_total || 0) : 0;
  return round2(total - Number(item.discount_total || 0) - includedTax);
}

/** The shipping charge before tax */
function shippingAmount(order: SwellRecord): number {
  const total = Number(order.shipment_total ?? order.shipment_price ?? 0);
  const includedTax = order.shipment_tax_included ? Number(order.shipment_tax || 0) : 0;
  return round2(total - includedTax);
}

function extraValue(value: unknown): string | number | boolean | undefined {
  if (typeof value === "string") {
    // A date and time becomes NetSuite's date
    return /^\d{4}-\d{2}-\d{2}T/.test(value) ? value.slice(0, 10) : value.slice(0, 4000);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  return undefined;
}

export interface BuiltSalesOrder {
  body: SwellRecord;
  lines: Line[];
}

export function buildSalesOrder(order: SwellRecord, settings: Settings, customerId: string, itemIds: Map<string, string>): BuiltSalesOrder {
  const items = orderItems(order);
  const lines: Line[] = items.map((item) => ({
    order_item_id: String(item.id),
    item_id: itemIds.get(skuOf(item)) as string,
    sku: skuOf(item),
    quantity: Number(item.quantity),
  }));
  const shipping = shippingAmount(order);
  const shipItem = shipItemFor(settings, order.shipping?.service);
  const po = poNumber(order);
  const extras: SwellRecord = {};
  for (const field of extraFields(settings)) {
    const value = extraValue(pick(order, field.from));
    if (value !== undefined) {
      extras[field.to] = value;
    }
  }

  const body: SwellRecord = {
    externalId: externalId(order.id),
    entity: { id: customerId },
    tranDate: String(order.date_created || new Date().toISOString()).slice(0, 10),
    orderStatus: { id: orderStatus(settings) },
    memo: `Swell order ${order.number || order.id}`,
    ...(po ? { otherRefNum: po } : {}),
    ...(internalId(settings.orders?.location) ? { location: { id: internalId(settings.orders?.location) } } : {}),
    ...(internalId(settings.orders?.department) ? { department: { id: internalId(settings.orders?.department) } } : {}),
    ...(internalId(settings.orders?.class) ? { class: { id: internalId(settings.orders?.class) } } : {}),
    ...(shipItem ? { shipMethod: { id: shipItem } } : {}),
    ...(shipping > 0 || shipItem ? { shippingCost: round2(shipping) } : {}),
    ...(toAddress(order.shipping) ? { shippingAddress: toAddress(order.shipping) } : {}),
    ...(toAddress(order.billing) ? { billingAddress: toAddress(order.billing) } : {}),
    item: {
      items: items.map((item, index) => {
        const amount = lineAmount(item, order);
        const quantity = Number(item.quantity);
        return {
          item: { id: lines[index].item_id },
          quantity,
          price: { id: "-1" },
          rate: Math.round((amount / quantity) * 10000) / 10000,
          amount,
        };
      }),
    },
    ...extras,
  };
  return { body, lines };
}

/** How NetSuite's total compares with the order's, in words. Empty when they agree */
export function totalNote(orderTotal: number, netsuiteTotal: number | null | undefined, currency: string): string | null {
  if (netsuiteTotal === null || netsuiteTotal === undefined || !Number.isFinite(Number(netsuiteTotal))) {
    return null;
  }
  const difference = round2(Number(netsuiteTotal) - orderTotal);
  if (Math.abs(difference) < 0.01) {
    return null;
  }
  return `NetSuite's total is ${round2(Number(netsuiteTotal)).toFixed(2)} ${currency}, ${Math.abs(difference).toFixed(2)} ${difference > 0 ? "more" : "less"} than the Swell order's ${orderTotal.toFixed(2)}. NetSuite calculates its own tax: check the tax and shipping on the sales order.`;
}
