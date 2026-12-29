// ============================================================
// Our own copy of customers' photos, voice notes and files. Meta deletes
// its copy after about 7 days, so each file is queued when its message is
// saved and downloaded by the background worker.
//
// The bytes live in Postgres (media_files.data): one place to back up and
// nothing to configure. If volume ever demands object storage, only this
// file changes.
// ============================================================

import type { Prisma } from '@prisma/client';
import { afterFailure, claimDue } from '@/lib/background/claims';
import { prisma } from '@/lib/db';
import { decrypt } from '@/lib/whatsapp/encryption';
import type { MessageContent } from '@/lib/whatsapp/message-content';
import { downloadMedia, getMediaUrl } from '@/lib/whatsapp/meta-api';

/** WhatsApp allows 16 MB for video and audio; only unusually large documents exceed this. */
export const MAX_STORED_BYTES = 25 * 1024 * 1024;

/** Tries again for almost as long as Meta keeps the file. */
const DOWNLOAD_DELAYS_MS = [0.5, 5, 30, 120, 720, 1440, 2880, 2880].map((minutes) => minutes * 60_000);

/** The value stored in Message.mediaUrl. */
export function mediaPath(mediaId: string): string {
  return `/api/whatsapp/media/${mediaId}`;
}

export async function enqueueMedia(
  tx: Prisma.TransactionClient,
  accountId: string,
  media: NonNullable<MessageContent['media']>
): Promise<void> {
  await tx.mediaFile.createMany({ data: [{ accountId, ...media }], skipDuplicates: true });
}

/** Downloads queued files. Never throws; returns how many were attempted. */
export async function downloadQueuedMedia(limit = 5): Promise<number> {
  try {
    const ids = await claimDue('media_files', limit);
    // One at a time: a file can be 25 MB.
    for (const id of ids) await downloadOne(id);
    return ids.length;
  } catch (err) {
    console.error('[media] download run failed:', err);
    return 0;
  }
}

async function downloadOne(id: string): Promise<void> {
  const file = await prisma.mediaFile.findUnique({
    where: { id },
    select: { accountId: true, mediaId: true, mimeType: true, attempts: true },
  });
  if (!file) return;
  try {
    const fetched = await fetchFromMeta(file.accountId, file.mediaId, MAX_STORED_BYTES);
    await prisma.mediaFile.update({
      where: { id },
      data: {
        status: 'stored',
        data: new Uint8Array(fetched.bytes),
        size: fetched.bytes.length,
        mimeType: file.mimeType ?? fetched.mimeType,
        storedAt: new Date(),
        lockedAt: null,
        lastError: null,
      },
    });
  } catch (err) {
    console.warn(`[media] attempt ${file.attempts} for ${file.mediaId} failed:`, err instanceof Error ? err.message : err);
    await prisma.mediaFile.update({
      where: { id },
      data:
        err instanceof MediaTooLargeError
          ? { status: 'too_large', lockedAt: null, lastError: err.message }
          : afterFailure(file.attempts, err, DOWNLOAD_DELAYS_MS),
    });
  }
}

class MediaTooLargeError extends Error {}

async function fetchFromMeta(
  accountId: string,
  mediaId: string,
  maxBytes = Infinity
): Promise<{ bytes: Buffer; mimeType: string }> {
  const config = await prisma.whatsappConfig.findUnique({ where: { accountId } });
  if (!config) throw new Error('WhatsApp not configured');
  const accessToken = decrypt(config.accessToken);
  const info = await getMediaUrl({ mediaId, accessToken });
  if (info.fileSize !== null && info.fileSize > maxBytes) throw new MediaTooLargeError(`${info.fileSize} bytes`);
  const { buffer, contentType } = await downloadMedia({ downloadUrl: info.url, accessToken });
  if (buffer.length > maxBytes) throw new MediaTooLargeError(`${buffer.length} bytes`);
  return { bytes: buffer, mimeType: info.mimeType || contentType };
}

/** Types a browser may show inside our own page. Anything else, such as HTML or SVG, could run code there. */
const SAFE_INLINE = /^(image\/(jpeg|png|webp|gif)|video\/[\w.+-]+|audio\/[\w.+-]+|application\/pdf)$/;

/** Serves a file from our copy, or straight from Meta while ours is not ready. */
export async function mediaResponse(accountId: string, mediaId: string): Promise<Response> {
  const stored = await prisma.mediaFile.findUnique({ where: { accountId_mediaId: { accountId, mediaId } } });
  let bytes: Uint8Array;
  let mimeType = stored?.mimeType ?? null;
  if (stored?.data) {
    bytes = stored.data;
  } else {
    const fetched = await fetchFromMeta(accountId, mediaId);
    bytes = fetched.bytes;
    mimeType ??= fetched.mimeType;
  }

  // "audio/ogg; codecs=opus": judge by the bare type, but send it whole.
  const bareType = (mimeType ?? '').split(';')[0].trim().toLowerCase();
  const inline = SAFE_INLINE.test(bareType);
  const name = stored?.filename ? `; filename*=UTF-8''${encodeRfc5987(stored.filename)}` : '';
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'Content-Type': inline ? mimeType! : 'application/octet-stream',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}${name}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=86400',
    },
  });
}

function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}
