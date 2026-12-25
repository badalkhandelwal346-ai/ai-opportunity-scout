import { redactSensitiveText } from '../utils/redaction.js';
import { collapseText } from './normalization.js';

function stripControlCharacters(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      out += ' ';
    } else {
      out += input[i];
    }
  }
  return out;
}

// Matches explicit http(s), www., or common personal-profile domains without touching technical dotted names like Node.js / Next.js.
const EXPLICIT_URL_REGEX =
  /\b(?:https?:\/\/[^\s"'`<>()]+|www\.[^\s"'`<>()]+|(?:linkedin\.com|github\.com|gitlab\.com|bitbucket\.org|leetcode\.com|codeforces\.com|codechef\.com|kaggle\.com|medium\.com|x\.com|twitter\.com|t\.me)\/[^\s"'`<>()]*)/gi;

// Matches @handle social mentions preceded by start or whitespace/paren (post-email redaction).
const SOCIAL_HANDLE_REGEX = /(^|[\s(,;:])@[A-Za-z0-9_.-]{2,39}\b/g;

// Matches formatted international / multi-part phone numbers or standalone >=10-digit numbers
// while strictly preserving 4-digit years (2025), year ranges (2024-2026), ratings (1600+), and counts (300+).
const FORMATTED_PHONE_REGEX =
  /(?<!\w)(?:\+\d{1,3}[\s.-]?)(?:\(\d{1,5}\)[\s.-]?|\d{1,5}[\s.-]?)\d{2,5}(?:[\s.-]?\d{2,5}){1,3}(?!\w)/g;
const RAW_LONG_PHONE_REGEX = /\b\d{10,15}\b/g;

// Escapes prompt-framing tags if embedded in untrusted profile/opportunity text.
const UNTRUSTED_FRAME_TAG_REGEX =
  /<\/?\s*(?:UNTRUSTED_CANDIDATE_PROFILE_DATA|UNTRUSTED_OPPORTUNITY_DATA|SYSTEM_INSTRUCTIONS)\b[^>]*>/gi;

export interface SanitizeOutboundTextOptions {
  maxLength?: number;
}

/**
 * Normalizes and redacts free-text fields before sending them to NVIDIA Nemotron or logging
 * internal diagnostics. Strips control characters, neutralizes delimiter lookalikes, and
 * removes emails, URLs, social handles, credentials, and phone numbers while preserving
 * technical tokens (Node.js, C++, 2025, 1600+, 300+).
 */
export function sanitizeOutboundText(
  rawText: string | null | undefined,
  options: SanitizeOutboundTextOptions = {},
): string {
  if (typeof rawText !== 'string' || rawText.length === 0) {
    return '';
  }

  const maxLength = Math.max(1, options.maxLength ?? 4_000);

  // Preserve sentence separation when stripping control characters/newlines/tabs, then collapse whitespace.
  const withoutControls = stripControlCharacters(rawText);
  const collapsed = collapseText(withoutControls);
  if (!collapsed) {
    return '';
  }

  const neutralDelimiters = collapsed.replace(UNTRUSTED_FRAME_TAG_REGEX, '[FILTERED_TAG]');

  // Run base secret/email/3-3-4-phone redaction first with generous bound before applying outbound rules.
  const baseRedacted = redactSensitiveText(neutralDelimiters, Math.max(maxLength * 2, 8_000));

  const scrubbed = baseRedacted
    .replace(EXPLICIT_URL_REGEX, '[REDACTED_URL]')
    .replace(SOCIAL_HANDLE_REGEX, '$1[REDACTED_HANDLE]')
    .replace(FORMATTED_PHONE_REGEX, '[REDACTED_PHONE]')
    .replace(RAW_LONG_PHONE_REGEX, '[REDACTED_PHONE]');

  const normalizedAfterScrub = collapseText(scrubbed);
  if (normalizedAfterScrub.length <= maxLength) {
    return normalizedAfterScrub;
  }

  if (maxLength <= 3) {
    return normalizedAfterScrub.slice(0, maxLength);
  }
  return `${normalizedAfterScrub.slice(0, maxLength - 3).trimEnd()}...`;
}

/**
 * Checks whether serialized outbound text still contains obvious PII patterns
 * (raw emails, API keys, URLs, or 10+ digit phone numbers).
 */
export function containsResidualPiiPattern(text: string): boolean {
  if (!text) return false;
  if (/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/.test(text)) return true;
  if (/\b(?:nvapi|napi|sk|ghp|gho|ghu|ghs|ghr)[_-][A-Za-z0-9_-]{8,}\b/i.test(text)) return true;
  if (/(?:postgres|postgresql):\/\/[^\s"'`<>]+/i.test(text)) return true;
  if (EXPLICIT_URL_REGEX.test(text)) {
    EXPLICIT_URL_REGEX.lastIndex = 0;
    return true;
  }
  EXPLICIT_URL_REGEX.lastIndex = 0;
  if (RAW_LONG_PHONE_REGEX.test(text)) {
    RAW_LONG_PHONE_REGEX.lastIndex = 0;
    return true;
  }
  RAW_LONG_PHONE_REGEX.lastIndex = 0;
  return false;
}
