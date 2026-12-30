import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  whatsappConfig: { findUnique: vi.fn() },
  messageTemplate: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
}));

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/whatsapp/encryption', () => ({ encrypt: (s: string) => s, decrypt: (s: string) => s }));

import { syncTemplates } from './template-manage';

const OLD = new Date('2026-01-01T00:00:00Z');

function row(id: string, name: string, status: string, lastSubmittedAt: Date | null = OLD) {
  return { id, name, language: 'en', status, lastSubmittedAt };
}

function metaReturns(names: string[], next?: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      json: async () => ({
        data: names.map((name) => ({ id: `m-${name}`, name, language: 'en', status: 'APPROVED', category: 'UTILITY' })),
        paging: { next },
      }),
    })),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.whatsappConfig.findUnique.mockResolvedValue({ wabaId: 'W2', accessToken: 'tok' });
  prismaMock.messageTemplate.findFirst.mockResolvedValue(null);
});
afterEach(() => vi.unstubAllGlobals());

describe('syncTemplates', () => {
  it('resets approvals that are not on the connected WhatsApp account', async () => {
    metaReturns(['booking_confirmed']);
    prismaMock.messageTemplate.findMany.mockResolvedValue([
      row('1', 'invoice_ready_v3', 'APPROVED'),
      row('2', 'booking_confirmed', 'APPROVED'),
      row('3', 'booking_otp', 'DRAFT'),
    ]);

    const result = await syncTemplates('acc1');

    expect(result.reset).toBe(1);
    expect(prismaMock.messageTemplate.updateMany).toHaveBeenCalledWith({
      where: { accountId: 'acc1', id: { in: ['1'] } },
      data: expect.objectContaining({ status: 'DRAFT', metaTemplateId: null }),
    });
  });

  it('clears the error of a second submit once Meta lists the template', async () => {
    metaReturns(['booking_confirmed']);
    prismaMock.messageTemplate.findMany.mockResolvedValue([]);
    prismaMock.messageTemplate.findFirst.mockResolvedValue({ id: '1', status: 'PENDING', submissionError: 'x — subcode 2388024' });

    await syncTemplates('acc1');

    expect(prismaMock.messageTemplate.update.mock.calls[0]?.[0].data).toMatchObject({ status: 'APPROVED', submissionError: null });
  });

  it('keeps the error of a failed edit, which Meta\'s list says nothing about', async () => {
    metaReturns(['booking_confirmed']);
    prismaMock.messageTemplate.findMany.mockResolvedValue([]);
    prismaMock.messageTemplate.findFirst.mockResolvedValue({ id: '1', status: 'APPROVED', submissionError: 'Edit refused' });

    await syncTemplates('acc1');

    expect(prismaMock.messageTemplate.update.mock.calls[0]?.[0].data).not.toHaveProperty('submissionError');
  });

  it('leaves a template submitted moments ago alone', async () => {
    metaReturns([]);
    prismaMock.messageTemplate.findMany.mockResolvedValue([row('1', 'invoice_ready_v3', 'PENDING', new Date())]);

    expect((await syncTemplates('acc1')).reset).toBe(0);
    expect(prismaMock.messageTemplate.updateMany).not.toHaveBeenCalled();
  });

  it('resets nothing when Meta\'s list was cut short', async () => {
    metaReturns(['a'], 'https://graph.facebook.com/next');
    prismaMock.messageTemplate.findMany.mockResolvedValue([row('1', 'invoice_ready_v3', 'APPROVED')]);

    expect(await syncTemplates('acc1')).toMatchObject({ truncated: true, reset: 0 });
  });
});
