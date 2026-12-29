import { afterEach, describe, expect, it, vi } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  account: { findUnique: async () => ({ chargesCredits: true, wallet: { balance: 10 } }) },
  conversation: { findFirst: vi.fn() },
  whatsappConfig: { findUnique: vi.fn() },
  messageTemplate: { findFirst: vi.fn() },
}));

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: async () => ({ clientId: 'c1' }),
  requireAccountAccess: async () => ({ id: 'acc1' }),
}));
vi.mock('@/lib/whatsapp/encryption', () => ({
  encrypt: (s: string) => s,
  decrypt: (s: string) => s,
  isLegacyFormat: () => false,
}));
vi.mock('@/lib/whatsapp/resolve-conversation', () => ({
  resolveConversationByPhone: async () => ({ conversationId: 'conv1', contactId: 'ct1', contactCreated: false }),
}));

import { POST } from './route';

function send() {
  return POST(
    new Request('http://gateway/api/v1/messages', {
      method: 'POST',
      body: JSON.stringify({
        account_id: 'acc1',
        to: '+919876543210',
        type: 'template',
        template: { name: 'invoice_ready_v3', language: 'en' },
      }),
    }),
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('POST /api/v1/messages failures', () => {
  it("passes on Meta's error number", async () => {
    prismaMock.conversation.findFirst.mockResolvedValue({ id: 'conv1', contact: { id: 'ct1', phone: '+919876543210' } });
    prismaMock.whatsappConfig.findUnique.mockResolvedValue({ id: 'w1', phoneNumberId: 'PN1', accessToken: 'tok' });
    prismaMock.messageTemplate.findFirst.mockResolvedValue(null);
    vi.stubGlobal('fetch', async () =>
      Response.json({ error: { message: '(#132001) Template name does not exist', code: 132001 } }, { status: 404 }),
    );

    const res = await send();

    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatchObject({ code: 'meta_error', meta_code: 132001 });
  });

  it('names a phone number that cannot be used', async () => {
    prismaMock.conversation.findFirst.mockResolvedValue({ id: 'conv1', contact: { id: 'ct1', phone: '12' } });

    const res = await send();

    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('invalid_phone');
  });
});
