import { clearAlert } from "./lib/alerts";
import { NetSuiteError, dropToken, suiteqlAll } from "./lib/netsuite";
import * as Q from "./lib/queries";
import { groupRules, internalId, missingConnection, skuField } from "./lib/settings";
import { contextFor, readSettings } from "./lib/start";

export const config: SwellConfig = {
  description: "Check the connection with NetSuite and list the IDs the settings use",
  action: true,
};

type Row = { id: string | number; name: string; isinactive?: string };

function list(rows: Row[], limit = 12): string {
  const active = rows.filter((row) => row.isinactive !== "T");
  const names = active.slice(0, limit).map((row) => `${row.id} ${row.name}`);
  return active.length > limit ? `${names.join(", ")} and ${active.length - limit} more` : names.join(", ") || "none";
}

/** What the settings name that NetSuite does not have, in the merchant's words */
export function describeSettings(
  settings: Awaited<ReturnType<typeof readSettings>>,
  found: { subsidiaries?: Row[]; locations?: Row[]; levels?: Row[] },
): string[] {
  const notes: string[] = [];
  const has = (rows: Row[] | undefined, id: string | undefined) => !rows || !id || rows.some((row) => String(row.id) === id);
  const subsidiary = internalId(settings.customers?.subsidiary);
  if (!has(found.subsidiaries, subsidiary)) notes.push(`NetSuite has no subsidiary ${subsidiary} (Customers).`);
  const location = internalId(settings.orders?.location);
  if (!has(found.locations, location)) notes.push(`NetSuite has no location ${location} (Orders).`);
  for (const rule of groupRules(settings)) {
    const known = (found.levels || []).some((row) => String(row.id) === rule.priceLevel || row.name.toLowerCase() === rule.priceLevel.toLowerCase());
    if (found.levels && !known) notes.push(`NetSuite has no price level "${rule.priceLevel}" (Customers).`);
  }
  if (settings.invoices?.payments === true && !(settings.invoices?.payment_method || "").trim()) {
    notes.push("Payments are not recorded until you name a manual payment method under Invoices and shipments.");
  }
  try {
    skuField(settings);
  } catch (err) {
    notes.push((err as Error).message);
  }
  return notes;
}

export default async function (req: SwellRequest) {
  const settings = await readSettings(req.swell);
  const missing = missingConnection(settings);
  if (missing.length > 0) {
    throw new SwellError(`Enter ${missing.join(", ")}, save the settings, then test again.`, { status: 400 });
  }
  // The merchant waits for the answer, and a function has ten seconds
  const ctx = contextFor(req.swell, settings, Date.now() + 8500);
  dropToken(ctx.conn);

  const found: { subsidiaries?: Row[]; locations?: Row[]; levels?: Row[]; terms?: Row[] } = {};
  const unavailable: string[] = [];
  try {
    for (const [key, query, label] of [
      ["levels", Q.PRICE_LEVELS, "price levels"],
      ["locations", Q.LOCATIONS, "locations"],
      ["terms", Q.TERMS, "terms"],
      ["subsidiaries", Q.SUBSIDIARIES, "subsidiaries"],
    ] as const) {
      try {
        found[key] = await suiteqlAll<Row>(ctx.conn, query, 1000);
      } catch (err) {
        // Not every account has every table (subsidiaries need OneWorld), and a role may not read them all
        if (err instanceof NetSuiteError && (err.kind === "rejected" || err.kind === "permission" || err.kind === "not_found")) {
          unavailable.push(label);
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    if (err instanceof NetSuiteError && err.connection) {
      throw new SwellError(err.message, { status: 400 });
    }
    throw new SwellError(`${(err as Error).message} Try again in a minute.`, { status: 502 });
  }

  const account = (settings.connection?.account_id || "").trim();
  const label = `NetSuite account ${account}${/_sb\d*$/i.test(account) ? " (sandbox)" : ""}`;
  if (settings.connection?.company !== label) {
    try {
      await req.swell.put(`/settings/${req.appId}`, { connection: { company: label } });
    } catch (err) {
      console.error("Unable to save the account name", (err as Error).message);
    }
  }
  await clearAlert(req.swell, "connection");

  const waiting = (await req.swell.get("/salesorders", { where: { status: "failed" }, limit: 1 })) as { count?: number };
  const parts = [
    `Connected to ${label}.`,
    found.subsidiaries ? `Subsidiaries: ${list(found.subsidiaries)}.` : "",
    found.locations ? `Locations: ${list(found.locations)}.` : "",
    found.levels ? `Price levels: ${list(found.levels)}.` : "",
    found.terms ? `Terms: ${list(found.terms)}.` : "",
    unavailable.length > 0 ? `The integration's role can't read ${unavailable.join(", ")}; that's expected for subsidiaries on accounts without OneWorld.` : "",
    ...describeSettings(settings, found),
    settings.connection?.enabled !== true ? 'Turn on "Sync with NetSuite" to start.' : "",
    (waiting?.count || 0) > 0 ? `${waiting.count} ${waiting.count === 1 ? "order needs" : "orders need"} attention: choose Retry failed orders in the Actions menu.` : "",
  ];
  return { message: parts.filter(Boolean).join(" ") };
}
