// ============================================================
// Outbound webhook delivery: how this gateway tells salon-saas (or any
// other owner of an account) that something happened.
//
// Events go through an outbox. `enqueueWebhookEvent` writes one row per
// subscribed endpoint, in the same transaction as the change it reports,
// so an event exists exactly when the change does. `deliverWebhooks` then
// sends it at once, and the background worker repeats failed attempts for
// about a day (RETRY_DELAYS_MS), which covers restarts and outages.
//
// Receivers may see an event twice or out of order; the payload's `id` is
// the same on every attempt so they can tell. Each attempt is signed
// again, because receivers reject old signatures.
// ============================================================

import { randomUUID } from 'node:crypto';

import type { Prisma } from '@prisma/client';
import { afterFailure, claimDue } from '@/lib/background/claims';
import { prisma } from '@/lib/db';
import { decrypt } from '@/lib/whatsapp/encryption';
import { buildSignatureHeader } from '@/lib/webhooks/sign';
import { isDeliverableUrl } from '@/lib/webhooks/ssrf';
import type { WebhookEvent } from '@/lib/webhooks/events';

/** Per-attempt HTTP timeout. */
export const DELIVERY_TIMEOUT_MS = 10_000;

/**
 * An endpoint is switched off only when it has failed this long AND this
 * often without one success. A restart or an outage of a few hours must
 * never do it: nobody would notice that updates had stopped.
 */
export const DISABLE_AFTER_DAYS = 7;
export const DISABLE_AFTER_FAILURES = 50;

/** Queues `event` for every active endpoint of the account that subscribes to it. Returns the delivery ids. */
export async function enqueueWebhookEvent(
  tx: Prisma.TransactionClient,
  accountId: string,
  event: WebhookEvent,
  data: unknown
): Promise<string[]> {
  const endpoints = await tx.webhookEndpoint.findMany({
    where: { accountId, isActive: true, events: { has: event } },
    select: { id: true },
  });
  if (endpoints.length === 0) return [];

  const payload = JSON.stringify({
    id: randomUUID(),
    event,
    occurred_at: new Date().toISOString(),
    account_id: accountId,
    data,
  });
  const rows = endpoints.map((endpoint) => ({ id: randomUUID(), endpointId: endpoint.id, event, payload }));
  await tx.webhookDelivery.createMany({ data: rows });
  return rows.map((row) => row.id);
}

/** Sends the given deliveries, or whatever is due. Never throws; returns how many were attempted. */
export async function deliverWebhooks(ids?: string[]): Promise<number> {
  try {
    const claimed = await claimDue('webhook_deliveries', 20, ids);
    await Promise.all(claimed.map(deliverOne));
    return claimed.length;
  } catch (err) {
    console.error('[webhooks] delivery run failed:', err);
    return 0;
  }
}

async function deliverOne(id: string): Promise<void> {
  const delivery = await prisma.webhookDelivery.findUnique({ where: { id }, include: { endpoint: true } });
  if (!delivery) return;
  const { endpoint } = delivery;
  if (!endpoint.isActive) {
    await prisma.webhookDelivery.update({ where: { id }, data: { status: 'cancelled', lockedAt: null } });
    return;
  }

  try {
    // SSRF guard: never POST to a private / loopback / link-local address.
    if (!(await isDeliverableUrl(endpoint.url))) throw new Error('endpoint address is not public');

    const res = await fetch(endpoint.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Gateway-Event': delivery.event,
        'X-Gateway-Webhook-Id': endpoint.id,
        'X-Gateway-Signature': buildSignatureHeader(
          delivery.payload,
          decrypt(endpoint.secret),
          Math.floor(Date.now() / 1000)
        ),
      },
      body: delivery.payload,
      // Do NOT follow redirects — a public URL could 3xx-bounce to an
      // internal address, bypassing the SSRF check above.
      redirect: 'manual',
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`endpoint responded ${res.status}`);
  } catch (err) {
    console.warn(
      `[webhooks] attempt ${delivery.attempts} to ${endpoint.id} failed:`,
      err instanceof Error ? err.message : err
    );
    await prisma.webhookDelivery.update({ where: { id }, data: afterFailure(delivery.attempts, err) });
    await recordFailure(endpoint.id);
    return;
  }

  const now = new Date();
  await prisma.webhookDelivery.update({
    where: { id },
    data: { status: 'delivered', deliveredAt: now, lockedAt: null, lastError: null },
  });
  await prisma.webhookEndpoint.update({
    where: { id: endpoint.id },
    data: { failureCount: 0, failingSince: null, lastDeliveryAt: now },
  });
}

/** One statement, so parallel failures cannot overwrite each other. */
async function recordFailure(endpointId: string): Promise<void> {
  const [row] = await prisma.$queryRaw<Array<{ is_active: boolean }>>`
    UPDATE webhook_endpoints
    SET failure_count = failure_count + 1,
        failing_since = COALESCE(failing_since, now()),
        is_active = is_active AND NOT (
          failure_count + 1 >= ${DISABLE_AFTER_FAILURES}::int
          AND failing_since < now() - make_interval(days => ${DISABLE_AFTER_DAYS}::int)
        )
    WHERE id = ${endpointId}
    RETURNING is_active`;
  if (row && !row.is_active) {
    console.error(`[webhooks] endpoint ${endpointId} switched off after ${DISABLE_AFTER_DAYS} days without a success`);
  }
}
