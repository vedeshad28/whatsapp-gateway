// ============================================================
// Who sent this? Turns the identifiers Meta puts on a webhook into
// one contact.
//
// A customer may be known by phone number, by Meta's business-scoped
// user id (BSUID), or both. Customers who picked a WhatsApp username
// can arrive with the BSUID alone, so a phone number is never assumed.
// ============================================================

import { prisma } from '@/lib/db';
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import type { Contact } from '@prisma/client';

export interface WhatsAppIdentity {
  phone?: string | null;
  waUserId?: string | null;
  username?: string | null;
  /** The name the customer (or the phone app's address book) gave. */
  name?: string | null;
}

/**
 * Finds or creates the contact for `identity`, and records any identifier
 * we did not have yet. Returns null only when there is no identifier at all.
 */
export async function resolveContact(
  accountId: string,
  identity: WhatsAppIdentity
): Promise<{ contact: Contact; wasCreated: boolean } | null> {
  try {
    return await resolveOnce(accountId, identity);
  } catch (err) {
    // Another request created or changed the same contact first.
    if (isUniqueViolation(err)) return resolveOnce(accountId, identity);
    throw err;
  }
}

async function resolveOnce(accountId: string, identity: WhatsAppIdentity) {
  const phone = normalizePhone(identity.phone ?? '') || null;
  const waUserId = identity.waUserId || null;
  const username = identity.username || null;
  const name = identity.name?.trim() || null;
  if (!phone && !waUserId) return null;

  const byPhoneId = phone ? (await findExistingContact(accountId, phone))?.id : undefined;
  const byPhone = byPhoneId ? await prisma.contact.findUnique({ where: { id: byPhoneId } }) : null;
  const byUser = waUserId
    ? await prisma.contact.findUnique({ where: { accountId_waUserId: { accountId, waUserId } } })
    : null;

  if (byPhone && byUser && byPhone.id !== byUser.id) {
    if (byUser.phone === null) {
      // They first wrote without a number and Meta now shows it: one person.
      await mergeContacts(byUser.id, byPhone.id);
    } else {
      await prisma.contact.update({ where: { id: byUser.id }, data: { waUserId: null } });
    }
  }

  const existing = byPhone ?? byUser;
  if (!existing) {
    const contact = await prisma.contact.create({
      data: { accountId, phone, waUserId, waUsername: username, name: name ?? (username ? `@${username}` : phone) },
    });
    return { contact, wasCreated: true };
  }

  const patch: Partial<Pick<Contact, 'phone' | 'waUserId' | 'waUsername' | 'name'>> = {};
  // `byPhone` already covers a stored spelling of this number, so only a
  // contact found by user id can need its number filled in or replaced.
  if (phone && !byPhone) patch.phone = phone;
  if (waUserId && existing.waUserId !== waUserId) patch.waUserId = waUserId;
  if (username && existing.waUsername !== username) patch.waUsername = username;
  if (name && name !== existing.name && isPlaceholderName(existing)) patch.name = name;

  if (Object.keys(patch).length === 0) return { contact: existing, wasCreated: false };
  const contact = await prisma.contact.update({ where: { id: existing.id }, data: patch });
  return { contact, wasCreated: false };
}

/**
 * A name nobody chose. Only these are replaced by the customer's WhatsApp
 * profile name; "Priya Anna Nagar" typed by the salon must stay.
 */
function isPlaceholderName(contact: Pick<Contact, 'name' | 'phone' | 'waUsername'>): boolean {
  if (!contact.name) return true;
  if (contact.waUsername && contact.name === `@${contact.waUsername}`) return true;
  return /^[\d\s()+-]+$/.test(contact.name) && normalizePhone(contact.name) === contact.phone;
}

/** Moves everything from one contact to another and removes the first. Used only when both are the same person. */
async function mergeContacts(fromId: string, intoId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const [from, into] = await Promise.all([
      tx.conversation.findFirst({ where: { contactId: fromId } }),
      tx.conversation.findFirst({ where: { contactId: intoId } }),
    ]);
    if (from && into) {
      await tx.message.updateMany({ where: { conversationId: from.id }, data: { conversationId: into.id } });
      await tx.flowRun.updateMany({ where: { conversationId: from.id }, data: { conversationId: into.id } });
      const isNewer = from.lastMessageAt && (!into.lastMessageAt || from.lastMessageAt > into.lastMessageAt);
      await tx.conversation.update({
        where: { id: into.id },
        data: {
          unreadCount: { increment: from.unreadCount },
          ...(isNewer ? { lastMessageText: from.lastMessageText, lastMessageAt: from.lastMessageAt } : {}),
        },
      });
      await tx.conversation.delete({ where: { id: from.id } });
    } else if (from) {
      await tx.conversation.update({ where: { id: from.id }, data: { contactId: intoId } });
    }

    // Rows the target already has (same tag, same broadcast) go with the old contact.
    const [tags, broadcasts] = await Promise.all([
      tx.contactTag.findMany({ where: { contactId: intoId }, select: { tagId: true } }),
      tx.broadcastRecipient.findMany({ where: { contactId: intoId }, select: { broadcastId: true } }),
    ]);
    await tx.contactTag.updateMany({
      where: { contactId: fromId, tagId: { notIn: tags.map((t) => t.tagId) } },
      data: { contactId: intoId },
    });
    await tx.broadcastRecipient.updateMany({
      where: { contactId: fromId, broadcastId: { notIn: broadcasts.map((b) => b.broadcastId) } },
      data: { contactId: intoId },
    });
    const move = { where: { contactId: fromId }, data: { contactId: intoId } };
    await tx.deal.updateMany(move);
    await tx.automationLog.updateMany(move);
    await tx.automationPendingExecution.updateMany(move);
    await tx.contact.delete({ where: { id: fromId } });
  });
}

/**
 * Applies Meta's "this customer changed their number" notice. The old number
 * may soon belong to a stranger, so it must not stay on the contact.
 */
export async function applyIdentityChange(
  accountId: string,
  change: { oldPhone?: string | null; oldWaUserId?: string | null; newPhone?: string | null; newWaUserId?: string | null }
): Promise<Contact | null> {
  const known =
    (change.oldWaUserId
      ? await prisma.contact.findUnique({
          where: { accountId_waUserId: { accountId, waUserId: change.oldWaUserId } },
          select: { id: true },
        })
      : null) ?? (change.oldPhone ? await findExistingContact(accountId, change.oldPhone) : null);
  const newPhone = normalizePhone(change.newPhone ?? '') || null;
  const newWaUserId = change.newWaUserId || null;
  if (!known || (!newPhone && !newWaUserId)) return null;

  const taken =
    (newWaUserId
      ? await prisma.contact.findUnique({ where: { accountId_waUserId: { accountId, waUserId: newWaUserId } } })
      : null) ?? (newPhone ? await findExistingContact(accountId, newPhone) : null);
  if (taken && taken.id !== known.id) {
    // They already wrote from the new number, or this notice was replayed.
    return (await resolveContact(accountId, { phone: newPhone, waUserId: newWaUserId }))?.contact ?? null;
  }
  return prisma.contact.update({
    where: { id: known.id },
    data: { phone: newPhone, waUserId: newWaUserId },
  });
}

/** The single conversation of a contact, created on first use. */
export async function resolveConversation(accountId: string, contactId: string) {
  const find = () => prisma.conversation.findUnique({ where: { accountId_contactId: { accountId, contactId } } });
  const existing = await find();
  if (existing) return { conversation: existing, wasCreated: false };
  try {
    return {
      conversation: await prisma.conversation.create({ data: { accountId, contactId } }),
      wasCreated: true,
    };
  } catch (err) {
    const raced = isUniqueViolation(err) ? await find() : null;
    if (raced) return { conversation: raced, wasCreated: false };
    throw err;
  }
}
