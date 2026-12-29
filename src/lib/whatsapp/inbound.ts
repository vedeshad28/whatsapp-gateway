// ============================================================
// Processes what Meta sends to our webhook.
//
// Each change is saved to inbound_events before we answer Meta, then
// processed. A change that fails is tried again, so every handler here must
// be safe to run twice: messages are unique per Meta id, and statuses only
// move forward.
// ============================================================

import { randomUUID } from 'node:crypto';

import type { BroadcastRecipientStatus, Prisma } from '@prisma/client';
import { afterFailure, claimDue, NotReadyError } from '@/lib/background/claims';
import { applyIdentityChange, resolveContact, resolveConversation } from '@/lib/contacts/identity';
import { prisma } from '@/lib/db';
import { deliverWebhooks, enqueueWebhookEvent } from '@/lib/webhooks/deliver';
import { runAutomationsForTrigger, type AutomationTriggerType } from '@/lib/whatsapp/automations/engine';
import { handleCoexistenceWebhookChange, isCoexistenceWebhookField } from '@/lib/whatsapp/coexistence-webhook';
import { downloadQueuedMedia } from '@/lib/whatsapp/media-store';
import { readMessageContent, type WhatsAppMessage } from '@/lib/whatsapp/message-content';
import { applyEditOrRevoke, saveNewMessage, sentAt } from '@/lib/whatsapp/save-message';
import { handleTemplateWebhookChange, isTemplateWebhookField } from '@/lib/whatsapp/template-webhook';

interface WebhookContact {
  profile?: { name?: string; username?: string };
  wa_id?: string;
  user_id?: string;
}

interface StatusUpdate {
  id: string;
  status: string;
  recipient_user_id?: string;
  errors?: Array<{ code: number; title: string; message?: string; error_data?: { details?: string } }>;
}

interface MessagesValue {
  metadata?: { phone_number_id?: string };
  contacts?: WebhookContact[];
  messages?: WhatsAppMessage[];
  statuses?: StatusUpdate[];
}

export interface MetaWebhookBody {
  entry?: Array<{ id: string; changes?: Array<{ field: string; value: unknown }> }>;
}

/** A NotReadyError is dropped after this many attempts, about three minutes. */
const NOT_READY_ATTEMPTS = 4;

/** Saves every change of a webhook call. If this throws, answer Meta with an error so it sends the call again. */
export async function saveIncoming(body: MetaWebhookBody): Promise<string[]> {
  const rows = (body.entry ?? []).flatMap((entry) =>
    (entry.changes ?? []).map((change) => ({
      id: randomUUID(),
      field: change.field,
      entryId: String(entry.id),
      payload: (change.value ?? {}) as Prisma.InputJsonValue,
    }))
  );
  if (rows.length > 0) await prisma.inboundEvent.createMany({ data: rows });
  return rows.map((row) => row.id);
}

/** Processes the given saved changes, or whatever is due. Never throws; returns how many were attempted. */
export async function processIncoming(ids?: string[]): Promise<number> {
  try {
    const claimed = await claimDue('inbound_events', 50, ids);
    // In order, so one customer's messages are saved in the order they wrote them.
    for (const id of claimed) await processOne(id);
    if (claimed.length > 0) {
      void deliverWebhooks();
      void downloadQueuedMedia();
    }
    return claimed.length;
  } catch (err) {
    console.error('[webhook] processing run failed:', err);
    return 0;
  }
}

async function processOne(id: string): Promise<void> {
  const event = await prisma.inboundEvent.findUnique({ where: { id } });
  if (!event) return;
  try {
    await processChange(event.field, event.entryId, event.payload);
    await prisma.inboundEvent.update({
      where: { id },
      data: { status: 'done', processedAt: new Date(), lockedAt: null, lastError: null },
    });
  } catch (err) {
    const next = afterFailure(event.attempts, err);
    if (err instanceof NotReadyError) {
      const givesUp = event.attempts >= NOT_READY_ATTEMPTS;
      await prisma.inboundEvent.update({
        where: { id },
        data: givesUp ? { ...next, status: 'done', processedAt: new Date() } : next,
      });
      return;
    }
    console.error(`[webhook] ${event.field} event ${id}, attempt ${event.attempts} failed (${next.status}):`, err);
    await prisma.inboundEvent.update({ where: { id }, data: next });
  }
}

async function processChange(field: string, entryId: string, rawValue: unknown): Promise<void> {
  if (isTemplateWebhookField(field)) {
    await handleTemplateWebhookChange({ field, value: rawValue });
    return;
  }
  if (isCoexistenceWebhookField(field)) {
    await handleCoexistenceWebhookChange({ field, entryId, value: rawValue });
    return;
  }

  const value = (rawValue ?? {}) as MessagesValue;
  // One bad item must not hold back the others in the same call.
  const errors: unknown[] = [];
  const attempt = async (work: () => Promise<void>) => {
    try {
      await work();
    } catch (err) {
      errors.push(err);
    }
  };

  for (const status of value.statuses ?? []) await attempt(() => handleStatusUpdate(status));

  if (value.messages?.length) {
    const phoneNumberId = value.metadata?.phone_number_id;
    const config = phoneNumberId
      ? await prisma.whatsappConfig.findFirst({ where: { phoneNumberId }, select: { accountId: true } })
      : null;
    if (config) {
      for (const message of value.messages) {
        await attempt(() => handleMessage(config.accountId, message, value.contacts ?? []));
      }
    } else {
      // A number that is just being connected can receive messages first.
      errors.push(new NotReadyError(`no account for phone_number_id ${phoneNumberId}`));
    }
  }

  if (errors.length > 0) throw errors.find((e) => !(e instanceof NotReadyError)) ?? errors[0];
}

// ---- delivery status ---------------------------------------------

/**
 * The statuses each new status may replace. Meta's updates can arrive out of
 * order: a late "sent" must not replace "read". Same order as salon-saas.
 */
const REPLACES: Record<string, string[]> = {
  sent: ['sending'],
  failed: ['sending', 'sent'],
  delivered: ['sending', 'sent', 'failed'],
  read: ['sending', 'sent', 'failed', 'delivered'],
};

async function handleStatusUpdate(update: StatusUpdate): Promise<void> {
  // "played": the customer listened to a voice note, which is more than read.
  const status = update.status === 'played' ? 'read' : update.status;
  const replaces = REPLACES[status];
  if (!replaces) return;

  const message = await prisma.message.findFirst({
    where: { messageId: update.id, senderType: { not: 'customer' } },
    select: { id: true, accountId: true, conversationId: true, conversation: { select: { contact: true } } },
  });
  // Our own send is saved just after Meta accepts it, so a quick status can win that race.
  if (!message) throw new NotReadyError(`no message ${update.id}`);

  // Human-readable failure reason, local-only. The callback below carries only
  // Meta's error number (`error_code`, on failures): the receiver words it itself.
  const firstError = status === 'failed' ? update.errors?.[0] : undefined;
  const errorMessage = firstError
    ? (firstError.error_data?.details ?? firstError.title ?? firstError.message ?? null)
    : null;

  const deliveries = await prisma.$transaction(async (tx) => {
    const { count } = await tx.message.updateMany({
      where: { id: message.id, status: { in: replaces } },
      data: { status, errorMessage },
    });
    // Broadcast recipients keep their own copy; a no-op for other messages.
    await tx.broadcastRecipient.updateMany({
      where: {
        messageId: message.id,
        status: { in: replaces.filter((s) => s !== 'sending') as BroadcastRecipientStatus[] },
      },
      data: { status: status as BroadcastRecipientStatus },
    });
    if (count === 0) return [];
    return enqueueWebhookEvent(tx, message.accountId, 'message.status_updated', {
      whatsapp_message_id: update.id,
      conversation_id: message.conversationId,
      status,
      ...(firstError ? { error_code: firstError.code } : {}),
    });
  });
  void deliverWebhooks(deliveries);

  // Remember the customer's user id while Meta still shows us their number:
  // later they may write with the user id alone.
  const { contact } = message.conversation;
  if (update.recipient_user_id && !contact.waUserId && contact.phone) {
    await resolveContact(message.accountId, { phone: contact.phone, waUserId: update.recipient_user_id }).catch((err) =>
      console.warn('[webhook] could not link user id to contact:', err)
    );
  }
}

// ---- incoming message --------------------------------------------

async function handleMessage(accountId: string, message: WhatsAppMessage, contacts: WebhookContact[]): Promise<void> {
  if (message.type === 'edit' || message.type === 'revoke') {
    if (!(await applyEditOrRevoke(accountId, message))) throw new NotReadyError(`no message to ${message.type}`);
    return;
  }
  // An empty reaction means the customer took their reaction back.
  if (message.type === 'reaction' && !message.reaction?.emoji) return;

  const alreadySaved = await prisma.message.findUnique({
    where: { accountId_messageId: { accountId, messageId: message.id } },
    select: { id: true },
  });
  if (alreadySaved) return;

  const sender = await findSender(accountId, message, contacts);
  if (!sender) return;
  const { contact, wasCreated } = sender;
  const { conversation, wasCreated: conversationCreated } = await resolveConversation(accountId, contact.id);
  const isFirstInboundMessage =
    (await prisma.message.count({ where: { conversationId: conversation.id, senderType: 'customer' } })) === 0;

  const content = readMessageContent(message);
  // Not something to answer: shown in the chat, but no unread mark and no bot reply.
  const isNotice = message.type === 'reaction' || message.type === 'system';
  const at = sentAt(message);

  const saved = await prisma.$transaction(async (tx) => {
    const isNew = await saveNewMessage(tx, {
      accountId,
      conversationId: conversation.id,
      senderType: 'customer',
      status: 'delivered',
      message,
      content,
    });
    if (!isNew) return null;

    if (!isNotice) {
      await tx.conversation.update({ where: { id: conversation.id }, data: { unreadCount: { increment: 1 } } });
    }
    // A message processed late must not replace a newer one in the preview.
    await tx.conversation.updateMany({
      where: { id: conversation.id, OR: [{ lastMessageAt: null }, { lastMessageAt: { lte: at } }] },
      data: { lastMessageText: content.preview, lastMessageAt: at },
    });

    const created = conversationCreated
      ? await enqueueWebhookEvent(tx, accountId, 'conversation.created', {
          conversation_id: conversation.id,
          contact_id: contact.id,
        })
      : [];
    const received = await enqueueWebhookEvent(tx, accountId, 'message.received', {
      conversation_id: conversation.id,
      contact_id: contact.id,
      whatsapp_message_id: message.id,
      content_type: content.contentType,
      text: content.contentText,
    });
    return [...created, ...received];
  });
  if (!saved) return;
  void deliverWebhooks(saved);
  if (isNotice) return;

  // Automations run only for the attempt that saved the message, so a
  // repeated webhook can never make a bot answer twice.
  //
  // TODO(Phase 5b — Flows): once the flow runner lands, await
  // dispatchInboundToFlows() here first and suppress
  // new_message_received/keyword_match/interactive_reply when it
  // reports `consumed: true` — a customer navigating a bot menu
  // shouldn't also fork into a keyword-triggered automation. Until
  // then every content-level trigger fires unconditionally.
  const triggers: AutomationTriggerType[] = [
    ...(isFirstInboundMessage ? (['first_inbound_message'] as const) : []),
    ...(wasCreated ? (['new_contact_created'] as const) : []),
    'new_message_received',
    'keyword_match',
    ...(content.replyId ? (['interactive_reply'] as const) : []),
  ];
  for (const triggerType of triggers) {
    runAutomationsForTrigger({
      accountId,
      triggerType,
      contactId: contact.id,
      context: {
        message_text: content.contentText ?? undefined,
        conversation_id: conversation.id,
        interactive_reply_id: content.replyId ?? undefined,
      },
    }).catch((err) => console.error('[automations] dispatch failed:', err));
  }
}

async function findSender(accountId: string, message: WhatsAppMessage, contacts: WebhookContact[]) {
  if (message.type === 'system') {
    const contact = await applyIdentityChange(accountId, {
      oldPhone: message.from,
      oldWaUserId: message.system?.previous_user_id,
      newPhone: message.system?.wa_id,
      newWaUserId: message.system?.user_id,
    });
    return contact && { contact, wasCreated: false };
  }

  const profile =
    contacts.find(
      (c) =>
        (c.user_id !== undefined && c.user_id === message.from_user_id) ||
        (c.wa_id !== undefined && c.wa_id === message.from)
    ) ?? (contacts.length === 1 ? contacts[0] : undefined);
  const sender = await resolveContact(accountId, {
    phone: message.from ?? profile?.wa_id,
    waUserId: message.from_user_id ?? profile?.user_id,
    username: profile?.profile?.username,
    name: profile?.profile?.name,
  });
  if (!sender) throw new Error(`message ${message.id} names no sender`);
  return sender;
}
