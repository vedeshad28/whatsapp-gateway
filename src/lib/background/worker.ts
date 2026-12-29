// ============================================================
// Retries and slow work, inside the web server process.
//
// New work is started by the request that creates it; this loop picks up
// what is left: failed attempts that are due again, and work interrupted by
// a restart. Several processes may run it at once (see claims.ts).
// ============================================================

import { prisma } from '@/lib/db';
import { deliverWebhooks } from '@/lib/webhooks/deliver';
import { processIncoming } from '@/lib/whatsapp/inbound';
import { downloadQueuedMedia } from '@/lib/whatsapp/media-store';

const POLL_MS = 5_000;
const CLEANUP_MS = 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** Finished rows are kept briefly for troubleshooting; they contain customers' messages. */
const KEEP_FINISHED_DAYS = 3;
const KEEP_FAILED_DAYS = 30;

declare global {
  var __gatewayWorkerStarted: boolean | undefined;
}

export function startWorker(): void {
  // Next.js dev reloads modules; one set of loops is enough.
  if (globalThis.__gatewayWorkerStarted) return;
  globalThis.__gatewayWorkerStarted = true;
  repeat(POLL_MS, () => processIncoming());
  repeat(POLL_MS, () => deliverWebhooks());
  repeat(POLL_MS, () => downloadQueuedMedia());
  repeat(CLEANUP_MS, removeOldRows);
}

/** Runs `work` again and again, never overlapping itself; at once when it found something to do. */
function repeat(intervalMs: number, work: () => Promise<number>): void {
  const run = async () => {
    let found = 0;
    try {
      found = await work();
    } catch (err) {
      console.error('[worker] run failed:', err);
    }
    setTimeout(run, found > 0 ? 100 : intervalMs).unref();
  };
  setTimeout(run, intervalMs).unref();
}

export async function removeOldRows(): Promise<number> {
  const before = (days: number) => new Date(Date.now() - days * DAY_MS);
  await prisma.inboundEvent.deleteMany({
    where: {
      OR: [
        { status: 'done', createdAt: { lt: before(KEEP_FINISHED_DAYS) } },
        { status: 'failed', createdAt: { lt: before(KEEP_FAILED_DAYS) } },
      ],
    },
  });
  await prisma.webhookDelivery.deleteMany({
    where: {
      OR: [
        { status: { in: ['delivered', 'cancelled'] }, createdAt: { lt: before(KEEP_FINISHED_DAYS) } },
        { status: 'failed', createdAt: { lt: before(KEEP_FAILED_DAYS) } },
      ],
    },
  });
  return 0;
}
