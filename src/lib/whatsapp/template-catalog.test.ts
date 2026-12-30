import { beforeEach, describe, expect, it, vi } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  messageTemplate: { findMany: vi.fn() },
}));
const manageMock = vi.hoisted(() => {
  class TemplateManageError extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly status: number,
    ) {
      super(message);
    }
  }
  return {
    TemplateManageError,
    isDryRun: vi.fn(() => false),
    submitTemplate: vi.fn(),
    submitAuthenticationTemplate: vi.fn(),
    syncTemplates: vi.fn(),
  };
});

vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/whatsapp/template-manage', () => manageMock);

import {
  buildDailySummaryTemplate,
  buildInvoiceTemplate,
  CATALOG_TEMPLATE_NAMES,
  DAILY_SUMMARY_TEMPLATE,
  getCatalogStatuses,
  INVOICE_TEMPLATE,
  submitCatalogTemplates,
} from './template-catalog';

const DUPLICATE =
  'Invalid parameter — Content in this language already exists — There is already English content for this template. — subcode 2388024';

function stored(rows: Array<{ name: string; status?: string | null; submissionError?: string | null }>) {
  prismaMock.messageTemplate.findMany.mockResolvedValue(
    rows.map((r) => ({ status: null, submissionError: null, rejectionReason: null, ...r })),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('GATEWAY_PUBLIC_BASE_URL', 'https://gw.example.com/');
  manageMock.isDryRun.mockReturnValue(false);
  manageMock.submitTemplate.mockResolvedValue({});
  manageMock.submitAuthenticationTemplate.mockResolvedValue({});
  manageMock.syncTemplates.mockResolvedValue(undefined);
  stored([]);
});

describe('catalog', () => {
  it('lists the invoice, booking and verification templates', () => {
    expect(CATALOG_TEMPLATE_NAMES).toContain(INVOICE_TEMPLATE);
    expect(CATALOG_TEMPLATE_NAMES).toContain('booking_confirmed');
    expect(CATALOG_TEMPLATE_NAMES).toContain('salon_new_booking');
    expect(CATALOG_TEMPLATE_NAMES).toContain('booking_otp');
    expect(new Set(CATALOG_TEMPLATE_NAMES).size).toBe(CATALOG_TEMPLATE_NAMES.length);
  });

  it('builds the invoice template with a document header and six body variables', () => {
    const t = buildInvoiceTemplate('https://gw.example.com/');
    expect(t).toMatchObject({ name: 'invoice_ready_v3', category: 'Utility', language: 'en', header_type: 'document' });
    expect(t.header_media_url).toBe('https://gw.example.com/sample-invoice.pdf');
    expect(t.body_text.match(/\{\{\d\}\}/g)).toHaveLength(6);
    expect(t.sample_values?.body).toHaveLength(6);
  });

  it('groups templates and reports missing ones', async () => {
    stored([{ name: 'booking_confirmed', status: 'approved' }]);

    const statuses = await getCatalogStatuses('acc1');
    const byName = new Map(statuses.map((s) => [s.name, s]));

    expect(byName.get('booking_confirmed')).toMatchObject({ group: 'booking_customer', status: 'APPROVED' });
    expect(byName.get('salon_new_booking')).toMatchObject({ group: 'booking_salon', status: 'MISSING' });
    expect(byName.get(INVOICE_TEMPLATE)).toMatchObject({ group: 'invoice', status: 'MISSING' });
    expect(byName.get('booking_otp')).toMatchObject({ group: 'verification', status: 'MISSING' });
  });

  it('rewrites Meta\'s permission error into plain words', async () => {
    stored([
      {
        name: 'booking_otp',
        status: 'DRAFT',
        submissionError: 'Application does not have permission for this action — subcode 2388185',
      },
    ]);

    const otp = (await getCatalogStatuses('acc1')).find((s) => s.name === 'booking_otp');

    expect(otp?.error).toMatch(/hasn't allowed Parlomate to create templates/);
  });
});

describe('neutral wording', () => {
  it('lists the neutral booking messages in place of the salon ones', async () => {
    const statuses = await getCatalogStatuses('acc1', { wording: 'neutral' });
    const byName = new Map(statuses.map((s) => [s.name, s.group]));

    expect(byName.get('booking_confirmed_v2')).toBe('booking_customer');
    expect(byName.get('shop_new_booking')).toBe('booking_salon');
    expect(byName.get(INVOICE_TEMPLATE)).toBe('invoice');
    expect(byName.has('booking_confirmed')).toBe(false);
    expect(byName.has('salon_new_booking')).toBe(false);
  });

  it('submits a neutral template only when the caller asks for that wording', async () => {
    await expect(submitCatalogTemplates('acc1', ['shop_new_booking'])).rejects.toThrow('Unknown template(s)');
    expect(manageMock.submitTemplate).not.toHaveBeenCalled();

    await submitCatalogTemplates('acc1', ['shop_new_booking'], { wording: 'neutral' });
    expect(manageMock.submitTemplate).toHaveBeenCalledWith('acc1', expect.objectContaining({ name: 'shop_new_booking' }));
  });
});

describe('platform templates', () => {
  it('builds the daily summary with nine body variables and a sample for each', () => {
    const t = buildDailySummaryTemplate();
    expect(t).toMatchObject({ name: 'daily_summary_v1', category: 'Utility', language: 'en' });
    expect(t.header_type).toBeUndefined();
    expect(t.body_text.match(/\{\{\d\}\}/g)).toEqual(
      ['{{1}}', '{{2}}', '{{3}}', '{{4}}', '{{5}}', '{{6}}', '{{7}}', '{{8}}', '{{9}}'],
    );
    expect(t.sample_values?.body).toHaveLength(9);
    // Meta refuses a body that starts or ends with a variable.
    expect(t.body_text.startsWith('{{')).toBe(false);
    expect(t.body_text.trimEnd().endsWith('}}')).toBe(false);
  });

  it('keeps the daily summary out of the list a salon sees', async () => {
    expect(CATALOG_TEMPLATE_NAMES).not.toContain(DAILY_SUMMARY_TEMPLATE);

    const names = (await getCatalogStatuses('acc1')).map((s) => s.name);

    expect(names).not.toContain(DAILY_SUMMARY_TEMPLATE);
  });

  it('lists the daily summary when the caller asks for platform templates', async () => {
    const statuses = await getCatalogStatuses('acc1', { includePlatform: true });

    expect(statuses.find((s) => s.name === DAILY_SUMMARY_TEMPLATE)).toMatchObject({
      group: 'platform',
      status: 'MISSING',
    });
  });

  it('refuses to submit the daily summary on a salon account', async () => {
    await expect(submitCatalogTemplates('acc1', [DAILY_SUMMARY_TEMPLATE])).rejects.toThrow(
      'Unknown template(s): daily_summary_v1',
    );
    expect(manageMock.submitTemplate).not.toHaveBeenCalled();
  });

  it('submits the daily summary when platform templates are included', async () => {
    await submitCatalogTemplates('acc1', [DAILY_SUMMARY_TEMPLATE], { includePlatform: true });

    expect(manageMock.submitTemplate).toHaveBeenCalledTimes(1);
    expect(manageMock.submitTemplate).toHaveBeenCalledWith(
      'acc1',
      expect.objectContaining({ name: DAILY_SUMMARY_TEMPLATE }),
    );
  });
});

describe('submitCatalogTemplates', () => {
  it('submits only the named templates that are missing', async () => {
    stored([{ name: 'booking_confirmed', status: 'APPROVED' }]);

    await submitCatalogTemplates('acc1', [INVOICE_TEMPLATE, 'booking_confirmed']);

    expect(manageMock.syncTemplates).toHaveBeenCalledWith('acc1');
    expect(manageMock.submitTemplate).toHaveBeenCalledTimes(1);
    expect(manageMock.submitTemplate).toHaveBeenCalledWith('acc1', expect.objectContaining({ name: INVOICE_TEMPLATE }));
  });

  it('retries a template whose earlier submit failed, but not one in review', async () => {
    stored([
      { name: 'booking_declined', status: 'DRAFT', submissionError: 'boom' },
      { name: 'booking_cancelled', status: 'PENDING' },
    ]);

    await submitCatalogTemplates('acc1', ['booking_declined', 'booking_cancelled']);

    expect(manageMock.submitTemplate).toHaveBeenCalledTimes(1);
    expect(manageMock.submitTemplate).toHaveBeenCalledWith('acc1', expect.objectContaining({ name: 'booking_declined' }));
  });

  it('submits the verification code through the authentication path', async () => {
    await submitCatalogTemplates('acc1', ['booking_otp']);

    expect(manageMock.submitAuthenticationTemplate).toHaveBeenCalledWith(
      'acc1',
      expect.objectContaining({ name: 'booking_otp', language: 'en' }),
    );
    expect(manageMock.submitTemplate).not.toHaveBeenCalled();
  });

  it('rejects names that are not in the catalog without submitting anything', async () => {
    await expect(submitCatalogTemplates('acc1', [INVOICE_TEMPLATE, 'drop_table'])).rejects.toThrow('Unknown template(s): drop_table');
    expect(manageMock.submitTemplate).not.toHaveBeenCalled();
    expect(manageMock.syncTemplates).not.toHaveBeenCalled();
  });

  it("keeps going when one template fails and reports that template's error", async () => {
    manageMock.submitTemplate.mockImplementation(async (_acc: string, payload: { name: string }) => {
      if (payload.name === 'booking_declined') throw new Error('Application does not have permission — subcode 2388185');
    });

    const statuses = await submitCatalogTemplates('acc1', ['booking_declined', 'booking_cancelled']);

    expect(manageMock.submitTemplate).toHaveBeenCalledTimes(2);
    expect(statuses.find((s) => s.name === 'booking_declined')?.error).toMatch(/hasn't allowed Parlomate/);
    expect(statuses.find((s) => s.name === 'booking_cancelled')?.error).toBeNull();
  });

  it('does not report a template Meta already has as a failure', async () => {
    manageMock.submitTemplate.mockRejectedValue(new Error(DUPLICATE));
    prismaMock.messageTemplate.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ name: 'booking_declined', status: 'PENDING', submissionError: null, rejectionReason: null }]);

    const statuses = await submitCatalogTemplates('acc1', ['booking_declined']);

    expect(manageMock.syncTemplates).toHaveBeenCalledTimes(2);
    expect(statuses.find((s) => s.name === 'booking_declined')).toMatchObject({ status: 'PENDING', error: null });
  });

  it('says what to do when that template is not in the list from Meta yet', async () => {
    manageMock.submitTemplate.mockRejectedValue(new Error(DUPLICATE));
    manageMock.syncTemplates.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Meta is down'));
    prismaMock.messageTemplate.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ name: 'booking_declined', status: 'DRAFT', submissionError: DUPLICATE, rejectionReason: null }]);

    const statuses = await submitCatalogTemplates('acc1', ['booking_declined']);

    expect(statuses.find((s) => s.name === 'booking_declined')?.error).toMatch(/already has this template.*Refresh status/);
  });

  it('reports a clear error for the invoice template when the public URL is not configured', async () => {
    vi.stubEnv('GATEWAY_PUBLIC_BASE_URL', '');

    const statuses = await submitCatalogTemplates('acc1', [INVOICE_TEMPLATE]);

    expect(manageMock.submitTemplate).not.toHaveBeenCalled();
    expect(statuses.find((s) => s.name === INVOICE_TEMPLATE)?.error).toMatch(/GATEWAY_PUBLIC_BASE_URL/);
  });
});
