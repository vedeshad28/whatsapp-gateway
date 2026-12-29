// ============================================================
// GET /api/account/media/{mediaId}?workspace_id=<id>
//
// Session-gated counterpart to /api/whatsapp/media/{mediaId} (which is
// API-key gated, for salon-saas-style consumers). Same file, just
// resolved via workspace membership instead of an API key, so the Inbox UI's <img>/<video>/<audio> tags can load it
// straight from the browser session.
// ============================================================

import { NextResponse } from 'next/server';
import {
  requireSession,
  requireWorkspaceMembership,
  toSessionErrorResponse,
} from '@/lib/auth/session-context';
import { resolveWorkspaceAccountId } from '@/lib/auth/workspace-account';
import { mediaResponse } from '@/lib/whatsapp/media-store';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ mediaId: string }> }
) {
  try {
    const ctx = await requireSession();
    const workspaceId = new URL(request.url).searchParams.get('workspace_id');
    if (!workspaceId) {
      return NextResponse.json({ error: "'workspace_id' query param is required" }, { status: 400 });
    }
    const membership = requireWorkspaceMembership(ctx, workspaceId);
    const accountId = await resolveWorkspaceAccountId(membership);
    if (!accountId) {
      return NextResponse.json({ error: 'No WhatsApp account connected' }, { status: 404 });
    }
    const { mediaId } = await params;
    if (!mediaId) {
      return NextResponse.json({ error: 'Media ID is required' }, { status: 400 });
    }

    return await mediaResponse(accountId, mediaId);
  } catch (err) {
    return toSessionErrorResponse(err);
  }
}
