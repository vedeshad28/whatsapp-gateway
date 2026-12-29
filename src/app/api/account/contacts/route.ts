// ============================================================
// GET  /api/account/contacts?workspace_id=<id>            — list, newest first
// POST /api/account/contacts { workspace_id, phone, name } — create
//
// Session-gated, scoped to the workspace's own Account (see
// src/lib/auth/workspace-account.ts) — the SAME `Contact` rows the
// gateway's /api/v1/messages auto-creates when salon-saas (or, here,
// a dashboard user) sends to a new phone number. One shared table,
// two front doors.
// ============================================================

import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import {
  requireSession,
  requireWorkspaceMembership,
  toSessionErrorResponse,
} from '@/lib/auth/session-context';
import { resolveWorkspaceAccountId } from '@/lib/auth/workspace-account';
import { findExistingContact } from '@/lib/contacts/dedupe';
import { isValidE164, withCountryCode } from '@/lib/whatsapp/phone-utils';

export async function GET(request: Request) {
  try {
    const ctx = await requireSession();
    const url = new URL(request.url);
    const workspaceId = url.searchParams.get('workspace_id');
    const tagId = url.searchParams.get('tag_id');
    if (!workspaceId) {
      return NextResponse.json({ error: "'workspace_id' query param is required" }, { status: 400 });
    }
    const membership = requireWorkspaceMembership(ctx, workspaceId);
    const accountId = await resolveWorkspaceAccountId(membership);
    if (!accountId) {
      return NextResponse.json({ data: [] });
    }

    const contacts = await prisma.contact.findMany({
      where: { accountId, ...(tagId ? { tags: { some: { tagId } } } : {}) },
      include: { tags: { include: { tag: true } } },
      orderBy: { createdAt: 'desc' },
    });

    return NextResponse.json({
      data: contacts.map((c) => ({
        id: c.id,
        name: c.name,
        phone: c.phone,
        username: c.waUsername,
        created_at: c.createdAt,
        tags: c.tags.map((ct) => ({ id: ct.tag.id, name: ct.tag.name, color: ct.tag.color })),
      })),
    });
  } catch (err) {
    return toSessionErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireSession();
    const body = (await request.json().catch(() => null)) as
      | { workspace_id?: unknown; phone?: unknown; name?: unknown }
      | null;

    if (typeof body?.workspace_id !== 'string' || typeof body.phone !== 'string' || !body.phone.trim()) {
      return NextResponse.json(
        { error: "'workspace_id' and a non-empty 'phone' are required" },
        { status: 400 }
      );
    }
    const membership = requireWorkspaceMembership(ctx, body.workspace_id);
    const accountId = await resolveWorkspaceAccountId(membership);
    if (!accountId) {
      return NextResponse.json(
        { error: 'Connect a WhatsApp number first (Settings → WhatsApp)' },
        { status: 400 }
      );
    }

    const config = await prisma.whatsappConfig.findUnique({
      where: { accountId },
      select: { displayPhoneNumber: true },
    });
    const phone = withCountryCode(body.phone, config?.displayPhoneNumber);
    // Still ten digits without a + is a number missing its country code. Saving it
    // would message whoever owns that number in another country.
    if (!isValidE164(phone) || (!body.phone.trim().startsWith('+') && phone.length <= 10)) {
      return NextResponse.json(
        { error: 'Enter the full number with its country code, for example +91 98765 43210' },
        { status: 400 }
      );
    }
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : null;

    const existing = await findExistingContact(accountId, phone);
    const contact = await prisma.contact.upsert({
      where: existing ? { id: existing.id } : { accountId_phone: { accountId, phone } },
      create: { accountId, phone, name },
      update: name ? { name } : {},
    });

    return NextResponse.json(
      { data: { id: contact.id, name: contact.name, phone: contact.phone } },
      { status: 201 }
    );
  } catch (err) {
    return toSessionErrorResponse(err);
  }
}
