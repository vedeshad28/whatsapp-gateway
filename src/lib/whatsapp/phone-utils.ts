/**
 * Sanitize phone number for Meta WhatsApp API.
 * Meta requires digits only — no + prefix, no spaces, no dashes.
 * e.g. "+370 63949836" → "37063949836"
 */
export function sanitizePhoneForMeta(phone: string): string {
  if (!phone) return ''
  return phone.replace(/\D/g, '')
}

/**
 * Normalize phone number by removing all non-digit characters.
 * Used for comparing phone numbers in different formats.
 */
export function normalizePhone(phone: string): string {
  if (!phone) return ''
  return phone.replace(/\D/g, '')
}

/** ITU country codes that are exactly two digits long. 1 and 7 are one digit; every other code is three. */
const TWO_DIGIT_COUNTRY_CODES = new Set([
  '20', '27', '30', '31', '32', '33', '34', '36', '39', '40', '41', '43', '44', '45', '46', '47', '48', '49',
  '51', '52', '53', '54', '55', '56', '57', '58', '60', '61', '62', '63', '64', '65', '66', '81', '82', '84',
  '86', '90', '91', '92', '93', '94', '95', '98',
])

/** Country codes whose numbers really do start with 0 (Italy, Ivory Coast, Gabon, Congo), so the 0 must stay. */
const ZERO_IS_SIGNIFICANT = new Set(['39', '225', '241', '242'])

function countryCodeOf(digits: string): string {
  if (digits.startsWith('1') || digits.startsWith('7')) return digits.slice(0, 1)
  const two = digits.slice(0, 2)
  return TWO_DIGIT_COUNTRY_CODES.has(two) ? two : digits.slice(0, 3)
}

/**
 * The identity of a phone number: its full digits, minus a domestic trunk 0
 * wrongly kept after the country code ("+91 0 98451..." is "+91 98451...").
 * Two numbers belong to the same person only when their keys are equal.
 */
export function phoneKey(phone: string): string {
  const digits = normalizePhone(phone)
  const cc = countryCodeOf(digits)
  if (digits.length <= 8 || ZERO_IS_SIGNIFICANT.has(cc)) return digits
  return digits.startsWith('0', cc.length) ? cc + digits.slice(cc.length + 1) : digits
}

/** Every stored spelling that has the same `phoneKey` as `phone`, for an exact, indexed lookup. */
export function phoneLookupForms(phone: string): string[] {
  const digits = normalizePhone(phone)
  if (!digits) return []
  const key = phoneKey(digits)
  const cc = countryCodeOf(key)
  const forms = new Set([digits, key])
  if (key.length > 8 && !ZERO_IS_SIGNIFICANT.has(cc)) forms.add(cc + '0' + key.slice(cc.length))
  return [...forms].flatMap((form) => [form, '+' + form])
}

/**
 * The full digits of a number typed or imported without its country code.
 * Many salons keep customers as "98451 23456". When the salon's own WhatsApp
 * number is Indian, such a number is Indian too, which is also how Meta reads
 * it. A leading + always means the country code is there. Anything we cannot
 * be sure about is returned unchanged.
 */
export function withCountryCode(phone: string, ownNumber: string | null | undefined): string {
  const digits = normalizePhone(phone)
  if (phone.trim().startsWith('+') || !/^91\d{10}$/.test(normalizePhone(ownNumber ?? ''))) return digits
  const national = /^0?([6-9]\d{9})$/.exec(digits)
  return national ? '91' + national[1] : digits
}

/**
 * True when both strings are the same phone number, ignoring formatting and a
 * stray trunk 0. The WHOLE number must match: comparing only the last digits
 * once made different customers (919845123456 and 917345123456) look like the
 * same person and sent one customer's bill to the other. A number without its
 * country code is ambiguous, so it matches nothing but itself.
 */
export function phonesMatch(phone1: string, phone2: string): boolean {
  return phoneKey(phone1) === phoneKey(phone2)
}

/**
 * Validate phone number is E.164-like format (7-15 digits starting with non-zero).
 * Accepts with or without + prefix.
 */
export function isValidE164(phone: string): boolean {
  return /^\+?[1-9]\d{6,14}$/.test(phone)
}

/**
 * Generate plausible phone number variants for retry when Meta's
 * sandbox rejects a number with error #131030 ("not in allowed list").
 *
 * Many countries use a "trunk prefix" 0 for domestic dialing that is
 * meant to be dropped in international format (e.g. Lithuanian
 * "+370 063 949 836" domestically → "+370 63 949 836" international).
 * But some sandboxes register the number with the trunk 0 included,
 * causing sends to the correct international format to fail.
 *
 * This helper yields up to 3 variants:
 *   1. The original sanitized number (first attempt)
 *   2. With a trunk 0 inserted after the country code
 *   3. With a trunk 0 removed after the country code
 *
 * Country-code lengths of 1, 2, and 3 digits are tried because we
 * don't know the user's country ahead of time.
 *
 * @param sanitized - digits-only phone number (from sanitizePhoneForMeta)
 * @returns deduplicated list of variants, original first
 */
export function phoneVariants(sanitized: string): string[] {
  if (!sanitized) return []
  const seen = new Set<string>()
  const push = (v: string) => {
    if (v && !seen.has(v)) seen.add(v)
  }

  // 1. Original
  push(sanitized)

  // 2. Insert a 0 after each plausible country-code length
  for (const ccLen of [1, 2, 3]) {
    if (sanitized.length <= ccLen) continue
    const cc = sanitized.slice(0, ccLen)
    const rest = sanitized.slice(ccLen)
    if (!rest.startsWith('0')) {
      push(cc + '0' + rest)
    }
  }

  // 3. Remove a leading 0 after each plausible country-code length
  for (const ccLen of [1, 2, 3]) {
    if (sanitized.length <= ccLen + 1) continue
    const cc = sanitized.slice(0, ccLen)
    const rest = sanitized.slice(ccLen)
    if (rest.startsWith('0')) {
      push(cc + rest.slice(1))
    }
  }

  return [...seen]
}

/**
 * Returns true when the Meta API error indicates the recipient
 * phone number isn't in the allowed list (sandbox restriction).
 * Detected via error code 131030 or the standard error text.
 */
export function isRecipientNotAllowedError(message: string): boolean {
  return /131030|not in allowed list|not in the allowed list/i.test(message)
}
