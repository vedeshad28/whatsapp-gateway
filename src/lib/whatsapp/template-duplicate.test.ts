import { beforeEach, describe, expect, it, vi } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  whatsappConfig: { findUnique: vi.fn() },
  messageTemplate: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), upsert: vi.fn() },
}));
const submitMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/whatsapp/encryption', () => ({ encrypt: (s: string) => s, decrypt: (s: string) => s }));
vi.mock('@/lib/whatsapp/meta-api', () => ({
  submitMessageTemplate: submitMock,
  editMessageTemplate: vi.fn(),
  deleteMessageTemplate: vi.fn(),
}));

import { provisionBookingTemplates } from './booking-templates';
import { submitAuthenticationTemplate, submitTemplate } from './template-manage';

const DUPLICATE = 'Invalid parameter — Content in this language already exists — subcode 2388024';
const payload = { name: 'visit_note', category: 'Utility' as const, language: 'en', body_text: 'Your visit is booked.' };

function savedAs() {
  return prismaMock.messageTemplate.upsert.mock.calls[0]?.[0];
}

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.whatsappConfig.findUnique.mockResolvedValue({ wabaId: 'W1', accessToken: 'tok' });
  prismaMock.messageTemplate.findMany.mockResolvedValue([]);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ data: [] }) })));
});

describe('a template sent twice', () => {
  it('keeps the saved record of the first one', async () => {
    submitMock.mockRejectedValue(new Error(DUPLICATE));

    await expect(submitTemplate('acc1', payload)).rejects.toThrow('already exists');

    expect(savedAs().update).toEqual({});
    expect(savedAs().create).toMatchObject({ status: 'DRAFT', submissionError: DUPLICATE });
  });

  it('does the same for the verification code', async () => {
    submitMock.mockRejectedValue(new Error(DUPLICATE));

    await expect(
      submitAuthenticationTemplate('acc1', { name: 'booking_otp', language: 'en', expiryMinutes: 5 }),
    ).rejects.toThrow('already exists');

    expect(savedAs().update).toEqual({});
  });

  it('still records any other refusal', async () => {
    submitMock.mockRejectedValue(new Error('Invalid parameter — subcode 2388185'));

    await expect(submitTemplate('acc1', payload)).rejects.toThrow('2388185');

    expect(savedAs().update).toMatchObject({ status: 'DRAFT', metaTemplateId: null });
  });

  it('is not reported as a failure by the automatic setup after connecting', async () => {
    submitMock.mockRejectedValue(new Error(DUPLICATE));

    const statuses = await provisionBookingTemplates('acc1');

    expect(statuses.every((s) => s.error === null)).toBe(true);
  });
});
