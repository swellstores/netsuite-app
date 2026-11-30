/**
 * Prices and stock from NetSuite onto the Swell products and variants with the same SKU.
 *
 * Prices: each price level under Customers becomes the prices of its Swell customer group,
 * with NetSuite's quantity breaks as quantity ranges. A price level without a group sets the
 * regular price. Price rules of groups the app does not manage are kept as they are.
 *
 * Stock: the quantity at the chosen locations, available or on hand, set through a stock
 * adjustment, on products with stock tracking on.
 */

import { APP_ID } from "./settings";
import type { GroupRule, StoreClient } from "./settings";
import { round2 } from "./problem";
import type { SwellRecord } from "./problem";

export interface Target {
  sku: string;
  product_id: string;
  variant_id: string | null;
  price: number | null;
  prices: SwellRecord[];
  stock_level: number;
  stock_tracking: boolean;
  /** A product whose variants hold the stock: its own level is not written */
  has_variants?: boolean;
}

/** The Swell products and variants for the SKUs. A SKU on more than one is left out and reported */
export async function findTargets(swell: StoreClient, skus: string[]): Promise<{ targets: Map<string, Target>; duplicates: string[] }> {
  const unique = [...new Set(skus.filter(Boolean))];
  const found = new Map<string, Target[]>();
  const add = (target: Target) => found.set(target.sku, [...(found.get(target.sku) || []), target]);
  if (unique.length === 0) {
    return { targets: new Map(), duplicates: [] };
  }
  const products = (await swell.get("/products", {
    where: { sku: { $in: unique } },
    fields: "id,sku,price,prices,stock_level,stock_tracking",
    limit: 1000,
  })) as { results?: SwellRecord[] };
  for (const product of products?.results || []) {
    add({
      sku: product.sku,
      product_id: product.id,
      variant_id: null,
      price: product.price ?? null,
      prices: product.prices || [],
      stock_level: Number(product.stock_level) || 0,
      stock_tracking: Boolean(product.stock_tracking),
    });
  }
  const variants = (await swell.get("/products:variants", {
    where: { sku: { $in: unique }, archived: { $ne: true } },
    fields: "id,parent_id,sku,price,prices,stock_level",
    limit: 1000,
  })) as { results?: SwellRecord[] };
  const variantRows = variants?.results || [];
  if (variantRows.length > 0) {
    const parents = (await swell.get("/products", {
      where: { id: { $in: [...new Set(variantRows.map((row) => row.parent_id))] } },
      fields: "id,stock_tracking",
      limit: 1000,
    })) as { results?: SwellRecord[] };
    const tracking = new Map((parents?.results || []).map((row) => [row.id, Boolean(row.stock_tracking)]));
    for (const variant of variantRows) {
      add({
        sku: variant.sku,
        product_id: variant.parent_id,
        variant_id: variant.id,
        price: variant.price ?? null,
        prices: variant.prices || [],
        stock_level: Number(variant.stock_level) || 0,
        stock_tracking: tracking.get(variant.parent_id) === true,
      });
    }
  }
  // A product found by its own SKU may have variants (often the NetSuite matrix parent): its
  // stock is the variants', so the app leaves it
  const productIds = [...found.values()].flat().filter((target) => !target.variant_id).map((target) => target.product_id);
  if (productIds.length > 0) {
    const children = (await swell.get("/products:variants", {
      where: { parent_id: { $in: productIds }, archived: { $ne: true } },
      fields: "id,parent_id",
      limit: 1000,
    })) as { results?: SwellRecord[] };
    const parents = new Set((children?.results || []).map((row) => row.parent_id));
    for (const target of [...found.values()].flat()) {
      if (!target.variant_id && parents.has(target.product_id)) target.has_variants = true;
    }
  }
  const targets = new Map<string, Target>();
  const duplicates: string[] = [];
  for (const [sku, list] of found) {
    if (list.length === 1) {
      targets.set(sku, list[0]);
    } else {
      duplicates.push(sku);
    }
  }
  return { targets, duplicates };
}

export interface PriceRow {
  item: string | number;
  pricelevel: string | number;
  priceqty?: string | number | null;
  unitprice?: string | number | null;
}

export interface ResolvedRule extends GroupRule {
  levelId: string;
}

/** What NetSuite says the target's prices are: the regular price, and the rules of the managed groups */
export function pricesFromNetSuite(rows: PriceRow[], rules: ResolvedRule[]): { base?: number; entries: SwellRecord[] } {
  let base: number | undefined;
  const entries: SwellRecord[] = [];
  for (const rule of rules) {
    const levelRows = rows
      .filter((row) => String(row.pricelevel) === rule.levelId && row.unitprice !== null && row.unitprice !== undefined && row.unitprice !== "")
      .map((row) => ({ qty: Math.max(0, Number(row.priceqty) || 0), price: round2(Number(row.unitprice)) }))
      .sort((a, b) => a.qty - b.qty);
    levelRows.forEach((row, index) => {
      const next = levelRows[index + 1];
      const range = {
        ...(row.qty > 1 ? { quantity_min: row.qty } : {}),
        ...(next ? { quantity_max: next.qty - 1 } : {}),
      };
      if (!rule.group) {
        if (index === 0) {
          base = row.price;
          if (next) {
            entries.push({ price: row.price, ...range });
          }
        } else {
          entries.push({ price: row.price, ...range });
        }
      } else {
        entries.push({ account_group: rule.group, price: row.price, ...range });
      }
    });
  }
  return { base, entries };
}

function normalize(entries: SwellRecord[]): string {
  return JSON.stringify(
    entries
      .map((entry) => ({
        account_group: entry.account_group || null,
        price: round2(Number(entry.price)),
        quantity_min: entry.quantity_min ?? null,
        quantity_max: entry.quantity_max ?? null,
      }))
      .sort((a, b) => `${a.account_group}|${a.quantity_min}`.localeCompare(`${b.account_group}|${b.quantity_min}`)),
  );
}

/** The target's new price and price rules, or nothing when NetSuite agrees with Swell already */
export function priceChanges(target: Target, rows: PriceRow[], allRules: ResolvedRule[]): { price?: number; prices?: SwellRecord[] } | undefined {
  // A price level NetSuite returned nothing for, in this currency, leaves its Swell prices alone
  const rules = allRules.filter((rule) => rows.some((row) => String(row.pricelevel) === rule.levelId && row.unitprice !== null && row.unitprice !== undefined && row.unitprice !== ""));
  if (rules.length === 0) {
    return undefined;
  }
  const { base, entries } = pricesFromNetSuite(rows, rules);
  const managedGroups = new Set(rules.map((rule) => rule.group).filter(Boolean));
  const managesBase = rules.some((rule) => !rule.group);
  const kept = target.prices.filter((entry) => (entry.account_group ? !managedGroups.has(entry.account_group) : !managesBase));
  const nextPrices = [...kept.map(({ id, ...rest }) => rest), ...entries];
  const changes: { price?: number; prices?: SwellRecord[] } = {};
  if (base !== undefined && round2(Number(target.price)) !== base) {
    changes.price = base;
  }
  if (normalize(nextPrices) !== normalize(target.prices)) {
    changes.prices = nextPrices;
  }
  return Object.keys(changes).length > 0 ? changes : undefined;
}

export async function writePrices(swell: StoreClient, target: Target, changes: { price?: number; prices?: SwellRecord[] }, itemId: string, now: Date): Promise<void> {
  const body: SwellRecord = {
    ...(changes.price !== undefined ? { price: changes.price } : {}),
    ...(changes.prices ? { $set: { prices: changes.prices } } : {}),
  };
  if (target.variant_id) {
    await swell.put(`/products/${target.product_id}/variants/${target.variant_id}`, body);
  } else {
    await swell.put(`/products/${target.product_id}`, { ...body, $app: { [APP_ID]: { item_id: itemId, date_synced: now.toISOString() } } });
  }
}

export interface StockRow {
  item: string | number;
  location?: string | number;
  quantityavailable?: string | number | null;
  quantityonhand?: string | number | null;
}

export function stockLevel(rows: StockRow[], quantity: "available" | "onhand"): number {
  return rows.reduce((sum, row) => sum + (Number(quantity === "onhand" ? row.quantityonhand : row.quantityavailable) || 0), 0);
}

async function currentLevel(swell: StoreClient, target: Target): Promise<number> {
  const found = (await swell.get(target.variant_id ? "/products:variants" : "/products", {
    where: { id: target.variant_id || target.product_id },
    fields: "id,stock_level",
    limit: 1,
  })) as { results?: SwellRecord[] };
  return Number(found?.results?.[0]?.stock_level) || 0;
}

/**
 * Posts a stock adjustment so the Swell level equals `level`. True when stock changed. The
 * level is read again just before, so an order placed since the page was read is not undone
 */
export async function setStockLevel(swell: StoreClient, target: Target, level: number): Promise<boolean> {
  if (!target.stock_tracking || target.has_variants) {
    return false;
  }
  const before = await currentLevel(swell, target);
  const delta = Math.round(level) - before;
  if (delta === 0) {
    return false;
  }
  await swell.post("/products:stock", {
    parent_id: target.product_id,
    ...(target.variant_id ? { variant_id: target.variant_id } : {}),
    quantity: delta,
    reason_message: `NetSuite stock sync: ${before} → ${Math.round(level)}`,
  });
  target.stock_level = Math.round(level);
  return true;
}
