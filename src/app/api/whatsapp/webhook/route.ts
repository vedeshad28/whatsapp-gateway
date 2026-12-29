// ============================================================
// Meta-facing inbound webhook. Public, HMAC-verified.
//
// GET  — Meta's subscribe-time verification handshake (hub.challenge).
// POST — everything Meta tells us: customers' messages, delivery status,
//        template reviews, phone app sync. The call is saved, answered, and
//        then processed (src/lib/whatsapp/inbound.ts). We answer 200 only
//        once it is saved; otherwise Meta sends it again.
// ============================================================

import { after, NextResponse } from 'next/server';
import { processIncoming, saveIncoming, type MetaWebhookBody } from '@/lib/whatsapp/inbound';
import { verifyMetaWebhookSignature } from '@/lib/whatsapp/webhook-signature';

export const maxDuration = 60;

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const mode = searchParams.get('hub.mode');
  const challenge = searchParams.get('hub.challenge');
  const verifyToken = searchParams.get('hub.verify_token');

  if (mode !== 'subscribe' || !challenge || !verifyToken) {
    return NextResponse.json({ error: 'Missing verification parameters' }, { status: 400 });
  }

  // A single Meta App serves every connected account, so the verify
  // token is checked against the platform-wide META_WEBHOOK_VERIFY_TOKEN
  // env var, not a per-account value.
  if (verifyToken !== process.env.META_WEBHOOK_VERIFY_TOKEN) {
    return NextResponse.json({ error: 'Verification token mismatch' }, { status: 403 });
  }

  return new Response(challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } });
}

export async function POST(request: Request) {
  const rawBody = await request.text();
  const signature = request.headers.get('x-hub-signature-256');

  if (!verifyMetaWebhookSignature(rawBody, signature)) {
    console.warn('[webhook] rejected request with invalid signature');
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
  }

  let body: MetaWebhookBody;
  try {
    // Postgres cannot store the NUL character, which would make the save
    // fail and Meta repeat the call for days.
    body = JSON.parse(rawBody, (_key, value) => (typeof value === 'string' ? value.replaceAll('\0', '') : value));
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  let ids: string[];
  try {
    ids = await saveIncoming(body);
  } catch (err) {
    console.error('[webhook] could not save the call, asking Meta to send it again:', err);
    return NextResponse.json({ error: 'Temporarily unavailable' }, { status: 500 });
  }

  if (ids.length > 0) after(() => processIncoming(ids));
  return NextResponse.json({ status: 'received' }, { status: 200 });
}
