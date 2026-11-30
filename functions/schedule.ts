import { STALE_MS, stale } from "./lib/ledger";
import { missingConnection } from "./lib/settings";
import { PULL_WORKFLOW, SEND_WORKFLOW, readSettings } from "./lib/start";

export const config: SwellConfig = {
  description: "Every 15 minutes: read what changed in NetSuite, and start a run for orders that still wait for NetSuite",
  cron: {
    schedule: "*/15 * * * *",
    // No runs and no logs while the app is off, or before the connection is filled in
    conditions: {
      $settings: {
        connection: { enabled: true, account_id: { $empty: false }, client_id: { $empty: false }, certificate_id: { $empty: false } },
      },
    },
  },
};

export default async function (req: SwellRequest) {
  const settings = await readSettings(req.swell);
  if (missingConnection(settings).length > 0) {
    return { skipped: "Not connected yet" };
  }
  const started: Record<string, string | undefined> = {};
  const pull = (await req.swell.workflows.create(PULL_WORKFLOW, { source: "schedule" })) as { id?: string };
  started.pull = pull?.id;

  const waiting = (await req.swell.get("/salesorders", { ...stale(new Date(Date.now() - STALE_MS).toISOString()), limit: 1 })) as { count?: number };
  if (waiting?.count) {
    const send = (await req.swell.workflows.create(SEND_WORKFLOW, { stale: true })) as { id?: string };
    started.send = send?.id;
  }
  return started;
}
