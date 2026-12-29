// ============================================================
// Shared mechanics of the three database-backed work queues
// (inbound_events, webhook_deliveries, media_files).
//
// A row is claimed with one UPDATE ... SKIP LOCKED, so two requests or
// two server processes never work on the same row. A row whose worker died
// is claimed again after LOCK_MINUTES.
// ============================================================

import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

/**
 * Something the work depends on is not here yet, such as the message a
 * status belongs to. Usually it arrives within seconds; if not, it never
 * will (sent by another system on the same number), so callers stop early.
 */
export class NotReadyError extends Error {}

export type QueueTable = 'inbound_events' | 'webhook_deliveries' | 'media_files';

const LOCK_MINUTES = 10;

/** Stops a row that kills its worker every time from being picked up forever. */
const MAX_ATTEMPTS = 20;

/** Claims due rows, or only those among `ids` when given, and returns their ids oldest first. */
export async function claimDue(table: QueueTable, limit: number, ids?: string[]): Promise<string[]> {
  if (ids?.length === 0) return [];
  const name = Prisma.raw(table);
  const rows = await prisma.$queryRaw<Array<{ id: string; created_at: Date }>>`
    UPDATE ${name}
    SET status = 'processing', attempts = attempts + 1, locked_at = now()
    WHERE id IN (
      SELECT id FROM ${name}
      WHERE (
          (status = 'pending' AND next_attempt_at <= now())
          OR (status = 'processing' AND locked_at < now() - make_interval(mins => ${LOCK_MINUTES}::int)
              AND attempts < ${MAX_ATTEMPTS}::int)
        )
        ${ids ? Prisma.sql`AND id = ANY(${ids}::text[])` : Prisma.empty}
      ORDER BY created_at
      LIMIT ${limit}::int
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id, created_at`;
  return rows.sort((a, b) => a.created_at.getTime() - b.created_at.getTime()).map((r) => r.id);
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** Waits after the 1st, 2nd, ... failed attempt. Adds up to a little over a day. */
export const RETRY_DELAYS_MS = [
  10 * SECOND, 30 * SECOND, 2 * MINUTE, 10 * MINUTE, 30 * MINUTE,
  1 * HOUR, 2 * HOUR, 4 * HOUR, 8 * HOUR, 10 * HOUR,
];

/**
 * What to write on a row whose attempt number `attempts` just failed:
 * another try later, or 'failed' once the delays are used up.
 */
export function afterFailure(attempts: number, error: unknown, delays: readonly number[] = RETRY_DELAYS_MS) {
  const lastError = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
  const delay = delays[attempts - 1];
  return delay === undefined
    ? { status: 'failed', lockedAt: null, lastError }
    : { status: 'pending', lockedAt: null, lastError, nextAttemptAt: new Date(Date.now() + delay) };
}
