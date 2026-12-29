/** What to call a customer on screen: a username customer has no phone number to show. */
export function contactLabel(contact: {
  name?: string | null;
  phone?: string | null;
  username?: string | null;
}): string {
  return contact.name || contact.phone || (contact.username ? `@${contact.username}` : 'WhatsApp customer');
}
