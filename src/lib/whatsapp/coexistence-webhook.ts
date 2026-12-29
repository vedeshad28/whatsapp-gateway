/**
 * Handlers for the webhook fields a coexistence number adds. While the
 * salon keeps using the WhatsApp Business app on their phone, Meta mirrors
 * that activity to us:
 *
 *   - smb_message_echoes   — messages the business sends from the phone app
 *   - smb_app_state_sync   — the phone app's contacts (one-time, plus changes)
 *   - history              — up to 180 days of past chats (one-time, chunked)
 *
 * ─── Setup requirement (out-of-band) ──────────────────────────────
 * These fields are NOT subscribed to by default. In Meta App Dashboard
 * → WhatsApp → Configuration → Webhooks, toggle all three (plus
 * `account_update` if you want offboarding events).
 *
 * Mirrored rows are stored only — no automations, no outbound webhook
 * events, no unread bump — so replaying months of history never fires a
 * bot or notifies anyone.
 */

import { NotReadyError } from '@/lib/background/claims';
import { resolveContact, resolveConversation, type WhatsAppIdentity } from '@/lib/contacts/identity';
import { prisma } from '@/lib/db';
import { enqueueMedia, mediaPath } from '@/lib/whatsapp/media-store';
import { readMessageContent, type WhatsAppMessage } from '@/lib/whatsapp/message-content';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import { applyEditOrRevoke, sentAt } from '@/lib/whatsapp/save-message';

const COEXISTENCE_WEBHOOK_FIELDS = new Set(['smb_message_echoes', 'smb_app_state_sync', 'history']);

export function isCoexistenceWebhookField(field: string): boolean {
  return COEXISTENCE_WEBHOOK_FIELDS.has(field);
}

interface CoexistenceValue {
  metadata?: { phone_number_id?: string };
  /** On `history`: the files of recent messages, which the threads only mention. */
  messages?: WhatsAppMessage[];
  message_echoes?: WhatsAppMessage[];
  state_sync?: Array<{
    type?: string;
    action?: string;
    contact?: {
      full_name?: string;
      first_name?: string;
      phone_number?: string;
      user_id?: string;
      username?: string;
    };
  }>;
  history?: Array<{
    metadata?: { phase?: number; chunk_order?: number; progress?: number };
    threads?: Array<{
      /** The customer's number; missing when they hide it. */
      id?: string;
      context?: { wa_id?: string; user_id?: string; username?: string };
      messages?: WhatsAppMessage[];
    }>;
    errors?: Array<{ code?: number; title?: string; message?: string }>;
  }>;
}

/** Maps the `history_context.status` Meta puts on historical messages to our Message.status values. */
export function mapHistoryStatus(status: string | undefined, fromBusiness: boolean): string {
  if (!fromBusiness) return 'delivered';
  switch (status?.toUpperCase()) {
    case 'READ':
    case 'PLAYED':
      return 'read';
    case 'DELIVERED':
      return 'delivered';
    case 'ERROR':
      return 'failed';
    default:
      return 'sent';
  }
}

export async function handleCoexistenceWebhookChange(args: {
  field: string;
  /** The webhook entry's id — the WABA id, used when the payload has no phone_number_id. */
  entryId: string;
  value: unknown;
}): Promise<void> {
  const value = (args.value ?? {}) as CoexistenceValue;
  const phoneNumberId = value.metadata?.phone_number_id;

  const config = await prisma.whatsappConfig.findFirst({
    where: phoneNumberId ? { phoneNumberId } : { wabaId: args.entryId },
    select: { accountId: true },
  });
  // The first sync can arrive while the number is still being connected.
  if (!config) throw new NotReadyError(`no account for ${args.field} of ${phoneNumberId ?? args.entryId}`);
  const { accountId } = config;

  switch (args.field) {
    case 'smb_message_echoes':
      for (const echo of value.message_echoes ?? []) {
        if (echo.type === 'edit' || echo.type === 'revoke') await applyEditOrRevoke(accountId, echo);
        else await mirrorMessages(accountId, recipientOf(echo), [echo], () => true);
      }
      break;
    case 'smb_app_state_sync':
      for (const item of value.state_sync ?? []) {
        // Removing a contact in the phone app must not delete CRM history here.
        if (item.type !== 'contact' || item.action === 'remove') continue;
        await resolveContact(accountId, {
          phone: item.contact?.phone_number,
          waUserId: item.contact?.user_id,
          username: item.contact?.username,
          name: item.contact?.full_name || item.contact?.first_name,
        });
      }
      break;
    case 'history':
      for (const chunk of value.history ?? []) {
        if (chunk.errors?.length) {
          console.warn('[webhook] history sync declined or failed:', JSON.stringify(chunk.errors));
          continue;
        }
        for (const thread of chunk.threads ?? []) {
          const phone = normalizePhone(thread.id ?? thread.context?.wa_id ?? '');
          const waUserId = thread.context?.user_id;
          await mirrorMessages(
            accountId,
            { phone, waUserId, username: thread.context?.username },
            thread.messages ?? [],
            (m) => {
              if (waUserId && m.from_user_id === waUserId) return false;
              if (m.from) return normalizePhone(m.from) !== phone;
              return m.to != null || m.to_user_id != null;
            }
          );
        }
      }
      for (const message of value.messages ?? []) {
        const sender = { phone: message.from, waUserId: message.from_user_id };
        await mirrorMessages(accountId, sender, [message], () => false);
      }
      for (const echo of value.message_echoes ?? []) {
        await mirrorMessages(accountId, recipientOf(echo), [echo], () => true);
      }
      break;
  }
}

function recipientOf(echo: WhatsAppMessage): WhatsAppIdentity {
  return { phone: echo.to, waUserId: echo.to_user_id };
}

/**
 * Stores messages exchanged with one customer, skipping any we already have
 * (a send made through this gateway, or a replayed chunk), and advances the
 * conversation preview only if they are newer than what it already shows.
 */
async function mirrorMessages(
  accountId: string,
  customer: WhatsAppIdentity,
  messages: WhatsAppMessage[],
  isFromBusiness: (message: WhatsAppMessage) => boolean
): Promise<void> {
  if (messages.length === 0) return;
  const resolved = await resolveContact(accountId, customer);
  if (!resolved) return;
  const { conversation } = await resolveConversation(accountId, resolved.contact.id);

  const items = messages.map((message) => {
    const content = readMessageContent(message);
    const fromBusiness = isFromBusiness(message);
    return {
      content,
      row: {
        accountId,
        conversationId: conversation.id,
        senderType: fromBusiness ? 'agent' : 'customer',
        contentType: content.contentType,
        contentText: content.contentText,
        mediaUrl: content.media ? mediaPath(content.media.mediaId) : null,
        messageId: message.id,
        status: mapHistoryStatus(message.history_context?.status, fromBusiness),
        createdAt: sentAt(message),
      },
    };
  });
  const newest = items.reduce((a, b) => (b.row.createdAt > a.row.createdAt ? b : a));

  await prisma.$transaction(async (tx) => {
    const { count } = await tx.message.createMany({ data: items.map((i) => i.row), skipDuplicates: true });

    for (const { content, row } of items) {
      if (!content.media) continue;
      await enqueueMedia(tx, accountId, content.media);
      // History first mentions a photo as "[image]" and sends the file later.
      await tx.message.updateMany({
        where: { accountId, messageId: row.messageId, contentType: 'text', mediaUrl: null, templateName: null },
        data: { contentType: row.contentType, contentText: row.contentText, mediaUrl: row.mediaUrl },
      });
    }

    if (count === 0) return;
    await tx.conversation.updateMany({
      where: {
        id: conversation.id,
        OR: [{ lastMessageAt: null }, { lastMessageAt: { lt: newest.row.createdAt } }],
      },
      data: { lastMessageText: newest.content.preview, lastMessageAt: newest.row.createdAt },
    });
  });
}
