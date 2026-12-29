import { prisma } from '@/lib/db';
import { normalizePhone, phoneLookupForms, phonesMatch } from '@/lib/whatsapp/phone-utils';

/**
 * Contact de-duplication helpers, shared by the inbound webhook and
 * the API's find-or-create-by-phone path, so both agree on what "same
 * number" means.
 *
 * The canonical key is `normalizePhone` (digits-only). `phonesMatch`
 * also accepts a stray trunk 0, but always compares the whole number.
 */

/** Canonical de-dup key for a phone string (digits only). */
export function normalizeKey(phone: string): string {
  return normalizePhone(phone);
}

/** Minimal shape we need back from a contacts lookup. */
export interface ExistingContact {
  id: string;
  phone: string | null;
  name?: string | null;
}

/**
 * Find an existing contact in `accountId` whose phone matches `phone`,
 * or null. Prefers the identical number over a trunk-0 spelling of it.
 */
export async function findExistingContact(
  accountId: string,
  phone: string
): Promise<ExistingContact | null> {
  const normalized = normalizePhone(phone);
  if (!normalized) return null;

  const candidates = await prisma.contact.findMany({
    where: { accountId, phone: { in: phoneLookupForms(normalized) } },
    select: { id: true, phone: true, name: true },
  });

  const matches = candidates.filter((c) => c.phone && phonesMatch(c.phone, normalized));
  return matches.find((c) => c.phone === normalized) ?? matches[0] ?? null;
}

/**
 * True when an existing contact is an *exact* normalized match for
 * `phone` (vs only a fuzzy trunk-variant match).
 */
export function isExactMatch(existing: ExistingContact, phone: string): boolean {
  return normalizeKey(existing.phone ?? '') === normalizeKey(phone);
}

/**
 * True for a unique-constraint violation. Used as the backstop when
 * the DB unique index rejects a racing insert that slipped past the
 * in-app check. Prisma surfaces this as error code `P2002`.
 */
export function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  return (error as { code?: string }).code === 'P2002';
}

/**
 * De-duplicate rows by normalized phone, keeping the first occurrence
 * of each. Rows with an empty normalized phone are dropped. Returns
 * the unique rows plus the count removed as in-file duplicates.
 */
export function dedupeByPhone<T extends { phone: string }>(
  rows: T[]
): { unique: T[]; duplicates: number } {
  const seen = new Set<string>();
  const unique: T[] = [];
  let duplicates = 0;

  for (const row of rows) {
    const key = normalizeKey(row.phone);
    if (!key) {
      duplicates++;
      continue;
    }
    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);
    unique.push(row);
  }

  return { unique, duplicates };
}
