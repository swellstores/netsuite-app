/**
 * Alerts: a record in the app's `alerts` collection exists while something needs the
 * merchant. Creating one e-mails the store's administrators (see notifications/), which is
 * why it is a record and not a log line. There is at most one per kind, so a problem that
 * hits every order sends one e-mail, not one per order.
 */

import type { Settings, StoreClient } from "./settings";

export type AlertKey =
  /** NetSuite refuses the connection: nothing can be sent or read until it is fixed */
  | "connection"
  /** At least one order needs attention */
  | "orders";

// The same problem seen again after a quiet day is a new incident and sends a new e-mail
const SAME_INCIDENT_MS = 24 * 60 * 60 * 1000;

async function find(swell: StoreClient, key: AlertKey): Promise<Record<string, any> | undefined> {
  const found = (await swell.get("/alerts", { where: { key }, limit: 1 })) as { results?: Record<string, any>[] };
  return found?.results?.[0];
}

/** Never throws: failing to record a problem must not hide the problem itself */
export async function raiseAlert(swell: StoreClient, key: AlertKey, message: string, subject?: string): Promise<void> {
  try {
    const now = new Date();
    const existing = await find(swell, key);
    if (existing) {
      const lastSeen = new Date(existing.date_last_seen || existing.date_created).getTime();
      if (now.getTime() - lastSeen < SAME_INCIDENT_MS) {
        await swell.put(`/alerts/${existing.id}`, {
          message,
          subject: subject || null,
          count: (existing.count || 1) + 1,
          date_last_seen: now.toISOString(),
        });
        return;
      }
      await swell.delete(`/alerts/${existing.id}`);
    }
    const settings = (await swell.settings()) as Settings | null;
    // A write made in a workflow raises no events unless it asks for them, and the e-mail is
    // sent by this record's creation. It also names the notification, written as the live
    // Xero app writes it: without the name the store drops the e-mail of some workflow writes
    await swell.post("/alerts", {
      $events: true,
      $notify: "alert.v2",
      key,
      message,
      subject: subject || null,
      count: 1,
      date_last_seen: now.toISOString(),
      app_id: settings?.id,
    });
  } catch (err) {
    console.error("Unable to record the alert", (err as Error).message);
  }
}

export async function clearAlert(swell: StoreClient, key: AlertKey): Promise<void> {
  try {
    const existing = await find(swell, key);
    if (existing) {
      await swell.delete(`/alerts/${existing.id}`);
    }
  } catch (err) {
    console.error("Unable to clear the alert", (err as Error).message);
  }
}

/** After an order was sent or resolved: the connection works, and the orders alert ends once nothing needs attention */
export async function settleAlerts(swell: StoreClient): Promise<void> {
  try {
    const alerts = (await swell.get("/alerts", { limit: 10 })) as { results?: Record<string, any>[] };
    for (const alert of alerts?.results || []) {
      if (alert.key === "orders") {
        const failed = (await swell.get("/salesorders", { where: { status: "failed" }, limit: 1 })) as { count?: number };
        if ((failed?.count || 0) > 0) {
          continue;
        }
      }
      await swell.delete(`/alerts/${alert.id}`);
    }
  } catch (err) {
    console.error("Unable to settle the alerts", (err as Error).message);
  }
}
