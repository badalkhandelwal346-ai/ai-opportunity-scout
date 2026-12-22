const MAX_STRING_LENGTH = 1000;
const MAX_OBJECT_DEPTH = 5;
const MAX_ARRAY_LENGTH = 50;
const MAX_OBJECT_KEYS = 50;

const SENSITIVE_KEY_NAMES = new Set([
  'password',
  'passwordhash',
  'passwd',
  'sslpassword',
  'secret',
  'jwtsecret',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'leasetoken',
  'apikey',
  'githubtoken',
  'neonapikey',
  'nvidiaapikey',
  'authorization',
  'proxyauthorization',
  'cookie',
  'cookies',
  'setcookie',
  'jwt',
  'privatekey',
  'credential',
  'credentials',
  'databaseurl',
  'directurl',
  'testdatabaseurl',
  'testdirecturl',
  'connectionstring',
  'cvtext',
  'rawtext',
  'extractedtext',
  'resumetext',
  'requestbody',
  'responsebody',
  'body',
  'payload',
  'rawpayload',
  'providerpayload',
  'email',
  'phone',
  'phonenumber',
  'fullname',
  'ssn',
]);

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isSensitiveKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (SENSITIVE_KEY_NAMES.has(normalized)) {
    return true;
  }
  if (
    normalized.includes('cvtext') ||
    normalized.includes('resumetext') ||
    normalized.includes('extractedtext') ||
    normalized.includes('cvcontent') ||
    normalized.includes('password') ||
    normalized.includes('secret') ||
    normalized.includes('databaseurl') ||
    normalized.includes('directurl') ||
    normalized.includes('connectionstring') ||
    normalized.includes('privatekey')
  ) {
    return true;
  }
  return (
    normalized.endsWith('apikey') ||
    normalized.endsWith('token') ||
    normalized.endsWith('cookie') ||
    normalized.endsWith('email') ||
    normalized.endsWith('phone') ||
    normalized.endsWith('phonenumber') ||
    normalized.endsWith('credential') ||
    normalized.endsWith('credentials') ||
    normalized.endsWith('authorization') ||
    normalized.endsWith('payload') ||
    normalized.endsWith('body')
  );
}

/**
 * Redacts credentials, host userinfo, and query strings from PostgreSQL connection strings,
 * including passwords containing slashes or `@` characters.
 */
export function redactPostgresUrlToken(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const schemeIdx = trimmed.indexOf('://');
  if (schemeIdx < 0) {
    return '[REDACTED_POSTGRES_URL]';
  }

  const scheme = trimmed.slice(0, schemeIdx).toLowerCase();
  if (scheme !== 'postgres' && scheme !== 'postgresql') {
    return '[REDACTED_POSTGRES_URL]';
  }

  const afterScheme = trimmed.slice(schemeIdx + 3);
  const queryIdx = afterScheme.indexOf('?');
  const hashIdx = afterScheme.indexOf('#');
  const cutIdx =
    queryIdx >= 0 && hashIdx >= 0
      ? Math.min(queryIdx, hashIdx)
      : Math.max(queryIdx, hashIdx);
  const authorityAndPath = cutIdx >= 0 ? afterScheme.slice(0, cutIdx) : afterScheme;
  const atIdx = authorityAndPath.lastIndexOf('@');
  const hostAndPath = atIdx >= 0 ? authorityAndPath.slice(atIdx + 1) : authorityAndPath;
  const slashIdx = hostAndPath.indexOf('/');
  const hostPort = slashIdx >= 0 ? hostAndPath.slice(0, slashIdx) : hostAndPath;
  const dbPath = slashIdx >= 0 ? hostAndPath.slice(slashIdx) : '';
  const querySuffix = queryIdx >= 0 ? '?[REDACTED]' : '';

  if (!hostPort) {
    return `${scheme}://[REDACTED]${dbPath}${querySuffix}`;
  }
  return `${scheme}://${atIdx >= 0 ? '[REDACTED]@' : ''}${hostPort}${dbPath}${querySuffix}`;
}

/**
 * Redacts arbitrary URL userinfo and sensitive query parameters while preserving origin and pathname.
 */
export function redactUrlString(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:') {
      return redactPostgresUrlToken(rawUrl);
    }
    const hadUserinfo = parsed.username !== '' || parsed.password !== '';
    const hadQuery = parsed.search !== '';
    const portSuffix = parsed.port ? `:${parsed.port}` : '';
    return `${parsed.protocol}//${hadUserinfo ? '[REDACTED]@' : ''}${parsed.hostname}${portSuffix}${parsed.pathname}${hadQuery ? '?[REDACTED]' : ''}`;
  } catch {
    return redactSensitiveText(rawUrl);
  }
}

/**
 * Redacts secrets, credentials, JWTs, API keys, database URLs, and personal data from strings.
 */
export function redactSensitiveText(input: string, maxLength = MAX_STRING_LENGTH): string {
  const redacted = input
    // Postgres connection URLs (with or without embedded credentials/passwords containing @ or /)
    .replace(/(?:postgres|postgresql):\/\/[^\s"'`<>]+/gi, (match) =>
      redactPostgresUrlToken(match),
    )
    // HTTP(S) URLs with userinfo and/or query parameters
    .replace(/https?:\/\/[^\s"'`<>]+/gi, (match) => {
      if (match.includes('@') || match.includes('?')) {
        return redactUrlString(match);
      }
      return match;
    })
    // Bearer / Basic auth headers
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    // 3-segment JWT tokens (eyJ...)
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED_JWT]')
    // Known API key prefixes
    .replace(
      /\b(nvapi|napi|sk|ghp|gho|ghu|ghs|ghr|xoxb|xoxp|xoxa)[_-][A-Za-z0-9_-]{8,}\b/gi,
      '$1_[REDACTED]',
    )
    // Key-value secret parameters (plain key=val, header: val, or stringified JSON "key":"val")
    .replace(
      /\b(user(?:name)?|sslpassword|password|passwd|access[_-]?token|refresh[_-]?token|id[_-]?token|github[_-]?token|api[_-]?key|apikey|token|secret|credential|authorization|private[_-]?key|cookie|set-cookie|session(?:[_-]?id)?|jwt)(["']?\s*[:=]\s*)(?:'[^']*'|"[^"]*"|[^\s&;,)"']+)/gi,
      '$1$2[REDACTED]',
    )
    // Email addresses (personal PII)
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    // Formatted international or NANP phone numbers (avoids plain IDs/durations/counts)
    .replace(/(?<!\w)(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\b\d{3})[\s.-]\d{3}[\s.-]\d{4}\b/g, '[REDACTED_PHONE]');

  if (redacted.length > maxLength) {
    return `${redacted.slice(0, Math.max(0, maxLength - 3))}...`;
  }
  return redacted;
}

export interface SafeSerializedError {
  name: string;
  message: string;
  code?: string;
  statusCode?: number;
  stack?: string;
}

export interface SerializeErrorOptions {
  includeStack?: boolean;
}

/**
 * Produces a structured, redacted representation of any thrown error or pool error.
 */
export function serializeSafeError(
  error: unknown,
  options: SerializeErrorOptions = {},
): SafeSerializedError {
  if (!(error instanceof Error)) {
    const rawText = typeof error === 'string' ? error : String(error ?? 'Unknown error');
    return {
      name: 'NonErrorThrown',
      message: redactSensitiveText(rawText, 500),
    };
  }

  const maybeCode = (error as { code?: unknown }).code;
  const maybeStatus = (error as { statusCode?: unknown }).statusCode;

  const result: SafeSerializedError = {
    name: error.name || 'Error',
    message: redactSensitiveText(error.message || error.name || 'Error occurred', 500),
  };

  if (typeof maybeCode === 'string' && maybeCode.trim().length > 0) {
    result.code = maybeCode;
  }
  if (typeof maybeStatus === 'number' && Number.isInteger(maybeStatus)) {
    result.statusCode = maybeStatus;
  }
  if (options.includeStack && typeof error.stack === 'string' && error.stack.length > 0) {
    result.stack = redactSensitiveText(error.stack, 1500);
  }

  return result;
}

/**
 * Recursively sanitizes structured metadata before logging, masking sensitive keys,
 * circular references, deep nesting, oversized arrays/strings, and embedded secrets.
 */
export function sanitizeLogValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === 'string') {
    return redactSensitiveText(value);
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'bigint') {
    return value.toString();
  }

  if (typeof value === 'symbol' || typeof value === 'function') {
    return `[${typeof value}]`;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '[InvalidDate]' : value.toISOString();
  }

  if (value instanceof URL) {
    return redactUrlString(value.toString());
  }

  if (value instanceof Error) {
    return serializeSafeError(value, { includeStack: true });
  }

  if (typeof value !== 'object') {
    return String(value);
  }

  if (seen.has(value)) {
    return '[Circular]';
  }

  if (depth >= MAX_OBJECT_DEPTH) {
    return '[MaxDepth]';
  }

  seen.add(value);

  try {
    if (Array.isArray(value)) {
      const sliced = value.slice(0, MAX_ARRAY_LENGTH);
      const out = sliced.map((item) => sanitizeLogValue(item, depth + 1, seen));
      if (value.length > MAX_ARRAY_LENGTH) {
        out.push(`[+${value.length - MAX_ARRAY_LENGTH} more items]`);
      }
      return out;
    }

    if (value instanceof Map) {
      return sanitizeLogValue(Object.fromEntries(value.entries()), depth, seen);
    }

    if (value instanceof Set) {
      return sanitizeLogValue(Array.from(value.values()), depth, seen);
    }

    const record = value as Record<string, unknown>;
    const entries = Object.entries(record).slice(0, MAX_OBJECT_KEYS);
    const out: Record<string, unknown> = {};

    for (const [k, v] of entries) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
        continue;
      }
      if (isSensitiveKey(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeLogValue(v, depth + 1, seen);
      }
    }

    if (Object.keys(record).length > MAX_OBJECT_KEYS) {
      out._truncatedKeys = Object.keys(record).length - MAX_OBJECT_KEYS;
    }

    return out;
  } finally {
    seen.delete(value);
  }
}

export function sanitizeLogMeta(
  meta?: Record<string, unknown>,
): Record<string, unknown> {
  if (!meta) {
    return {};
  }
  const sanitized = sanitizeLogValue(meta, 0);
  if (sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)) {
    return sanitized as Record<string, unknown>;
  }
  return {};
}
