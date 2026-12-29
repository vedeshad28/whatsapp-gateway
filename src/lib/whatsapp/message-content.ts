// ============================================================
// Reads the content of one WhatsApp message, whichever way it reached
// us: written by the customer, sent from the salon's phone app (echo), or
// copied from the phone's chat history.
// ============================================================

interface MediaObject {
  /** Missing in chat history, where Meta sends the file separately. */
  id?: string;
  mime_type?: string;
  caption?: string;
  filename?: string;
}

export interface WhatsAppMessage {
  id: string;
  /** Missing when the customer hides their number behind a username. */
  from?: string;
  from_user_id?: string;
  to?: string;
  to_user_id?: string;
  timestamp: string;
  type: string;
  text?: { body?: string };
  image?: MediaObject;
  video?: MediaObject;
  document?: MediaObject;
  audio?: MediaObject;
  sticker?: MediaObject;
  location?: { latitude: number; longitude: number; name?: string; address?: string };
  contacts?: Array<{
    name?: { formatted_name?: string; first_name?: string };
    phones?: Array<{ phone?: string; wa_id?: string }>;
  }>;
  reaction?: { message_id: string; emoji?: string };
  /** A tap on a quick-reply button of a template. */
  button?: { text?: string; payload?: string };
  interactive?: {
    button_reply?: { id: string; title: string };
    list_reply?: { id: string; title: string };
  };
  context?: { id?: string };
  edit?: { original_message_id: string; message?: Omit<WhatsAppMessage, 'id' | 'timestamp'> };
  revoke?: { original_message_id: string };
  system?: { type?: string; wa_id?: string; user_id?: string; previous_user_id?: string };
  history_context?: { status?: string };
}

export interface MessageContent {
  contentType: string;
  contentText: string | null;
  media: { mediaId: string; mimeType: string | null; filename: string | null } | null;
  /** The id we gave the button or list row the customer tapped. */
  replyId: string | null;
  /** The message this one answers or reacts to (Meta's id). */
  repliesTo: string | null;
  /** One-line text for the conversation list. */
  preview: string;
}

export const DELETED_MESSAGE_TEXT = 'This message was deleted';

const MEDIA_TYPES = ['image', 'video', 'document', 'audio', 'sticker'] as const;

export function readMessageContent(message: Omit<WhatsAppMessage, 'id' | 'timestamp'>): MessageContent {
  const base = { media: null, replyId: null, repliesTo: message.context?.id ?? null };
  const text = (contentText: string | null, contentType = 'text') => ({
    ...base,
    contentType,
    contentText,
    preview: contentText || `[${message.type}]`,
  });

  const mediaType = MEDIA_TYPES.find((t) => t === message.type);
  if (mediaType) {
    const file = message[mediaType];
    const caption = file?.caption || (mediaType === 'document' ? file?.filename : null) || null;
    if (!file?.id) return text(caption ?? `[${mediaType}]`);
    return {
      ...text(caption, mediaType),
      media: { mediaId: file.id, mimeType: file.mime_type ?? null, filename: file.filename ?? null },
    };
  }

  switch (message.type) {
    case 'text':
      return text(message.text?.body || null);
    case 'location': {
      const loc = message.location;
      return text(
        loc ? [loc.name, loc.address, `${loc.latitude},${loc.longitude}`].filter(Boolean).join(' - ') : null,
        'location'
      );
    }
    case 'button':
      return {
        ...text(message.button?.text || message.button?.payload || '[Button tap]', 'interactive'),
        replyId: message.button?.payload || message.button?.text || null,
      };
    case 'interactive': {
      const reply = message.interactive?.button_reply ?? message.interactive?.list_reply;
      return {
        ...text(reply?.title || reply?.id || '[Interactive reply]', 'interactive'),
        replyId: reply?.id || null,
      };
    }
    case 'reaction':
      return { ...text(`Reacted ${message.reaction?.emoji ?? ''}`.trim()), repliesTo: message.reaction?.message_id ?? null };
    case 'contacts': {
      const cards = (message.contacts ?? []).map((c) =>
        [c.name?.formatted_name || c.name?.first_name, c.phones?.map((p) => p.phone || p.wa_id).filter(Boolean).join(', ')]
          .filter(Boolean)
          .join(', ')
      );
      return text(`Shared contact: ${cards.filter(Boolean).join('; ') || 'no details'}`);
    }
    case 'system':
      return text('Changed their WhatsApp number');
    default:
      return text(`[Can't show this message here (${message.type}). Open WhatsApp on the phone to see it.]`);
  }
}
