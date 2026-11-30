import { vi } from "vitest";
import { createKeyAndCertificate, fromPem } from "../../functions/lib/crypto";
import { pacing, resetClient } from "../../functions/lib/netsuite";

type Row = Record<string, any>;

export const ACCOUNT_ID = "1234567_SB1";
export const HOST = "https://1234567-sb1.suitetalk.api.netsuite.com/services/rest";
export const CLIENT_ID = "client-id";
export const CERTIFICATE_ID = "cert-id";

export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
  q?: string;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

export function error(status: number, detail: string, code: string): Response {
  return json(status, { type: "https://www.rfc-editor.org/rfc/rfc9110.html", title: "Error", status, "o:errorDetails": [{ detail, "o:errorCode": code }] });
}

function decode(part: string): any {
  const text = atob(part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "="));
  return JSON.parse(text);
}

function bytes(part: string): Uint8Array {
  const text = atob(part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "="));
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}

/** The quoted strings of a SuiteQL fragment */
function strs(text: string): string[] {
  return [...text.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replace(/''/g, "'"));
}

function nums(text: string): string[] {
  return text
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part && part !== "NULL");
}

/**
 * Replaces `fetch` with a small NetSuite: the OAuth 2.0 client credentials token endpoint,
 * which checks the app's JWT against the key the app made, SuiteQL over a few tables, and
 * the record API for customers, sales orders and item fulfillments. `intercept` can answer
 * any call differently, to play refusals, outages and lost answers.
 */
export async function createNetSuite(options: { taxRate?: number; oneWorld?: boolean } = {}) {
  resetClient();
  pacing.rateLimitWaitsMs = [0, 0, 0];
  const made = await createKeyAndCertificate("test");
  const jwk = (await crypto.subtle.exportKey(
    "jwk",
    await crypto.subtle.importKey("pkcs8", fromPem(made.privateKeyPem) as BufferSource, { name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]),
  )) as JsonWebKey;
  const verifyKey = await crypto.subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);

  let nextNumber = 100;
  const id = () => String(++nextNumber);
  const state = {
    customers: [] as Row[],
    items: [] as Row[],
    priceLevels: [
      { id: "1", name: "Base Price", isinactive: "F" },
      { id: "2", name: "Wholesale", isinactive: "F" },
      { id: "3", name: "Distributor", isinactive: "F" },
    ],
    locations: [
      { id: "1", name: "Main Warehouse", isinactive: "F" },
      { id: "2", name: "East", isinactive: "F" },
    ],
    terms: [
      { id: "1", name: "Net 15", isinactive: "F" },
      { id: "2", name: "Net 30", isinactive: "F" },
    ],
    subsidiaries: [{ id: "1", name: "Parent Company", isinactive: "F" }],
    pricing: [] as Row[],
    inventory: [] as Row[],
    salesOrders: [] as Row[],
    invoices: [] as Row[],
    fulfillments: [] as Row[],
  };
  const calls: Call[] = [];
  const tokens = new Set<string>();
  const jwts: { header: Row; payload: Row }[] = [];
  let intercept: ((call: Call) => Response | "network" | undefined) | undefined;

  async function token(form: URLSearchParams): Promise<Response> {
    if (form.get("grant_type") !== "client_credentials" || form.get("client_assertion_type") !== "urn:ietf:params:oauth:client-assertion-type:jwt-bearer") {
      return json(400, { error: "invalid_request" });
    }
    const [h, p, s] = String(form.get("client_assertion")).split(".");
    const header = decode(h);
    const payload = decode(p);
    jwts.push({ header, payload });
    const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifyKey, bytes(s) as BufferSource, new TextEncoder().encode(`${h}.${p}`));
    if (!valid || header.alg !== "ES256" || header.kid !== CERTIFICATE_ID) {
      return json(400, { error: "invalid_grant", error_description: "The certificate or signature is not valid" });
    }
    if (payload.iss !== CLIENT_ID || payload.aud !== `${HOST}/auth/oauth2/v1/token` || !payload.scope?.includes("rest_webservices")) {
      return json(400, { error: "invalid_client" });
    }
    const value = `tok-${tokens.size + 1}`;
    tokens.add(value);
    return json(200, { access_token: value, expires_in: 3600, token_type: "Bearer" });
  }

  function page(rows: Row[], query: URLSearchParams): Response {
    const limit = Number(query.get("limit") || 1000);
    const offset = Number(query.get("offset") || 0);
    const items = rows.slice(offset, offset + limit).map((row) => ({ links: [], ...row }));
    return json(200, { links: [], count: items.length, hasMore: offset + limit < rows.length, offset, totalResults: rows.length, items });
  }

  function soRow(so: Row): Row {
    return { id: so.id, tranid: so.tranid, status: so.status, foreigntotal: String(so.total) };
  }

  function suiteql(q: string, query: URLSearchParams): Response {
    let m: RegExpMatchArray | null;
    if (/FROM pricelevel/.test(q)) return page(state.priceLevels, query);
    if (/FROM location /.test(q)) return page(state.locations, query);
    if (/FROM term /.test(q)) return page(state.terms, query);
    if (/FROM subsidiary/.test(q)) {
      return options.oneWorld === false ? error(400, "Invalid search query. Detailed unprocessed description follows. Search error occurred: Record 'subsidiary' was not found.", "INVALID_PARAMETER") : page(state.subsidiaries, query);
    }
    if ((m = q.match(/FROM item WHERE (\w+) IN \((.*)\)$/))) {
      const field = m[1];
      const skus = strs(m[2]);
      return page(state.items.filter((item) => skus.includes(item[field])).map((item) => ({ id: item.id, sku: item[field], isinactive: item.isinactive || "F" })), query);
    }
    if ((m = q.match(/FROM item WHERE id > (\d+) AND (\w+) IS NOT NULL(.*) ORDER BY id$/))) {
      const after = Number(m[1]);
      const field = m[2];
      const windowed = /lastmodifieddate/.test(m[3]);
      const rows = state.items.filter((item) => Number(item.id) > after && item[field] && (!windowed || item.changed));
      return page(rows.sort((a, b) => Number(a.id) - Number(b.id)).map((item) => ({ id: item.id, sku: item[field] })), query);
    }
    if ((m = q.match(/FROM customer WHERE externalid = '((?:[^']|'')*)'(?: OR LOWER\(email\) = '((?:[^']|'')*)')?/))) {
      const ext = m[1].replace(/''/g, "'");
      const email = m[2]?.replace(/''/g, "'");
      const rows = state.customers.filter((row) => row.externalid === ext || (email && String(row.email || "").toLowerCase() === email));
      rows.sort((a, b) => (a.externalid === ext ? 0 : 1) - (b.externalid === ext ? 0 : 1));
      return page(rows, query);
    }
    if ((m = q.match(/FROM customer WHERE id IN \((.*?)\)/))) {
      const wanted = nums(m[1]);
      return page(state.customers.filter((row) => wanted.includes(String(row.id))), query);
    }
    if ((m = q.match(/FROM customer WHERE id > (\d+) AND lastmodifieddate/))) {
      const after = Number(m[1]);
      return page(state.customers.filter((row) => Number(row.id) > after && row.changed).sort((a, b) => Number(a.id) - Number(b.id)), query);
    }
    if ((m = q.match(/recordtype = 'salesorder' AND externalid = '((?:[^']|'')*)'/))) {
      return page(state.salesOrders.filter((so) => so.externalId === m![1]).map(soRow), query);
    }
    if ((m = q.match(/FROM transaction WHERE id = (\d+)/))) {
      return page(state.salesOrders.filter((so) => so.id === m![1]).map(soRow), query);
    }
    if ((m = q.match(/FROM transaction WHERE id IN \((.*?)\)/))) {
      const wanted = nums(m[1]);
      return page(state.salesOrders.filter((so) => wanted.includes(so.id)).map((so) => ({ id: so.id, tranid: so.tranid, status: so.status })), query);
    }
    if (/FROM pricing p/.test(q)) {
      const items = nums(q.match(/p\.item IN \((.*?)\)/)![1]);
      const levels = nums(q.match(/p\.pricelevel IN \((.*?)\)/)![1]);
      const currency = strs(q.match(/c\.symbol = ('(?:[^']|'')*')/)![1])[0];
      return page(state.pricing.filter((row) => items.includes(row.item) && levels.includes(row.pricelevel) && (row.currency || "USD") === currency), query);
    }
    if (/FROM inventoryitemlocations/.test(q)) {
      const items = nums(q.match(/item IN \((.*?)\)/)![1]);
      const locations = q.match(/location IN \((.*?)\)/);
      const wanted = locations ? nums(locations[1]) : undefined;
      return page(state.inventory.filter((row) => items.includes(row.item) && (!wanted || wanted.includes(row.location))), query);
    }
    if (/FROM nexttransactionlinelink/.test(q)) {
      const wanted = nums(q.match(/previousdoc IN \((.*?)\)/)![1]);
      const settled = state.invoices.filter((row) => wanted.includes(row.id) && Number(row.foreignamountunpaid) < Number(row.foreigntotal));
      return page(settled.flatMap((row) => ((row.applied as string[]) || ["CustPymt"]).map((type) => ({ invoice: row.id, type }))), query);
    }
    if (/recordtype = 'invoice'/.test(q)) {
      const sos = nums(q.match(/createdfrom IN \((.*?)\)/)![1]);
      return page(state.invoices.filter((row) => sos.includes(row.createdfrom)), query);
    }
    if (/recordtype = 'itemfulfillment'/.test(q)) {
      const sos = nums(q.match(/createdfrom IN \((.*?)\)/)![1]);
      const lines = state.fulfillments
        .filter((row) => sos.includes(row.createdfrom))
        .flatMap((row) => row.lines.map((line: Row) => ({ id: row.id, tranid: row.tranid, trandate: row.trandate, status: "Shipped", createdfrom: row.createdfrom, item: line.item, quantity: String(-line.quantity) })));
      return page(lines, query);
    }
    throw new Error(`The fake NetSuite does not know this query: ${q}`);
  }

  function record(method: string, path: string, body: any): Response {
    const [, , , type, recordId] = path.split("/");
    if (method === "POST" && type === "customer") {
      if (state.customers.some((row) => row.externalid === body.externalId)) {
        return error(400, `A record with the external ID ${body.externalId} already exists.`, "DUP_RCRD");
      }
      const row = {
        id: id(),
        entityid: body.companyName || `${body.firstName} ${body.lastName}`,
        externalid: body.externalId,
        email: body.email || null,
        companyname: body.companyName || null,
        phone: body.phone || null,
        terms: null,
        creditlimit: null,
        pricelevel: null,
        pricelevelname: null,
        isinactive: "F",
        body,
      };
      state.customers.push(row);
      return json(204, undefined, { Location: `${HOST}/record/v1/customer/${row.id}` });
    }
    if (method === "PATCH" && type === "customer") {
      const row = state.customers.find((item) => item.id === recordId);
      if (!row) return error(404, "Record not found", "NONEXISTENT_ID");
      if (body.companyName !== undefined) row.companyname = body.companyName;
      if (body.phone !== undefined) row.phone = body.phone;
      return json(204, undefined);
    }
    if (method === "POST" && type === "salesOrder") {
      if (state.salesOrders.some((so) => so.externalId === body.externalId)) {
        return error(400, `A sales order with the external ID ${body.externalId} already exists.`, "DUP_RCRD");
      }
      if (!state.customers.some((row) => row.id === body.entity?.id)) {
        return error(400, "Invalid Field Value for field entity.", "INVALID_KEY_OR_REF");
      }
      for (const line of body.item.items) {
        if (!state.items.some((item) => item.id === line.item.id)) {
          return error(400, `Invalid Field Value ${line.item.id} for field item.`, "INVALID_KEY_OR_REF");
        }
      }
      const items = body.item.items.reduce((sum: number, line: Row) => sum + line.amount, 0);
      const tax = Math.round(items * (options.taxRate || 0)) / 100;
      const so = {
        id: id(),
        tranid: `SO${1000 + state.salesOrders.length + 1}`,
        externalId: body.externalId,
        status: body.orderStatus?.id === "A" ? "Sales Order : Pending Approval" : "Sales Order : Pending Fulfillment",
        total: Math.round((items + (body.shippingCost || 0) + tax) * 100) / 100,
        body,
        lines: body.item.items.map((line: Row, index: number) => ({ line: index + 1, item: line.item.id, quantity: line.quantity, quantityFulfilled: 0, quantityBilled: 0, isClosed: false })),
      };
      state.salesOrders.push(so);
      return json(204, undefined, { Location: `${HOST}/record/v1/salesOrder/${so.id}` });
    }
    if (method === "GET" && type === "salesOrder") {
      const so = state.salesOrders.find((row) => row.id === recordId);
      return so ? json(200, { id: so.id, tranId: so.tranid, item: { items: so.lines } }) : error(404, "Record not found", "NONEXISTENT_ID");
    }
    if (method === "PATCH" && type === "salesOrder") {
      const so = state.salesOrders.find((row) => row.id === recordId);
      if (!so) return error(404, "Record not found", "NONEXISTENT_ID");
      for (const change of body.item?.items || []) {
        const line = so.lines.find((row: Row) => row.line === change.line);
        if (line && change.isClosed !== undefined) line.isClosed = change.isClosed;
      }
      if (so.lines.every((line: Row) => line.isClosed)) so.status = "Sales Order : Closed";
      return json(204, undefined);
    }
    if (method === "GET" && type === "itemFulfillment") {
      const row = state.fulfillments.find((item) => item.id === recordId);
      return row
        ? json(200, { id: row.id, tranId: row.tranid, shipMethod: row.shipMethod ? { id: "9", refName: row.shipMethod } : undefined, package: { items: row.tracking ? [{ packageTrackingNumber: row.tracking }] : [] } })
        : error(404, "Record not found", "NONEXISTENT_ID");
    }
    throw new Error(`The fake NetSuite does not know ${method} ${path}`);
  }

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (!url.href.startsWith(HOST)) {
      throw new Error(`Unexpected request to ${url.href}`);
    }
    const path = url.pathname.replace("/services/rest", "");
    const method = (init.method || "GET").toUpperCase();
    const text = typeof init.body === "string" ? init.body : "";
    const isToken = path === "/auth/oauth2/v1/token";
    const body = isToken ? new URLSearchParams(text) : text ? JSON.parse(text) : undefined;
    const call: Call = { method, path, query: url.searchParams, body, q: !isToken ? body?.q : undefined };
    calls.push(call);
    const intercepted = intercept?.(call);
    if (intercepted === "network") {
      throw new TypeError("Network connection lost.");
    }
    if (intercepted) {
      return intercepted;
    }
    if (isToken) {
      return token(body as URLSearchParams);
    }
    const auth = (init.headers as Record<string, string>)?.Authorization || "";
    if (!tokens.has(auth.replace(/^Bearer /, ""))) {
      return error(401, "Invalid login attempt. For more details, see the Login Audit Trail in the NetSuite UI at Setup > Users/Roles > User Management > View Login Audit Trail.", "INVALID_LOGIN");
    }
    if (path === "/query/v1/suiteql") {
      if ((init.headers as Record<string, string>)?.Prefer !== "transient") {
        return error(400, "SuiteQL needs the header Prefer: transient", "INVALID_HEADER");
      }
      return suiteql(body.q, url.searchParams);
    }
    return record(method, path, body);
  });
  vi.stubGlobal("fetch", fetchMock);

  return {
    state,
    calls,
    jwts,
    tokens,
    privateKeyPem: made.privateKeyPem,
    certificatePem: made.certificatePem,
    set intercept(handler: ((call: Call) => Response | "network" | undefined) | undefined) {
      intercept = handler;
    },
    /** The connection settings that reach this NetSuite */
    connection(extra: Row = {}): Row {
      return { account_id: ACCOUNT_ID, client_id: CLIENT_ID, certificate_id: CERTIFICATE_ID, private_key: made.privateKeyPem, enabled: true, ...extra };
    },
    queries(): string[] {
      return calls.filter((call) => call.q).map((call) => call.q as string);
    },
    addFulfillment(salesOrderId: string, lines: { item: string; quantity: number }[], extra: Row = {}): Row {
      const row = { id: id(), tranid: `IF${state.fulfillments.length + 1}`, trandate: "2026-12-02", createdfrom: salesOrderId, lines, ...extra };
      state.fulfillments.push(row);
      const so = state.salesOrders.find((item) => item.id === salesOrderId);
      for (const line of lines) {
        const soLine = so?.lines.find((item: Row) => item.item === line.item);
        if (soLine) soLine.quantityFulfilled += line.quantity;
      }
      return row;
    },
    addInvoice(salesOrderId: string, total: number, unpaid: number): Row {
      const row = {
        id: id(),
        tranid: `INV${state.invoices.length + 1}`,
        trandate: "2026-12-02",
        duedate: "2027-01-01",
        foreigntotal: String(total),
        foreignamountunpaid: String(unpaid),
        status: unpaid > 0 ? "Invoice : Open" : "Invoice : Paid In Full",
        createdfrom: salesOrderId,
      };
      state.invoices.push(row);
      return row;
    },
  };
}
