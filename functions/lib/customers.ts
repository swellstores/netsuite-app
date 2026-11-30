/**
 * Customers, both ways.
 *
 * Out: an order's Swell account is matched to a NetSuite customer by the external ID the app
 * gives the customers it creates, then, for an account the merchant put in a customer group,
 * by e-mail address; with none, a customer is created.
 * The NetSuite ID is kept on the account, so this happens once per customer.
 *
 * In: NetSuite owns terms, credit limit and price level, which sets the customer group.
 * Company name and phone change on both sides. The app keeps a fingerprint of the values it
 * last saw agree on both sides: a side whose values differ from it was changed since, and
 * its values are copied to the other. The app's own write therefore never comes back as a
 * change, and when both sides changed between two syncs, the one the app sees last wins.
 */

import { APP_ID, groupRules, internalId } from "./settings";
import type { Settings, StoreClient } from "./settings";
import { NetSuiteError, createRecord, suiteql, updateRecord } from "./netsuite";
import type { Connection } from "./netsuite";
import { Problem } from "./problem";
import type { SwellRecord } from "./problem";
import { customerMatch } from "./queries";

export function customerExternalId(accountId: string): string {
  return `swell-acc-${accountId}`;
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}

/** The company of a Swell account: the billing company, or the name of a business account */
export function companyOf(account: SwellRecord): string {
  return clean(account.billing?.company) || clean(account.shipping?.company) || (account.type === "business" ? clean(account.name) : "");
}

export function fingerprint(company: string, phone: string): string {
  return `${clean(company)}|${clean(phone)}`;
}

export function swellFingerprint(account: SwellRecord): string {
  return fingerprint(companyOf(account), clean(account.phone));
}

function appFields(account: SwellRecord): SwellRecord {
  return account?.$app?.[APP_ID] || {};
}

/** A Swell address as a NetSuite address subrecord. VERIFY: country as { id } */
export function toAddress(address: SwellRecord | undefined): SwellRecord | undefined {
  if (!address?.address1) {
    return undefined;
  }
  const name = clean(address.name) || [clean(address.first_name), clean(address.last_name)].filter(Boolean).join(" ");
  return {
    ...(name ? { addressee: name.slice(0, 150) } : {}),
    ...(clean(address.company) && name ? { attention: name.slice(0, 150), addressee: clean(address.company).slice(0, 150) } : {}),
    addr1: clean(address.address1).slice(0, 150),
    ...(clean(address.address2) ? { addr2: clean(address.address2).slice(0, 150) } : {}),
    ...(clean(address.city) ? { city: clean(address.city).slice(0, 50) } : {}),
    ...(clean(address.state) ? { state: clean(address.state).slice(0, 30) } : {}),
    ...(clean(address.zip) ? { zip: clean(address.zip).slice(0, 36) } : {}),
    ...(clean(address.country) ? { country: { id: clean(address.country).toUpperCase() } } : {}),
    ...(clean(address.phone) ? { addrPhone: clean(address.phone).slice(0, 32) } : {}),
  };
}

/** The NetSuite customer for a new Swell account */
export function customerBody(account: SwellRecord, settings: Settings): SwellRecord {
  const company = companyOf(account);
  const subsidiary = internalId(settings.customers?.subsidiary);
  const address = toAddress(account.billing?.address1 ? account.billing : account.shipping);
  const first = clean(account.first_name) || clean(account.name).split(" ")[0] || "";
  const last = clean(account.last_name) || clean(account.name).split(" ").slice(1).join(" ") || "";
  return {
    externalId: customerExternalId(account.id),
    ...(company
      ? { isPerson: false, companyName: company.slice(0, 83) }
      : { isPerson: true, firstName: (first || clean(account.email)).slice(0, 32), lastName: (last || "-").slice(0, 32) }),
    ...(clean(account.email) ? { email: clean(account.email).slice(0, 254) } : {}),
    ...(clean(account.phone) ? { phone: clean(account.phone).slice(0, 32) } : {}),
    ...(subsidiary ? { subsidiary: { id: subsidiary } } : {}),
    ...(address ? { addressBook: { items: [{ defaultBilling: true, defaultShipping: true, addressBookAddress: address }] } } : {}),
  };
}

export type LinkedBy = "created" | "external_id" | "email";

/**
 * An e-mail address in Swell proves nothing: anybody can register with a customer's address,
 * and a shopper can also set their own account type. Only an account in a customer group,
 * which only the merchant can assign, is matched to an existing NetSuite customer by e-mail;
 * that customer's terms, credit and prices then apply to the account.
 */
export function matchesByEmail(account: SwellRecord): boolean {
  return Boolean(clean(account.group)) && Boolean(clean(account.email));
}

async function findCustomer(conn: Connection, account: SwellRecord): Promise<{ id: string; by: LinkedBy } | undefined> {
  const ext = customerExternalId(account.id);
  const byEmail = matchesByEmail(account);
  const { items } = await suiteql<{ id: string; externalid?: string; email?: string; isinactive?: string }>(
    conn,
    customerMatch(ext, byEmail ? clean(account.email) : undefined),
    { limit: 5, what: "read customers" },
  );
  const own = items.find((row) => row.externalid === ext);
  if (own) {
    return { id: String(own.id), by: "external_id" };
  }
  const match = byEmail ? items.find((row) => row.isinactive !== "T") : undefined;
  return match ? { id: String(match.id), by: "email" } : undefined;
}

async function saveLink(swell: StoreClient, account: SwellRecord, customerId: string, by: LinkedBy): Promise<void> {
  await swell.put(`/accounts/${account.id}`, {
    $app: { [APP_ID]: { customer_id: customerId, linked_by: by, fingerprint: swellFingerprint(account), date_synced: new Date().toISOString() } },
  });
}

/** The NetSuite customer ID for an order's account: kept, found, or created now */
export async function ensureCustomer(swell: StoreClient, conn: Connection, settings: Settings, account: SwellRecord | undefined): Promise<string> {
  if (!account?.id) {
    throw new Problem("failed", "no_customer", "The order has no customer account, so it has no NetSuite customer. Add the customer to the order, then retry.");
  }
  const linked = clean(appFields(account).customer_id);
  if (linked) {
    return linked;
  }
  let found = await findCustomer(conn, account);
  if (!found) {
    try {
      found = { id: await createRecord(conn, "customer", customerBody(account, settings)), by: "created" };
    } catch (err) {
      if (err instanceof NetSuiteError && err.kind === "duplicate") {
        found = await findCustomer(conn, account);
      }
      if (!found) {
        if (err instanceof NetSuiteError && (err.kind === "rejected" || err.kind === "duplicate")) {
          throw new Problem("failed", "customer_rejected", `NetSuite refused the new customer for ${clean(account.email) || account.id}: ${err.message}`);
        }
        throw err;
      }
    }
  }
  await saveLink(swell, account, found.id, found.by);
  return found.id;
}

export interface NetSuiteCustomer {
  id: string | number;
  companyname?: string | null;
  email?: string | null;
  phone?: string | null;
  terms?: string | null;
  creditlimit?: string | number | null;
  pricelevel?: string | number | null;
  pricelevelname?: string | null;
  isinactive?: string | null;
}

/** The Swell group for a NetSuite price level, by its ID or name. Undefined: none mapped */
export function groupFor(settings: Settings, customer: NetSuiteCustomer): string | null | undefined {
  const level = customer.pricelevel === null || customer.pricelevel === undefined ? "" : String(customer.pricelevel);
  const name = clean(customer.pricelevelname).toLowerCase();
  const rules = groupRules(settings);
  const rule = rules.find((row) => row.priceLevel === level || (name && row.priceLevel.toLowerCase() === name));
  if (rule) {
    return rule.group || null;
  }
  return undefined;
}

/**
 * What the account should become after reading its NetSuite customer, or nothing when it
 * matches already. Pure, for tests.
 */
export function customerChanges(account: SwellRecord, customer: NetSuiteCustomer, settings: Settings, now: Date): SwellRecord | undefined {
  const app = appFields(account);
  const changes: SwellRecord = {};
  const appChanges: SwellRecord = {};

  const group = groupFor(settings, customer);
  const managed = new Set(groupRules(settings).map((row) => row.group).filter(Boolean));
  if (group && account.group !== group) {
    changes.group = group;
  } else if (group === undefined || group === null) {
    // A customer moved off every mapped price level leaves the app's groups
    if (account.group && managed.has(account.group)) {
      changes.group = null;
    }
  }

  const terms = clean(customer.terms) || null;
  const creditLimit = customer.creditlimit === null || customer.creditlimit === undefined || customer.creditlimit === "" ? null : Number(customer.creditlimit);
  const priceLevel = clean(customer.pricelevelname) || null;
  if ((app.terms ?? null) !== terms) appChanges.terms = terms;
  if ((app.credit_limit ?? null) !== creditLimit) appChanges.credit_limit = creditLimit;
  if ((app.price_level ?? null) !== priceLevel) appChanges.price_level = priceLevel;

  const theirs = fingerprint(clean(customer.companyname), clean(customer.phone));
  const ours = swellFingerprint(account);
  if (theirs !== (app.fingerprint || "") && theirs !== ours) {
    // NetSuite changed since the last sync: its values win
    if (clean(customer.companyname) && clean(customer.companyname) !== companyOf(account)) {
      changes.billing = { company: clean(customer.companyname) };
    }
    if (clean(customer.phone) !== clean(account.phone)) {
      changes.phone = clean(customer.phone) || null;
    }
  }
  if (theirs !== (app.fingerprint || "") && (theirs === ours || Object.keys(changes).some((key) => key === "billing" || key === "phone"))) {
    appChanges.fingerprint = theirs;
  }

  if (Object.keys(changes).length === 0 && Object.keys(appChanges).length === 0) {
    return undefined;
  }
  return { ...changes, $app: { [APP_ID]: { ...appChanges, date_synced: now.toISOString() } } };
}

/**
 * After the merchant or the buyer edited a linked account in Swell: copies company name and
 * phone to NetSuite when they differ from what was last synced. Returns false for the app's
 * own write coming back.
 */
export async function pushContact(swell: StoreClient, conn: Connection, account: SwellRecord): Promise<boolean> {
  const app = appFields(account);
  const customerId = clean(app.customer_id);
  const ours = swellFingerprint(account);
  // A customer matched by e-mail existed in NetSuite before Swell: NetSuite keeps its contact details
  if (!customerId || app.linked_by === "email" || ours === (app.fingerprint || "")) {
    return false;
  }
  const company = companyOf(account);
  await updateRecord(conn, "customer", customerId, {
    ...(company ? { companyName: company.slice(0, 83) } : {}),
    phone: clean(account.phone).slice(0, 32),
  });
  await swell.put(`/accounts/${account.id}`, { $app: { [APP_ID]: { fingerprint: ours, date_synced: new Date().toISOString() } } });
  return true;
}
