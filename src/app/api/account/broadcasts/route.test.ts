import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  account: vi.fn(),
  dispatch: vi.fn(async () => {}),
  create: vi.fn(async ({ data }: { data: { totalRecipients: number } }) => ({ id: 'b1', ...data })),
}));

vi.mock('@/lib/db', () => ({
  prisma: {
    account: { findUnique: h.account },
    messageTemplate: { findUnique: async () => ({ id: 't1', accountId: 'acc1', status: 'APPROVED' }) },
    contact: { findMany: async () => [{ id: 'ct1' }, { id: 'ct2' }, { id: 'ct3' }] },
    broadcast: { create: h.create },
  },
}));
vi.mock('@/lib/auth/session-context', async (original) => ({
  ...(await original<object>()),
  requireSession: async () => ({ userId: 'u1' }),
  requireWorkspaceMembership: () => ({ role: 'owner', linkedAccountId: 'acc1' }),
}));
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<object>()),
  checkRateLimit: () => ({ success: true }),
}));
vi.mock('@/lib/whatsapp/broadcast-send', () => ({ dispatchBroadcast: h.dispatch }));

import { POST } from './route';

const launch = () =>
  POST(
    new Request('http://gateway/api/account/broadcasts', {
      method: 'POST',
      body: JSON.stringify({ workspace_id: 'w1', name: 'Diwali', template_id: 't1' }),
    })
  );

describe('POST /api/account/broadcasts credits, for 3 recipients', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['2 credits', { balance: 2 }],
    ['no wallet', null],
  ])('refuses a charged account with %s', async (_what, wallet) => {
    h.account.mockResolvedValue({ chargesCredits: true, wallet });
    const res = await launch();
    expect(res.status).toBe(402);
    expect((await res.json()).error).toContain(`balance: ${wallet?.balance ?? 0}`);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ['a charged account with 3 credits', { chargesCredits: true, wallet: { balance: 3 } }],
    ['a free account with 0 credits', { chargesCredits: false, wallet: { balance: 0 } }],
    ['a free account with no wallet', { chargesCredits: false, wallet: null }],
  ])('launches for %s', async (_what, account) => {
    h.account.mockResolvedValue(account);
    expect((await launch()).status).toBe(201);
    expect(h.dispatch).toHaveBeenCalledWith('b1');
  });
});
