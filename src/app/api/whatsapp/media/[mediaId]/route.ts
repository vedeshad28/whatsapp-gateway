// ============================================================
// GET /api/whatsapp/media/{mediaId}?account_id=<uuid>
//
// Serves a customer's photo or file from our own copy, or from Meta (with
// the account's stored token) while that copy is not ready yet.
// Auth: API key with `messages:read`.
// ============================================================

import { requireApiKey, requireAccountAccess } from '@/lib/auth/api-context';
import { fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { mediaResponse } from '@/lib/whatsapp/media-store';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ mediaId: string }> }
) {
  try {
    const ctx = await requireApiKey(request, 'messages:read');
    const { mediaId } = await params;
    if (!mediaId) return fail('bad_request', 'Media ID is required', 400);

    const accountId = new URL(request.url).searchParams.get('account_id') ?? '';
    if (!accountId) return fail('bad_request', "'account_id' query param is required", 400);
    const account = await requireAccountAccess(ctx, accountId);

    return await mediaResponse(account.id, mediaId);
  } catch (error) {
    return toApiErrorResponse(error);
  }
}
