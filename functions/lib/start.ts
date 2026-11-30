/**
 * Shared path of the functions that start runs. Sending an order is several calls to
 * NetSuite and can take longer than a function may run, so an event only makes sure the
 * order's record exists and starts a workflow run for it. A record whose run never came, or
 * died, is picked up by the 15-minute schedule.
 */

import { connectionFrom } from "./netsuite";
import type { Context } from "./send";
import type { Settings, StoreClient } from "./settings";

export const SEND_WORKFLOW = "send-orders";
export const PULL_WORKFLOW = "pull-changes";

export async function readSettings(swell: StoreClient): Promise<Settings> {
  return ((await swell.settings()) || {}) as Settings;
}

export function contextFor(swell: StoreClient, settings: Settings, abortAt?: number): Context {
  return { swell, settings, conn: connectionFrom(settings, abortAt) };
}
