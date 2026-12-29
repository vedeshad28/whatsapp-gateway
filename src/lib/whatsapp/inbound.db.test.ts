// Runs against a real, disposable Postgres, because these guarantees (nothing
// lost, nothing twice, never the wrong customer) are made by the database.
//
//   TEST_DATABASE_URL=postgresql://.../something_check npx vitest run inbound.db
//
// Skipped without TEST_DATABASE_URL. The database must already be migrated,
// and its name must end in _check or _test, because every table is emptied.

import { createHmac } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const url = process.env.TEST_DATABASE_URL;
if (url && !/_(check|test)$/.test(new URL(url).pathname)) throw new Error('TEST_DATABASE_URL must end in _check or _test');

const h = vi.hoisted(() => ({ automations: vi.fn<(input: { triggerType: string }) => Promise<void>>(async () => {}) }));
vi.mock('@/lib/webhooks/ssrf', () => ({ isDeliverableUrl: async () => true }));
vi.mock('@/lib/whatsapp/automations/engine', () => ({ runAutomationsForTrigger: h.automations }));

const A = 'acc';
const HOOK = 'https://parlomate.test/hook';

describe.skipIf(!url)('incoming messages, end to end on Postgres', () => {
  let db: PrismaClient;
  let inbound: typeof import('./inbound');
  let deliver: typeof import('@/lib/webhooks/deliver');
  let media: typeof import('./media-store');
  let send: typeof import('./send-message');
  let resolve: typeof import('./resolve-conversation');

  /** Answers for our receiver, in order; then 200. */
  let hookAnswers: Array<number | Error> = [];
  let hookCalls: Array<{ body: string; signature: string }> = [];
  let metaSends: Array<Record<string, unknown>> = [];
  let metaFileGone = false;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    ({ prisma: db } = await import('@/lib/db'));
    inbound = await import('./inbound');
    deliver = await import('@/lib/webhooks/deliver');
    media = await import('./media-store');
    send = await import('./send-message');
    resolve = await import('./resolve-conversation');
  });
  afterAll(() => db?.$disconnect());

  beforeEach(async () => {
    hookAnswers = [];
    hookCalls = [];
    metaSends = [];
    metaFileGone = false;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (target: string, init?: RequestInit) => {
        if (target === HOOK) {
          const headers = init!.headers as Record<string, string>;
          hookCalls.push({ body: init!.body as string, signature: headers['X-Gateway-Signature'] });
          const answer = hookAnswers.shift() ?? 200;
          if (answer instanceof Error) throw answer;
          return new Response(null, { status: answer });
        }
        if (target.endsWith('/messages')) {
          metaSends.push(JSON.parse(init!.body as string));
          return Response.json({ messages: [{ id: `SENT${metaSends.length}` }] });
        }
        if (target === 'https://cdn.test/file') return new Response('photo-bytes', { headers: { 'content-type': 'image/jpeg' } });
        if (metaFileGone) return Response.json({ error: { message: 'gone' } }, { status: 404 });
        return Response.json({ url: 'https://cdn.test/file', mime_type: 'image/jpeg', file_size: '11' });
      })
    );

    const { encrypt } = await import('./encryption');
    await db.$executeRawUnsafe('TRUNCATE clients, inbound_events CASCADE');
    await db.client.create({ data: { id: 'c', name: 'test' } });
    await db.account.create({ data: { id: A, clientId: 'c' } });
    await db.accountWallet.create({ data: { accountId: A, balance: 100 } });
    await db.whatsappConfig.create({
      data: { accountId: A, phoneNumberId: 'PN', wabaId: 'WABA', displayPhoneNumber: '+91 11111 11111', accessToken: encrypt('token') },
    });
    await db.webhookEndpoint.create({
      data: { id: 'ep', accountId: A, url: HOOK, secret: encrypt('hook-secret'), events: ['message.received', 'message.status_updated'] },
    });
  });

  // ---- helpers ----
  const change = (value: object, field = 'messages') => ({
    entry: [{ id: 'WABA', changes: [{ field, value: { metadata: { phone_number_id: 'PN' }, ...value } }] }],
  });
  const text = (id: string, from: object, body = 'Hi', timestamp = '1766990000') =>
    ({ id, timestamp, type: 'text', text: { body }, ...from });
  const receive = async (body: object) => {
    const ids = await inbound.saveIncoming(body);
    await inbound.processIncoming(ids);
    await settle();
    return ids;
  };
  /** Deliveries and downloads started in the background. */
  const settle = async () => {
    for (let i = 0; i < 100; i++) {
      const busy =
        (await db.webhookDelivery.count({ where: { status: 'processing' } })) +
        (await db.mediaFile.count({ where: { status: 'processing' } }));
      const fresh =
        (await db.webhookDelivery.count({ where: { status: 'pending', attempts: 0 } })) +
        (await db.mediaFile.count({ where: { status: 'pending', attempts: 0 } }));
      if (busy + fresh === 0) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('background work did not settle');
  };
  const dueNow = (table: 'inboundEvent' | 'webhookDelivery' | 'mediaFile') =>
    (db[table] as typeof db.inboundEvent).updateMany({ where: { status: 'pending' }, data: { nextAttemptAt: new Date(0) } });
  const sendText = async (to: string) => {
    const { conversationId } = await resolve.resolveConversationByPhone(A, to);
    return sendTo(conversationId);
  };
  const sendTo = (conversationId: string) =>
    send.sendMessageToConversation(A, { conversationId, messageType: 'text', contentText: 'Your bill' } as never);

  // ---- bug 1 ----
  it('never sends one customer’s bill to another whose number ends the same', async () => {
    await sendText('+919845123456');
    await sendText('+917345123456');
    expect(metaSends.map((s) => s.to)).toEqual(['919845123456', '917345123456']);
    expect(await db.contact.count()).toBe(2);
  });

  it('keeps one chat for a customer saved without the country code', async () => {
    await sendText('98451 23456');
    await sendText('+919845123456');
    await receive(change({ messages: [text('W1', { from: '919845123456' })] }));
    expect(metaSends.map((s) => s.to)).toEqual(['919845123456', '919845123456']);
    expect(await db.contact.count()).toBe(1);
    expect(await db.message.count()).toBe(3);
  });

  // ---- bug 2 ----
  it('keeps customers without a visible number apart, and can answer them', async () => {
    const from = (n: number) => ({ from_user_id: `IN.${n}` });
    await receive(change({ contacts: [{ profile: { name: 'Asha' }, user_id: 'IN.1' }], messages: [text('W1', from(1))] }));
    await receive(change({ contacts: [{ profile: { username: 'ravi' }, user_id: 'IN.2' }], messages: [text('W2', from(2))] }));
    await receive(change({ messages: [text('W3', from(3))] }));

    const contacts = await db.contact.findMany({ orderBy: { waUserId: 'asc' }, include: { conversations: true } });
    expect(contacts.map((c) => [c.waUserId, c.phone, c.name])).toEqual([
      ['IN.1', null, 'Asha'],
      ['IN.2', null, '@ravi'],
      ['IN.3', null, null],
    ]);
    expect(await db.message.count()).toBe(3);

    await sendTo(contacts[0].conversations[0].id);
    expect(metaSends[0]).toMatchObject({ recipient: 'IN.1' });
    expect(metaSends[0]).not.toHaveProperty('to');
  });

  it('joins both halves of a customer once Meta shows their number', async () => {
    await receive(change({ messages: [text('W1', { from_user_id: 'IN.1' }, 'Older')] }));
    await sendText('+919845123456');
    await receive(change({ messages: [text('W2', { from: '919845123456', from_user_id: 'IN.1' }, 'Newer')] }));

    const [contact, ...others] = await db.contact.findMany({ include: { conversations: { include: { messages: true } } } });
    expect(others).toEqual([]);
    expect(contact).toMatchObject({ phone: '919845123456', waUserId: 'IN.1' });
    expect(contact.conversations).toHaveLength(1);
    expect(contact.conversations[0].messages).toHaveLength(3);
  });

  it('learns the user id from a delivery update, and recognises the customer by it later', async () => {
    const sent = await sendText('+919845123456');
    await receive(change({ statuses: [{ id: sent.whatsappMessageId, status: 'delivered', recipient_user_id: 'IN.1' }] }));
    await receive(change({ messages: [text('W1', { from_user_id: 'IN.1' })] }));
    expect(await db.contact.findMany({ select: { phone: true, waUserId: true } })).toEqual([
      { phone: '919845123456', waUserId: 'IN.1' },
    ]);
  });

  it('follows a customer to a new number and forgets the old one', async () => {
    await receive(change({ messages: [text('W1', { from: '919845123456', from_user_id: 'IN.1' })] }));
    await receive(
      change({
        messages: [
          { id: 'S1', timestamp: '1766990001', type: 'system', from: '919845123456',
            system: { type: 'user_changed_number', wa_id: '919000000001', user_id: 'IN.9', previous_user_id: 'IN.1' } },
        ],
      })
    );
    expect(await db.contact.findMany({ select: { phone: true, waUserId: true } })).toEqual([
      { phone: '919000000001', waUserId: 'IN.9' },
    ]);
    expect((await db.conversation.findFirstOrThrow()).unreadCount).toBe(1);
  });

  // ---- bug 3 ----
  it('tries again after a failure instead of losing the message', async () => {
    await db.$executeRawUnsafe('ALTER TABLE messages RENAME TO messages_away');
    let id: string;
    try {
      [id] = await receive(change({ messages: [text('W1', { from: '919845123456' })] }));
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE messages_away RENAME TO messages');
    }
    expect(await db.inboundEvent.findUnique({ where: { id: id! } })).toMatchObject({ status: 'pending', attempts: 1 });

    expect(await inbound.processIncoming()).toBe(0); // not due yet
    await dueNow('inboundEvent');
    expect(await inbound.processIncoming()).toBe(1);
    expect(await db.message.count({ where: { messageId: 'W1' } })).toBe(1);
    await settle();
  });

  it('picks up work that a restart interrupted', async () => {
    const [id] = await inbound.saveIncoming(change({ messages: [text('W1', { from: '919845123456' })] }));
    await db.inboundEvent.update({ where: { id }, data: { status: 'processing', attempts: 1, lockedAt: new Date() } });
    expect(await inbound.processIncoming()).toBe(0); // another process may still be on it
    await db.inboundEvent.update({ where: { id }, data: { lockedAt: new Date(Date.now() - 11 * 60_000) } });
    expect(await inbound.processIncoming()).toBe(1);
    expect(await db.message.count()).toBe(1);
    await settle();
  });

  it('saves the good messages of a call even when one is bad', async () => {
    const [id] = await receive(change({ messages: [text('W0', {}), text('W1', { from: '919845123456' })] }));
    expect(await db.message.count()).toBe(1);
    expect((await db.inboundEvent.findUniqueOrThrow({ where: { id } })).status).toBe('pending');
  });

  // ---- bug 5 ----
  it('saves a repeated message once and lets bots answer once, even in parallel', async () => {
    const body = change({ messages: [text('W1', { from: '919845123456' })] });
    const ids = (await Promise.all([1, 2, 3, 4, 5].map(() => inbound.saveIncoming(body)))).flat();
    await Promise.all(ids.map((id) => inbound.processIncoming([id])));
    await dueNow('inboundEvent');
    await inbound.processIncoming();
    await settle();

    expect(await db.contact.count()).toBe(1);
    expect(await db.message.count()).toBe(1);
    expect((await db.conversation.findFirstOrThrow()).unreadCount).toBe(1);
    expect(h.automations.mock.calls.filter(([c]) => c.triggerType === 'new_message_received')).toHaveLength(1);
    expect(hookCalls).toHaveLength(1);
    expect(await db.inboundEvent.count({ where: { status: 'done' } })).toBe(5);
  });

  // ---- bug 4 ----
  it('repeats an update to Parlomate until it arrives, with the same id and a fresh signature', async () => {
    hookAnswers = [new Error('connection refused'), 503];
    await receive(change({ messages: [text('W1', { from: '919845123456' })] }));
    expect(await db.webhookDelivery.findFirst()).toMatchObject({ status: 'pending', attempts: 1, lastError: 'connection refused' });

    expect(await deliver.deliverWebhooks()).toBe(0); // waits first
    await dueNow('webhookDelivery');
    await deliver.deliverWebhooks();
    await new Promise((r) => setTimeout(r, 1100)); // a new second gives a new signature
    await dueNow('webhookDelivery');
    await deliver.deliverWebhooks();

    expect(await db.webhookDelivery.findFirst()).toMatchObject({ status: 'delivered', attempts: 3 });
    expect(new Set(hookCalls.map((c) => c.body)).size).toBe(1);
    const last = hookCalls[2];
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]+)$/.exec(last.signature)!;
    expect(v1).toBe(createHmac('sha256', 'hook-secret').update(`${t}.${last.body}`).digest('hex'));
    expect(last.signature).not.toBe(hookCalls[0].signature);
    expect(await db.webhookEndpoint.findFirst()).toMatchObject({ failureCount: 0, failingSince: null, isActive: true });
  });

  it('keeps the link on through a burst of failures, and drops it only after a dead week', async () => {
    const fail = async () => {
      hookAnswers = [500];
      await db.webhookDelivery.create({ data: { endpointId: 'ep', event: 'message.received', payload: '{}' } });
      await deliver.deliverWebhooks();
    };
    await db.webhookEndpoint.updateMany({ data: { failureCount: 200, failingSince: new Date() } });
    await fail();
    expect((await db.webhookEndpoint.findFirstOrThrow()).isActive).toBe(true);

    await db.webhookEndpoint.updateMany({ data: { failingSince: new Date(Date.now() - 8 * 86_400_000) } });
    await fail();
    expect((await db.webhookEndpoint.findFirstOrThrow()).isActive).toBe(false);
  });

  // ---- bug 6 and 10 ----
  it('keeps our own copy of a photo after Meta deletes it', async () => {
    const photo = { id: 'W1', timestamp: '1766990000', type: 'image', from: '919845123456', image: { id: '777', mime_type: 'image/jpeg' } };
    await receive(change({ messages: [photo] }));
    expect(await db.message.findFirst()).toMatchObject({ contentType: 'image', mediaUrl: '/api/whatsapp/media/777' });

    metaFileGone = true;
    const res = await media.mediaResponse(A, '777');
    expect(await res.text()).toBe('photo-bytes');
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    expect(res.headers.get('cache-control')).toContain('private');
  });

  it('never shows a customer’s HTML file as a page of ours', async () => {
    await db.mediaFile.create({
      data: { accountId: A, mediaId: '5', mimeType: 'text/html', filename: 'é.html', status: 'stored', data: Buffer.from('<script>') },
    });
    const res = await media.mediaResponse(A, '5');
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''%C3%A9.html");
  });

  it('keeps photos sent from the salon’s phone, live and from history', async () => {
    const image = { type: 'image', timestamp: '1766990000', image: { id: '1', mime_type: 'image/jpeg' } };
    await receive(change({ message_echoes: [{ id: 'E1', from: '9111', to: '919845123456', ...image }] }, 'smb_message_echoes'));
    expect(await db.message.findFirst()).toMatchObject({ senderType: 'agent', contentType: 'image', mediaUrl: '/api/whatsapp/media/1' });

    const thread = { id: '919845123456', messages: [{ id: 'H1', from: '9111', to: '919845123456', timestamp: '1766000000', type: 'image' }] };
    await receive(change({ history: [{ threads: [thread] }] }, 'history'));
    expect(await db.message.findFirst({ where: { messageId: 'H1' } })).toMatchObject({ contentType: 'text', contentText: '[image]' });
    await receive(
      change({ message_echoes: [{ id: 'H1', from: '9111', to: '919845123456', ...image, image: { id: '2', caption: 'Nails' } }] }, 'history')
    );
    expect(await db.message.findFirst({ where: { messageId: 'H1' } })).toMatchObject({
      contentType: 'image', contentText: 'Nails', mediaUrl: '/api/whatsapp/media/2',
    });
    expect(await db.message.count()).toBe(2);
    expect((await db.conversation.findFirstOrThrow()).unreadCount).toBe(0);
    expect(hookCalls).toHaveLength(0);
  });

  it('files history of a customer without a number under the right side', async () => {
    const messages = [
      { ...text('H1', { from_user_id: 'IN.1' }, 'Open today?') },
      { ...text('H2', { from: '9111', to_user_id: 'IN.1' }, 'Yes') },
    ];
    await receive(change({ history: [{ threads: [{ context: { user_id: 'IN.1', username: 'ravi' }, messages }] }] }, 'history'));
    expect(await db.message.findMany({ orderBy: { messageId: 'asc' }, select: { senderType: true } })).toEqual([
      { senderType: 'customer' },
      { senderType: 'agent' },
    ]);
  });

  // ---- bug 7 ----
  it('does not let a late "sent" replace "read", nor report it to Parlomate', async () => {
    const { whatsappMessageId: id } = await sendText('+919845123456');
    for (const status of ['read', 'sent', 'delivered', 'read']) await receive(change({ statuses: [{ id, status }] }));
    expect((await db.message.findFirstOrThrow()).status).toBe('read');
    expect(hookCalls.map((c) => JSON.parse(c.body).data.status)).toEqual(['read']);
  });

  it('waits for our own message when its status arrives first', async () => {
    const [id] = await receive(change({ statuses: [{ id: 'SENT1', status: 'delivered' }] }));
    await sendText('+919845123456');
    await dueNow('inboundEvent');
    await inbound.processIncoming();
    await settle();
    expect((await db.message.findFirstOrThrow()).status).toBe('delivered');
    expect((await db.inboundEvent.findUniqueOrThrow({ where: { id } })).status).toBe('done');
  });

  // ---- bug 8 ----
  it('shows a reaction without marking the chat unread or waking a bot', async () => {
    const { whatsappMessageId, messageId } = await sendText('+919845123456');
    await receive(
      change({
        messages: [{ id: 'R1', timestamp: '1766990000', type: 'reaction', from: '919845123456', reaction: { message_id: whatsappMessageId, emoji: '❤️' } }],
      })
    );
    expect(await db.message.findFirst({ where: { messageId: 'R1' } })).toMatchObject({ contentText: 'Reacted ❤️', replyToMessageId: messageId });
    expect((await db.conversation.findFirstOrThrow()).unreadCount).toBe(0);
    expect(h.automations).not.toHaveBeenCalled();
  });

  it('applies edits and deletions to the original message', async () => {
    const from = { from: '919845123456' };
    await receive(change({ messages: [text('W1', from, 'At 4'), text('W2', from, 'My card number')] }));
    await receive(
      change({
        messages: [
          { id: 'X1', timestamp: '1766990009', type: 'edit', ...from, edit: { original_message_id: 'W1', message: { type: 'text', text: { body: 'At 5' } } } },
          { id: 'X2', timestamp: '1766990010', type: 'revoke', ...from, revoke: { original_message_id: 'W2' } },
        ],
      })
    );
    const messages = await db.message.findMany({ orderBy: { messageId: 'asc' }, select: { contentText: true } });
    expect(messages.map((m) => m.contentText)).toEqual(['At 5', 'This message was deleted']);
    expect((await db.conversation.findFirstOrThrow()).lastMessageText).toBe('This message was deleted');
  });

  // ---- bug 9 ----
  it('keeps the name the salon chose, and fills one in only when there is none', async () => {
    const hello = (id: string, from: string) =>
      change({ contacts: [{ profile: { name: 'Pri ✨' }, wa_id: from }], messages: [text(id, { from })] });
    await resolve.resolveConversationByPhone(A, '+919845123456', 'Priya Anna Nagar');
    await receive(hello('W1', '919845123456'));
    await resolve.resolveConversationByPhone(A, '+919000000001');
    await receive(hello('W2', '919000000001'));
    expect((await db.contact.findMany({ orderBy: { phone: 'desc' } })).map((c) => c.name)).toEqual(['Priya Anna Nagar', 'Pri ✨']);
  });
});
