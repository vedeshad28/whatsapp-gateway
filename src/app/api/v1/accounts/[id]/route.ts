// ============================================================
// PATCH /api/v1/accounts/{id} { charges_credits: boolean }
//
// Turns credits on or off for one account. Off is for a salon's own
// number: sending then needs no credits and leaves the wallet alone.
//
// Auth: API key with the `accounts:manage` scope, from the client that
// owns the account. The dashboard login of a salon belongs to another
// client, so a key made there gets a 404.
// ============================================================

import { prisma } from '@/lib/db';
import { requireAccountAccess, requireApiKey } from '@/lib/auth/api-context';
import { badRequest, ok, toApiErrorResponse } from '@/lib/api/v1/respond';

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireApiKey(request, 'accounts:manage');
    const { id } = await params;
    await requireAccountAccess(ctx, id);

    const body = (await request.json().catch(() => null)) as { charges_credits?: unknown } | null;
    if (typeof body?.charges_credits !== 'boolean') {
      throw badRequest("'charges_credits' must be true or false");
    }

    const account = await prisma.account.update({
      where: { id },
      data: { chargesCredits: body.charges_credits },
    });

    return ok({
      account_id: account.id,
      external_ref: account.externalRef,
      label: account.label,
      charges_credits: account.chargesCredits,
    });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
