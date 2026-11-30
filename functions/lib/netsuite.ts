/**
 * Client for NetSuite's REST web services: the record API for writes, SuiteQL for reads.
 *
 * What shapes it:
 * - OAuth 2.0 client credentials (M2M). A JWT signed with the app's private key buys an access
 *   token for an hour. Tokens are kept per worker until shortly before they expire.
 * - NetSuite limits how many requests an account serves at once, across all of its
 *   integrations (5 on a development account). The app sends one request at a time per worker,
 *   and waits out 429s a few times before the caller tries again later.
 * - A create whose answer never arrives is marked `uncertain`. The caller then looks for the
 *   record by its external ID before it creates it again.
 */

import { signJwt } from "./crypto";
import type { Settings } from "./settings";

export interface Connection {
  accountId: string;
  clientId: string;
  certificateId: string;
  privateKey: string;
  /** The moment (ms) by which a call has to be given up, because the function that makes it ends soon after */
  abortAt?: number;
}

export function connectionFrom(settings: Settings, abortAt?: number): Connection {
  const c = settings.connection || {};
  return {
    accountId: (c.account_id || "").trim(),
    clientId: (c.client_id || "").trim(),
    certificateId: (c.certificate_id || "").trim(),
    privateKey: (c.private_key || "").trim(),
    abortAt,
  };
}

/** `1234567_SB1` → `1234567-sb1`, the account's part of every NetSuite host name */
export function accountHost(accountId: string): string {
  const host = accountId.trim().toLowerCase().replace(/_/g, "-");
  if (!/^[a-z0-9-]{1,40}$/.test(host)) {
    throw new NetSuiteError("credentials", 0, `"${accountId}" is not a NetSuite account ID. It looks like 1234567, or 1234567_SB1 for a sandbox.`);
  }
  return host;
}

export function restBase(conn: Connection): string {
  return `https://${accountHost(conn.accountId)}.suitetalk.api.netsuite.com/services/rest`;
}

export function tokenUrl(conn: Connection): string {
  return `${restBase(conn)}/auth/oauth2/v1/token`;
}

const UI_PATHS: Record<string, string> = {
  salesOrder: "accounting/transactions/salesord.nl",
  invoice: "accounting/transactions/custinvc.nl",
  itemFulfillment: "accounting/transactions/itemship.nl",
  customer: "common/entity/custjob.nl",
};

/** A link to the record in NetSuite's own interface */
export function recordLink(conn: Connection, type: keyof typeof UI_PATHS, id: string): string {
  return `https://${accountHost(conn.accountId)}.app.netsuite.com/app/${UI_PATHS[type]}?id=${encodeURIComponent(id)}`;
}

export type NetSuiteErrorKind =
  /** The account ID, client ID, certificate or key is wrong, or the integration is off */
  | "credentials"
  /** The integration's role lacks a permission */
  | "permission"
  /** NetSuite refuses this data. Sending it again cannot help */
  | "rejected"
  /** A record with this external ID exists */
  | "duplicate"
  | "not_found"
  /** 429, or the account's concurrency limit, after the waits */
  | "rate_limit"
  /** Network failure, timeout, 5xx, or no time left to wait */
  | "unavailable";

export class NetSuiteError extends Error {
  kind: NetSuiteErrorKind;
  status: number;
  code?: string;
  /** True when a write may have been performed although no answer arrived */
  uncertain: boolean;

  constructor(kind: NetSuiteErrorKind, status: number, message: string, options: { code?: string; uncertain?: boolean } = {}) {
    super(message);
    this.name = "NetSuiteError";
    this.kind = kind;
    this.status = status;
    this.code = options.code;
    this.uncertain = options.uncertain === true;
  }

  /** Failures of the connection as a whole, which no single order can fix */
  get connection(): boolean {
    return this.kind === "credentials" || this.kind === "permission";
  }

  /** The same call can succeed later without anybody changing anything */
  get temporary(): boolean {
    return this.kind === "rate_limit" || this.kind === "unavailable";
  }
}

/** Waits before a call NetSuite answered with 429 is repeated. Tests set these to zero */
export const pacing = { rateLimitWaitsMs: [1000, 2000, 4000] };

// A read is cut off well before a workflow step would be; a create with NetSuite user-event
// scripts can take a minute. A function passes its own deadline
const TIMEOUT_MS = 20000;
const WRITE_TIMEOUT_MS = 90000;
const TOKEN_MARGIN_MS = 5 * 60 * 1000;

interface CachedToken {
  token: string;
  expires: number;
}

const tokens = new Map<string, CachedToken>();

// One worker serves every store with the app. The private key is part of the key, so a store
// that enters another store's IDs never gets that store's token
function tokenKey(conn: Connection): string {
  return `${conn.accountId}|${conn.clientId}|${conn.certificateId}|${conn.privateKey}`;
}

/** Forgets the worker's token, after the merchant changed the connection */
export function dropToken(conn: Connection): void {
  tokens.delete(tokenKey(conn));
}

/** For tests */
export function resetClient(): void {
  tokens.clear();
  queue = Promise.resolve();
}

// One request at a time per worker
let queue: Promise<unknown> = Promise.resolve();

function serialized<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work, work);
  queue = next.catch(() => undefined);
  return next;
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function timeLeft(conn: Connection, write = false): number {
  return conn.abortAt ? conn.abortAt - Date.now() : write ? WRITE_TIMEOUT_MS : TIMEOUT_MS;
}

/** NetSuite's error bodies, REST and OAuth, reduced to one message and code */
function readError(body: any): { message: string; code?: string } {
  const detail = Array.isArray(body?.["o:errorDetails"]) ? body["o:errorDetails"][0] : undefined;
  if (detail?.detail) {
    return { message: String(detail.detail), code: detail["o:errorCode"] };
  }
  if (body?.error) {
    return { message: String(body.error_description || body.error), code: String(body.error) };
  }
  return { message: String(body?.title || body?.message || (typeof body === "string" ? body : "") || "No details") };
}

function classify(status: number, body: any, what: string): NetSuiteError {
  const { message, code } = readError(body);
  if (status === 401) {
    return new NetSuiteError(
      "credentials",
      status,
      `NetSuite refused the connection: ${message} Check the account ID, client ID and certificate ID, and that the integration record and the certificate's M2M mapping are active.`,
      { code },
    );
  }
  if (status === 403) {
    return new NetSuiteError("permission", status, `NetSuite's integration role may not ${what}: ${message} Add the permission to the role in NetSuite.`, { code });
  }
  if (status === 404) {
    return new NetSuiteError("not_found", status, message, { code });
  }
  if (status === 429 || code === "CONCURRENCY_LIMIT_EXCEEDED") {
    return new NetSuiteError("rate_limit", status, "NetSuite is busy with other requests for this account. The app tries again shortly.", { code });
  }
  if (status >= 500) {
    return new NetSuiteError("unavailable", status, `NetSuite could not answer (${status}). The app tries again shortly.`, { code });
  }
  if (code === "DUP_RCRD" || /already exists|duplicate|unique/i.test(message)) {
    return new NetSuiteError("duplicate", status, message, { code });
  }
  return new NetSuiteError("rejected", status, message, { code });
}

async function send(conn: Connection, url: string, init: RequestInit, write: boolean): Promise<Response> {
  const left = timeLeft(conn, write);
  if (left < 500) {
    throw new NetSuiteError("unavailable", 0, "There was no time left to wait for NetSuite. The app tries again shortly.");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(left, write ? WRITE_TIMEOUT_MS : TIMEOUT_MS));
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    throw new NetSuiteError("unavailable", 0, `NetSuite could not be reached (${(err as Error)?.message || err}). The app tries again shortly.`, { uncertain: write });
  } finally {
    clearTimeout(timer);
  }
}

async function readBody(response: Response): Promise<any> {
  const text = await response.text();
  if (!text) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function fetchToken(conn: Connection): Promise<string> {
  const cached = tokens.get(tokenKey(conn));
  if (cached && cached.expires - TOKEN_MARGIN_MS > Date.now()) {
    return cached.token;
  }
  if (!conn.accountId || !conn.clientId || !conn.certificateId || !conn.privateKey) {
    throw new NetSuiteError("credentials", 0, "The connection is not set up: enter the account ID, client ID and certificate ID, and create a certificate.");
  }
  const url = tokenUrl(conn);
  const now = Math.floor(Date.now() / 1000);
  let assertion: string;
  try {
    assertion = await signJwt(
      { kid: conn.certificateId },
      { iss: conn.clientId, scope: ["rest_webservices"], aud: url, iat: now, exp: now + 600 },
      conn.privateKey,
    );
  } catch {
    throw new NetSuiteError("credentials", 0, "The private key in the app's settings cannot be used. Choose Create certificate and upload the new certificate in NetSuite.");
  }
  const response = await send(
    conn,
    url,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: assertion,
      }).toString(),
    },
    false,
  );
  const body = await readBody(response);
  if (!response.ok || !body?.access_token) {
    if (response.status >= 500 || response.status === 429) {
      throw classify(response.status, body, "issue tokens");
    }
    const { message } = readError(body);
    throw new NetSuiteError(
      "credentials",
      response.status,
      `NetSuite refused the token request: ${message}. Check the account ID, the client ID (the integration's consumer key, with the client credentials grant and the REST web services scope) and the certificate ID, and that the certificate uploaded in NetSuite is the one this app created.`,
      { code: body?.error },
    );
  }
  const expiresIn = Number(body.expires_in) || 3600;
  tokens.set(tokenKey(conn), { token: body.access_token, expires: Date.now() + expiresIn * 1000 });
  return body.access_token;
}

export interface CallOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  /** What the role must be allowed, for the message of a 403 */
  what?: string;
}

export interface CallResult {
  status: number;
  body: any;
  location: string | null;
}

/** One REST call, with the token, the queue and the waits */
export function call(conn: Connection, method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, options: CallOptions = {}): Promise<CallResult> {
  return serialized(async () => {
    const url = new URL(`${restBase(conn)}${path}`);
    for (const [key, value] of Object.entries(options.query || {})) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }
    // A SuiteQL POST only reads
    const write = method !== "GET" && !path.startsWith("/query/");
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      const token = await fetchToken(conn);
      const response = await send(
        conn,
        url.toString(),
        {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
            ...options.headers,
          },
          body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        },
        write,
      );
      const body = await readBody(response);
      if (response.ok) {
        return { status: response.status, body, location: response.headers.get("Location") };
      }
      const error = classify(response.status, body, options.what || "do this");
      if (error.kind === "credentials" && !refreshed) {
        // The worker's token may have been revoked: one more try with a new one
        refreshed = true;
        dropToken(conn);
        continue;
      }
      const wait = pacing.rateLimitWaitsMs[attempt];
      if (error.kind === "rate_limit" && wait !== undefined && timeLeft(conn) > wait + 2000) {
        await sleep(wait);
        continue;
      }
      if (error.kind === "unavailable" && !write && attempt === 0) {
        continue;
      }
      throw error;
    }
  });
}

export interface QueryPage<T> {
  items: T[];
  hasMore: boolean;
}

/** One page of a SuiteQL query. Columns come back in lower case */
export async function suiteql<T = Record<string, any>>(conn: Connection, q: string, options: { limit?: number; offset?: number; what?: string } = {}): Promise<QueryPage<T>> {
  const result = await call(conn, "POST", "/query/v1/suiteql", {
    query: { limit: Math.min(options.limit || 1000, 1000), offset: options.offset || 0 },
    headers: { Prefer: "transient" },
    body: { q },
    what: options.what || "run SuiteQL queries",
  });
  const items = ((result.body?.items || []) as Record<string, any>[]).map(({ links, ...row }) => row as T);
  return { items, hasMore: result.body?.hasMore === true };
}

/** Every row of a small query: lists of price levels, locations, terms */
export async function suiteqlAll<T = Record<string, any>>(conn: Connection, q: string, max = 5000): Promise<T[]> {
  const rows: T[] = [];
  for (let offset = 0; offset < max; offset += 1000) {
    const page = await suiteql<T>(conn, q, { offset });
    rows.push(...page.items);
    if (!page.hasMore) {
      break;
    }
  }
  return rows;
}

export async function getRecord(conn: Connection, type: string, id: string, query: Record<string, string> = {}): Promise<any> {
  return (await call(conn, "GET", `/record/v1/${type}/${encodeURIComponent(id)}`, { query, what: `read ${type} records` })).body;
}

/** Creates a record. NetSuite answers 204 with the new record's address */
export async function createRecord(conn: Connection, type: string, body: Record<string, unknown>): Promise<string> {
  const result = await call(conn, "POST", `/record/v1/${type}`, { body, what: `create ${type} records` });
  const id = result.location?.match(/\/(\d+)\/?$/)?.[1];
  if (!id) {
    throw new NetSuiteError("unavailable", result.status, `NetSuite created the ${type} without saying its ID.`, { uncertain: true });
  }
  return id;
}

export async function updateRecord(conn: Connection, type: string, id: string, body: Record<string, unknown>): Promise<void> {
  await call(conn, "PATCH", `/record/v1/${type}/${encodeURIComponent(id)}`, { body, what: `edit ${type} records` });
}
