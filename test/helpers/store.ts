import { vi } from "vitest";

type Row = Record<string, any>;

// Ids stay unique across the stores of one test
let sequence = 0;

export function nextId(): string {
  sequence += 1;
  return sequence.toString(16).padStart(24, "0");
}

function valueAt(row: Row, path: string): any {
  let value: any = row;
  for (const part of path.split(".")) {
    if (value === null || value === undefined) return null;
    value = value[part];
  }
  return value ?? null;
}

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([field, expected]) => {
    if (field === "$or") return (expected as Row[]).some((branch) => matches(row, branch));
    if (field === "$and") return (expected as Row[]).every((branch) => matches(row, branch));
    const actual = valueAt(row, field);
    if (expected && typeof expected === "object" && !Array.isArray(expected)) {
      return Object.entries(expected).every(([operator, value]) => {
        switch (operator) {
          case "$ne":
            return actual !== (value ?? null);
          case "$in":
            return (value as unknown[]).includes(actual);
          case "$gt":
            return actual !== null && actual > (value as any);
          case "$lt":
            return actual !== null && actual < (value as any);
          case "$exists":
            return value ? actual !== null : actual === null;
          default:
            throw new Error(`Operator ${operator} is not supported by the test store`);
        }
      });
    }
    return actual === (expected ?? null);
  });
}

function isObject(value: unknown): value is Row {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Swell's PUT: objects merge deeply, `$set` replaces, `$inc` adds */
function apply(target: Row, data: Row): void {
  const { $set, $inc, $events, $notify, $validate_items, ...rest } = data;
  void $events;
  void $notify;
  void $validate_items;
  merge(target, rest);
  for (const [field, value] of Object.entries($set || {})) target[field] = value;
  for (const [field, by] of Object.entries($inc || {})) target[field] = (target[field] || 0) + (by as number);
}

function merge(target: Row, source: Row): void {
  for (const [key, value] of Object.entries(source)) {
    if (isObject(value) && isObject(target[key])) {
      merge(target[key], value);
    } else {
      target[key] = isObject(value) ? structuredClone(value) : value;
    }
  }
}

export interface Seed {
  settings?: Row;
  orders?: Row[];
  accounts?: Row[];
  products?: Row[];
  salesorders?: Row[];
}

/**
 * An in-memory stand-in for the store API, as far as the app uses it: its three collections,
 * orders, accounts, products and variants, shipments, payments, stock adjustments, the app's
 * settings and the start of workflow runs.
 */
export function createStore(seed: Seed = {}) {
  const app: Record<string, Row[]> = {
    salesorders: (seed.salesorders || []).map((row) => structuredClone(row)),
    pulls: [],
    alerts: [],
  };
  const orders = new Map((seed.orders || []).map((order) => [order.id, structuredClone(order)]));
  const accounts = new Map((seed.accounts || []).map((account) => [account.id, structuredClone(account)]));
  const products = new Map((seed.products || []).map((product) => [product.id, structuredClone(product)]));
  const shipments: Row[] = [];
  const payments: Row[] = [];
  const stock: Row[] = [];
  let settings: Row = structuredClone(seed.settings || {});
  const events: string[] = [];

  function variants(): Row[] {
    return [...products.values()].flatMap((product) => (product.variants || []).map((variant: Row) => ({ ...variant, parent_id: product.id })));
  }

  /** An order as Swell answers it, with what is left to deliver of each item */
  function answered(order: Row): Row {
    const shipped = new Map<string, number>();
    for (const shipment of shipments.filter((row) => row.order_id === order.id && !row.canceled)) {
      for (const item of shipment.items) shipped.set(item.order_item_id, (shipped.get(item.order_item_id) || 0) + item.quantity);
    }
    return {
      ...structuredClone(order),
      items: (order.items || []).map((item: Row) => ({ ...structuredClone(item), quantity_deliverable: item.quantity - (shipped.get(item.id) || 0) })),
    };
  }

  /** An order as Swell expands it */
  function expanded(order: Row): Row {
    const items = (order.items || []).map((item: Row) => {
      const product = products.get(item.product_id);
      const variant = product?.variants?.find((row: Row) => row.id === item.variant_id);
      return { ...item, product: product ? { id: product.id, name: product.name, sku: product.sku } : undefined, variant };
    });
    return { ...structuredClone(order), items, account: order.account_id ? structuredClone(accounts.get(order.account_id)) : undefined };
  }

  function list(rows: Row[], query: Row): Row {
    const where = { ...(query.where || {}), ...(query.$and ? { $and: query.$and } : {}), ...(query.$or ? { $or: query.$or } : {}) };
    let found = rows.filter((row) => matches(row, where));
    if (query.sort === "date_created desc") found = [...found].reverse();
    if (query.sort === "id asc") found = [...found].sort((a, b) => (a.id < b.id ? -1 : 1));
    return { count: found.length, results: found.slice(0, query.limit || 15).map((row) => structuredClone(row)) };
  }

  const swell = {
    settings: vi.fn(async () => structuredClone(settings)),
    get: vi.fn(async (path: string, query: Row = {}) => {
      const [, name, id] = path.split("/");
      if (app[name]) {
        return id ? structuredClone(app[name].find((row) => row.id === id)) || "" : list(app[name], query);
      }
      if (name === "orders") {
        if (id) {
          const order = orders.get(id);
          return order ? (query.expand ? expanded(order) : answered(order)) : "";
        }
        return list([...orders.values()], query);
      }
      if (name === "accounts") {
        return id ? structuredClone(accounts.get(id)) || "" : list([...accounts.values()], query);
      }
      if (name === "products") return list([...products.values()], query);
      if (name === "shipments") return list(shipments, query);
      if (name === "products:variants") return list(variants(), query);
      throw new Error(`Unexpected read of ${path}`);
    }),
    post: vi.fn(async (path: string, data: Row) => {
      const name = path.slice(1);
      if (data.$events === true) events.push(`created ${path}`);
      if (app[name]) {
        if (name !== "pulls" && data.key && app[name].some((row) => row.key === data.key)) {
          throw Object.assign(new Error("Validation failed"), { status: 400, body: { key: { code: "UNIQUE" } } });
        }
        if (name === "pulls" && data.slot && app[name].some((row) => row.slot === data.slot)) {
          throw Object.assign(new Error("Validation failed"), { status: 400, body: { slot: { code: "UNIQUE" } } });
        }
        const { $events, $notify, ...rest } = data;
        void $events;
        void $notify;
        const row = { id: nextId(), date_created: new Date().toISOString(), ...rest };
        app[name].push(row);
        return structuredClone(row);
      }
      if (name === "shipments") {
        const order = orders.get(data.order_id);
        const shipped = new Map<string, number>();
        for (const shipment of shipments.filter((row) => row.order_id === data.order_id && !row.canceled)) {
          for (const item of shipment.items) shipped.set(item.order_item_id, (shipped.get(item.order_item_id) || 0) + item.quantity);
        }
        for (const item of data.items) {
          const ordered = order?.items?.find((row: Row) => row.id === item.order_item_id)?.quantity || 0;
          if ((shipped.get(item.order_item_id) || 0) + item.quantity > ordered) {
            throw Object.assign(new Error("Validation failed"), { status: 400, body: { items: { code: "INVALID", message: "Item quantity exceeds what is left to ship" } } });
          }
        }
        const { $validate_items, $events, ...rest } = data;
        void $validate_items;
        void $events;
        const row = { id: nextId(), ...rest };
        shipments.push(row);
        return structuredClone(row);
      }
      if (name === "payments") {
        const { $events, ...rest } = data;
        void $events;
        const row = { id: nextId(), ...rest };
        payments.push(row);
        const order = orders.get(data.order_id);
        if (order) order.payment_balance = (order.payment_balance ?? -order.grand_total) + data.amount;
        return row;
      }
      if (name === "products:stock") {
        stock.push({ ...data });
        const product = products.get(data.parent_id);
        const target = data.variant_id ? product?.variants?.find((row: Row) => row.id === data.variant_id) : product;
        if (target) target.stock_level = (target.stock_level || 0) + data.quantity;
        return { id: nextId(), ...data };
      }
      throw new Error(`Unexpected write to ${path}`);
    }),
    put: vi.fn(async (path: string, data: Row) => {
      const parts = path.split("/");
      const [, name, id] = parts;
      if (name === "settings") {
        apply(settings, data);
        return structuredClone(settings);
      }
      if (app[name]) {
        const row = app[name].find((item) => item.id === id);
        if (!row) throw new Error(`Unexpected write to ${path}`);
        if (data.$events === true) events.push(`updated ${path}`);
        apply(row, data);
        return structuredClone(row);
      }
      if (name === "orders" && orders.has(id)) {
        apply(orders.get(id) as Row, data);
        return structuredClone(orders.get(id));
      }
      if (name === "accounts" && accounts.has(id)) {
        apply(accounts.get(id) as Row, data);
        return structuredClone(accounts.get(id));
      }
      if (name === "products" && products.has(id)) {
        const product = products.get(id) as Row;
        if (parts[3] === "variants") {
          const variant = product.variants?.find((row: Row) => row.id === parts[4]);
          if (!variant) throw new Error(`Unexpected write to ${path}`);
          apply(variant, data);
          return structuredClone(variant);
        }
        apply(product, data);
        return structuredClone(product);
      }
      throw new Error(`Unexpected write to ${path}`);
    }),
    delete: vi.fn(async (path: string) => {
      const [, name, id] = path.split("/");
      const rows = app[name];
      const index = rows?.findIndex((row) => row.id === id) ?? -1;
      if (index >= 0) rows.splice(index, 1);
      return {};
    }),
  };

  const runs: { name: string; data: Row }[] = [];
  const workflows = {
    create: vi.fn(async (name: string, data: Row) => {
      runs.push({ name, data });
      return { id: `wf_inst_${runs.length}`, status: "active" };
    }),
  };

  return {
    swell: { ...swell, workflows },
    salesorders: app.salesorders,
    pulls: app.pulls,
    alerts: app.alerts,
    orders,
    accounts,
    products,
    shipments,
    payments,
    stock,
    runs,
    events,
    get settings() {
      return settings;
    },
    setSettings(next: Row) {
      settings = structuredClone(next);
    },
  };
}

/** A workflow step that runs each step once, as a run without failures does */
export function createStep() {
  const names: string[] = [];
  return {
    names,
    step: {
      async do(name: string, optionsOrFn: any, maybeFn?: any) {
        names.push(name);
        const fn = typeof optionsOrFn === "function" ? optionsOrFn : maybeFn;
        return JSON.parse(JSON.stringify((await fn()) ?? null));
      },
      async sleep() {},
      async sleepUntil() {},
    } as unknown as SwellWorkflowStep,
  };
}
