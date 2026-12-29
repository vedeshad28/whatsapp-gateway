// Saving messages that arrive from Meta, shared by the live webhook and the
// phone app sync.

import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { enqueueMedia, mediaPath } from '@/lib/whatsapp/media-store';
import {
  DELETED_MESSAGE_TEXT,
  readMessageContent,
  type MessageContent,
  type WhatsAppMessage,
} from '@/lib/whatsapp/message-content';

/** Saves the message unless this account already has it. Returns whether it was new. */
export async function saveNewMessage(
  tx: Prisma.TransactionClient,
  args: {
    accountId: string;
    conversationId: string;
    senderType: 'customer' | 'agent';
    status: string;
    message: WhatsAppMessage;
    content: MessageContent;
  }
): Promise<boolean> {
  const { accountId, conversationId, message, content } = args;
  const parent = content.repliesTo
    ? await tx.message.findUnique({
        where: { accountId_messageId: { accountId, messageId: content.repliesTo } },
        select: { id: true, conversationId: true },
      })
    : null;
  const { count } = await tx.message.createMany({
    data: [
      {
        accountId,
        conversationId,
        senderType: args.senderType,
        contentType: content.contentType,
        contentText: content.contentText,
        mediaUrl: content.media ? mediaPath(content.media.mediaId) : null,
        messageId: message.id,
        status: args.status,
        replyToMessageId: parent?.conversationId === conversationId ? parent.id : null,
        createdAt: sentAt(message),
      },
    ],
    skipDuplicates: true,
  });
  if (count === 0) return false;
  if (content.media) await enqueueMedia(tx, accountId, content.media);
  return true;
}

export function sentAt(message: Pick<WhatsAppMessage, 'timestamp'>): Date {
  const seconds = parseInt(message.timestamp, 10);
  return Number.isFinite(seconds) ? new Date(seconds * 1000) : new Date();
}

/**
 * Applies an edit or a "delete for everyone" to the message it refers to.
 * Returns false when we do not have that message.
 */
export async function applyEditOrRevoke(accountId: string, message: WhatsAppMessage): Promise<boolean> {
  const originalId = message.edit?.original_message_id ?? message.revoke?.original_message_id;
  if (!originalId) return true;
  const original = await prisma.message.findUnique({
    where: { accountId_messageId: { accountId, messageId: originalId } },
    include: { conversation: { select: { lastMessageText: true } } },
  });
  if (!original) return false;

  const edited = message.edit?.message ? readMessageContent(message.edit.message) : null;
  if (message.type === 'edit' && !edited) return true;
  const contentText = edited ? edited.contentText : DELETED_MESSAGE_TEXT;

  await prisma.$transaction(async (tx) => {
    await tx.message.update({
      where: { id: original.id },
      data: edited ? { contentText } : { contentText, contentType: 'text', mediaUrl: null },
    });
    if (!edited && original.mediaUrl) {
      const mediaId = original.mediaUrl.split('/').pop()!;
      await tx.mediaFile.deleteMany({ where: { accountId, mediaId } });
    }
    const oldPreview = original.contentText || `[${original.contentType}]`;
    if (original.conversation.lastMessageText === oldPreview) {
      await tx.conversation.update({
        where: { id: original.conversationId },
        data: { lastMessageText: contentText || oldPreview },
      });
    }
  });
  return true;
}
