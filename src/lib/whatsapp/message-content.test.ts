import { describe, expect, it } from 'vitest';
import { readMessageContent } from './message-content';

describe('readMessageContent', () => {
  it('reads text, and media with and without a file id', () => {
    expect(readMessageContent({ type: 'text', text: { body: 'See you at 4' } }).contentText).toBe('See you at 4');

    const photo = readMessageContent({ type: 'image', image: { id: '9', mime_type: 'image/jpeg' } });
    expect(photo).toMatchObject({ contentType: 'image', contentText: null, preview: '[image]' });
    expect(photo.media).toEqual({ mediaId: '9', mimeType: 'image/jpeg', filename: null });

    // Chat history mentions a photo without its file.
    expect(readMessageContent({ type: 'image' })).toMatchObject({ contentType: 'text', contentText: '[image]', media: null });
    expect(readMessageContent({ type: 'image', image: { caption: 'Style ref' } }).contentText).toBe('Style ref');
    expect(readMessageContent({ type: 'document', document: { filename: 'bill.pdf' } }).contentText).toBe('bill.pdf');
  });

  it('understands a tap on a template button', () => {
    const tap = readMessageContent({ type: 'button', button: { text: 'Confirm', payload: 'confirm_42' }, context: { id: 'W1' } });
    expect(tap).toMatchObject({ contentType: 'interactive', contentText: 'Confirm', replyId: 'confirm_42', repliesTo: 'W1' });
  });

  it('keeps the id of a tapped list row', () => {
    const tap = readMessageContent({ type: 'interactive', interactive: { list_reply: { id: 'r1', title: 'Haircut' } } });
    expect(tap).toMatchObject({ contentText: 'Haircut', replyId: 'r1' });
  });

  it('understands stickers, reactions and shared contacts', () => {
    expect(readMessageContent({ type: 'sticker', sticker: { id: '7' } })).toMatchObject({ contentType: 'sticker', preview: '[sticker]' });
    expect(readMessageContent({ type: 'reaction', reaction: { message_id: 'W1', emoji: '👍' } })).toMatchObject({
      contentText: 'Reacted 👍',
      repliesTo: 'W1',
    });
    expect(
      readMessageContent({
        type: 'contacts',
        contacts: [{ name: { formatted_name: 'Priya' }, phones: [{ phone: '+91 98451 23456' }] }],
      }).contentText
    ).toBe('Shared contact: Priya, +91 98451 23456');
    expect(readMessageContent({ type: 'contacts' }).contentText).toBe('Shared contact: no details');
  });

  it('says so when a type is new to us', () => {
    expect(readMessageContent({ type: 'poll' }).contentText).toContain("Can't show this message here (poll)");
  });
});
