/** The app's settings as the merchant saved them. Groups are the file names in settings/ */
export interface Settings {
  /** The app's record id in this store */
  id?: string;
  connection?: {
    account_id?: string | null;
    client_id?: string | null;
    certificate_id?: string | null;
    /** PKCS #8 PEM of the EC P-256 key that Create certificate made */
    private_key?: string | null;
    certificate?: string | null;
    /** Saved by Test connection */
    company?: string | null;
    /** ISO date: when the last check for changes began */
    last_checked?: string | null;
    enabled?: boolean | null;
  };
  orders?: {
    send_on?: "submitted" | "paid" | null;
    customers?: "all" | "business" | null;
    /** A: pending approval, B: pending fulfillment */
    status?: "A" | "B" | null;
    sku_field?: string | null;
    location?: string | null;
    department?: string | null;
    class?: string | null;
    ship_methods?: { service?: string | null; ship_item?: string | null }[] | null;
    fields?: { from?: string | null; to?: string | null }[] | null;
    close_on_cancel?: boolean | null;
  };
  customers?: {
    subsidiary?: string | null;
    groups?: { price_level?: string | null; group?: string | null }[] | null;
  };
  catalog?: {
    prices?: boolean | null;
    currency?: string | null;
    stock?: boolean | null;
    stock_locations?: string[] | null;
    stock_quantity?: "available" | "onhand" | null;
  };
  invoices?: {
    shipments?: boolean | null;
    payments?: boolean | null;
    /** The ID of the manual payment method the payments are recorded with */
    payment_method?: string | null;
  };
}

/** The part of the store client that functions and workflows share */
export interface StoreClient {
  settings(): Promise<unknown>;
  get(path: string, data?: any): Promise<unknown>;
  post(path: string, data?: any): Promise<unknown>;
  put(path: string, data?: any): Promise<unknown>;
  delete(path: string, data?: any): Promise<unknown>;
}

export const APP_ID = "netsuite";

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function enabled(settings: Settings): boolean {
  return settings.connection?.enabled === true;
}

export function sendOn(settings: Settings): "submitted" | "paid" {
  return settings.orders?.send_on === "paid" ? "paid" : "submitted";
}

export function orderStatus(settings: Settings): "A" | "B" {
  return settings.orders?.status === "A" ? "A" : "B";
}

/** The NetSuite item field that holds the SKU. Only names SuiteQL can take as a column */
export function skuField(settings: Settings): string {
  const field = text(settings.orders?.sku_field).toLowerCase();
  if (!field || field === "itemid") {
    return "itemid";
  }
  if (field === "upccode" || /^custitem[a-z0-9_]{1,60}$/.test(field)) {
    return field;
  }
  throw new Error(`"${settings.orders?.sku_field}" is not a NetSuite item field the app can use for SKUs. Use itemid, upccode or a custom item field such as custitem_sku.`);
}

/** An internal ID typed into a setting, or nothing */
export function internalId(value: unknown): string | undefined {
  const id = text(value);
  return /^-?\d{1,12}$/.test(id) ? id : undefined;
}

export interface GroupRule {
  priceLevel: string;
  /** Empty: the price level sets the regular price */
  group: string;
}

export function groupRules(settings: Settings): GroupRule[] {
  return (settings.customers?.groups || [])
    .map((row) => ({ priceLevel: text(row?.price_level), group: text(row?.group) }))
    .filter((row) => row.priceLevel);
}

export function currency(settings: Settings): string {
  return (text(settings.catalog?.currency) || "USD").toUpperCase();
}

export function pricesOn(settings: Settings): boolean {
  return settings.catalog?.prices !== false;
}

export function stockOn(settings: Settings): boolean {
  return settings.catalog?.stock !== false;
}

export function stockLocations(settings: Settings): string[] {
  return (settings.catalog?.stock_locations || []).map(internalId).filter((id): id is string => Boolean(id));
}

export function shipmentsOn(settings: Settings): boolean {
  return settings.invoices?.shipments !== false;
}

/** On, and with a manual method to record with: never a card or store credit, which would move money */
export function paymentsOn(settings: Settings): boolean {
  return settings.invoices?.payments === true && Boolean((settings.invoices?.payment_method || "").trim());
}

export function closeOnCancel(settings: Settings): boolean {
  return settings.orders?.close_on_cancel !== false;
}

/** The custom body fields the merchant maps, with field IDs NetSuite can take */
export function extraFields(settings: Settings): { from: string; to: string }[] {
  return (settings.orders?.fields || [])
    .map((row) => ({ from: text(row?.from), to: text(row?.to).toLowerCase() }))
    .filter((row) => row.from && /^custbody[a-z0-9_]{1,60}$/.test(row.to));
}

export function shipItemFor(settings: Settings, service: string | undefined): string | undefined {
  if (!service) {
    return undefined;
  }
  const row = (settings.orders?.ship_methods || []).find((entry) => text(entry?.service) === service);
  return internalId(row?.ship_item);
}

export function missingConnection(settings: Settings): string[] {
  const c = settings.connection || {};
  return [
    !text(c.account_id) && "the account ID",
    !text(c.client_id) && "the client ID",
    !text(c.certificate_id) && "the certificate ID",
    !text(c.private_key) && "a certificate (choose Create certificate)",
  ].filter((part): part is string => Boolean(part));
}
