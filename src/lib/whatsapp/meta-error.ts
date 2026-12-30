/** A refusal from Meta, with its error number so callers can tell the reasons apart without reading the text. */
export class MetaApiError extends Error {
  readonly metaCode: number | null;
  constructor(message: string, metaCode: number | null) {
    super(message);
    this.name = 'MetaApiError';
    this.metaCode = metaCode;
  }
}

/** Meta refused a new template because the account already has one with that name and language. */
export function isAlreadyOnMeta(message: string | null | undefined): boolean {
  return !!message && /subcode 2388024|content in this language already exists/i.test(message);
}

/** Meta's error number from any thrown value, or null when there is none. */
export function metaCodeOf(err: unknown): number | null {
  return err instanceof MetaApiError ? err.metaCode : null;
}
