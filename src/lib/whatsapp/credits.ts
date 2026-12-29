import { prisma } from '@/lib/db';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether a new account pays credits per message. A tenant UUID as external_ref
 * means a salon's own number, which the salon pays Meta for directly. Anything
 * else, such as the shared number, is charged. The migration that added
 * `charges_credits` applied the same rule to the accounts that existed then.
 */
export function chargesCreditsByDefault(externalRef: string | null): boolean {
  return externalRef === null || !UUID.test(externalRef);
}

export interface AccountCredits {
  /** False: sending is free, and the wallet (which may not exist) is left alone. */
  charges: boolean;
  balance: number;
}

export async function getAccountCredits(accountId: string): Promise<AccountCredits> {
  const account = await prisma.account.findUnique({
    where: { id: accountId },
    select: { chargesCredits: true, wallet: { select: { balance: true } } },
  });
  return { charges: account?.chargesCredits ?? true, balance: account?.wallet?.balance ?? 0 };
}

export function canAfford(credits: AccountCredits, messages: number): boolean {
  return !credits.charges || credits.balance >= messages;
}
