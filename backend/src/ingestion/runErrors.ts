import { ZodError } from 'zod';
import { AppError, BadRequestError, NotFoundError } from '../utils/appError.js';
import { redactSensitiveText } from '../utils/redaction.js';
import { IngestionHttpError } from './httpClient.js';

export const MAX_INGESTION_ERROR_SUMMARY_LENGTH = 500;

export type IngestionFailureCategory =
  | 'PROVIDER_FAILURE'
  | 'VALIDATION_FAILURE'
  | 'DATABASE_FAILURE'
  | 'LEASE_EXPIRED'
  | 'SHUTDOWN_CANCELLED'
  | 'CONFIGURATION_FAILURE'
  | 'EXECUTION_CONFLICT'
  | 'UNKNOWN';

export type IngestionRunErrorCode =
  | 'SOURCE_NOT_FOUND'
  | 'UNSUPPORTED_PROVIDER'
  | 'INVALID_SOURCE_CONFIG'
  | 'PROVIDER_HTTP_ERROR'
  | 'PROVIDER_RATE_LIMITED'
  | 'PROVIDER_RESPONSE_INVALID'
  | 'PERSISTENCE_ERROR'
  | 'PARTIAL_ITEM_FAILURES'
  | 'INCOMPLETE_FETCH'
  | 'SOURCE_DISABLED'
  | 'SOURCE_INGESTION_IN_PROGRESS'
  | 'EXECUTION_ABORTED'
  | 'UNEXPECTED_ERROR';

export class IngestionExecutionAbortedError extends AppError {
  constructor(message = 'Ingestion execution aborted due to cancellation or shutdown.') {
    super(message, 499, 'EXECUTION_ABORTED');
  }
}

export interface ClassifiedIngestionError {
  code: IngestionRunErrorCode;
  message: string;
}

/**
 * Redacts credentials, bearer tokens, URL userinfo, cookies, and secret parameters from
 * error messages and truncates output before persistence or external reporting.
 */
export function sanitizeIngestionErrorMessage(
  error: unknown,
  fallback = 'Ingestion failed unexpectedly.',
): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : fallback;

  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) {
    return fallback;
  }

  const sanitized = redactSensitiveText(collapsed, MAX_INGESTION_ERROR_SUMMARY_LENGTH);

  return sanitized.length > MAX_INGESTION_ERROR_SUMMARY_LENGTH
    ? `${sanitized.slice(0, MAX_INGESTION_ERROR_SUMMARY_LENGTH - 3)}...`
    : sanitized;
}

/**
 * Maps stored or runtime ingestion error codes into consistent operational diagnostic categories.
 */
export function classifyIngestionFailureCategory(
  errorCode: string | null | undefined,
): IngestionFailureCategory | null {
  if (!errorCode || !errorCode.trim()) {
    return null;
  }

  switch (errorCode.trim().toUpperCase()) {
    case 'PROVIDER_HTTP_ERROR':
    case 'PROVIDER_RATE_LIMITED':
    case 'INCOMPLETE_FETCH':
      return 'PROVIDER_FAILURE';
    case 'PROVIDER_RESPONSE_INVALID':
    case 'PARTIAL_ITEM_FAILURES':
    case 'VALIDATION_ERROR':
    case 'ADAPTER_INVALID_RECORD':
      return 'VALIDATION_FAILURE';
    case 'PERSISTENCE_ERROR':
      return 'DATABASE_FAILURE';
    case 'EXECUTION_LEASE_EXPIRED':
    case 'LEGACY_STALE_RUN_RECOVERED':
      return 'LEASE_EXPIRED';
    case 'EXECUTION_ABORTED':
    case 'SHUTDOWN_ABORTED':
      return 'SHUTDOWN_CANCELLED';
    case 'INVALID_SOURCE_CONFIG':
    case 'UNSUPPORTED_PROVIDER':
    case 'SOURCE_DISABLED':
    case 'SOURCE_NOT_FOUND':
      return 'CONFIGURATION_FAILURE';
    case 'SOURCE_INGESTION_IN_PROGRESS':
      return 'EXECUTION_CONFLICT';
    default:
      return 'UNKNOWN';
  }
}

function isPrismaPersistenceError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;

  if (
    error.name.startsWith('PrismaClient') ||
    error.name === 'PersistenceError'
  ) {
    return true;
  }

  const maybeCode = (error as { code?: unknown }).code;
  if (typeof maybeCode === 'string' && /^P\d{4}$/.test(maybeCode)) {
    return true;
  }

  return false;
}

/**
 * Classifies arbitrary ingestion errors into safe, bounded domain error codes without
 * exposing secrets, credentials, or raw database internals.
 */
export function classifyIngestionError(error: unknown): ClassifiedIngestionError {
  if (error instanceof IngestionHttpError) {
    if (error.code === 'REQUEST_ABORTED') {
      return {
        code: 'EXECUTION_ABORTED',
        message: sanitizeIngestionErrorMessage(error),
      };
    }
    if (error.code === 'HTTP_RATE_LIMITED') {
      return {
        code: 'PROVIDER_RATE_LIMITED',
        message: sanitizeIngestionErrorMessage(error),
      };
    }
    if (error.code === 'INVALID_JSON' || error.code === 'RESPONSE_TOO_LARGE') {
      return {
        code: 'PROVIDER_RESPONSE_INVALID',
        message: sanitizeIngestionErrorMessage(error),
      };
    }
    if (error.code === 'INVALID_REQUEST_URL' || error.code === 'SSRF_BLOCKED') {
      return {
        code: 'INVALID_SOURCE_CONFIG',
        message: sanitizeIngestionErrorMessage(error),
      };
    }
    return {
      code: 'PROVIDER_HTTP_ERROR',
      message: sanitizeIngestionErrorMessage(error),
    };
  }

  if (error instanceof NotFoundError) {
    if (error.code === 'SOURCE_NOT_FOUND') {
      return {
        code: 'SOURCE_NOT_FOUND',
        message: sanitizeIngestionErrorMessage(error),
      };
    }
    return {
      code: 'PERSISTENCE_ERROR',
      message: sanitizeIngestionErrorMessage(error),
    };
  }

  if (error instanceof IngestionExecutionAbortedError) {
    return {
      code: 'EXECUTION_ABORTED',
      message: sanitizeIngestionErrorMessage(error),
    };
  }

  if (error instanceof AppError) {
    if (error.code === 'EXECUTION_ABORTED' || error.code === 'SHUTDOWN_ABORTED') {
      return {
        code: 'EXECUTION_ABORTED',
        message: sanitizeIngestionErrorMessage(error),
      };
    }
    if (error.code === 'UNSUPPORTED_SOURCE_PROVIDER') {
      return {
        code: 'UNSUPPORTED_PROVIDER',
        message: sanitizeIngestionErrorMessage(error),
      };
    }
    if (
      error.code.startsWith('INVALID_') ||
      error.code === 'UNKNOWN_SOURCE_PROVIDER' ||
      error.code === 'ADAPTER_PROVIDER_CONFLICT' ||
      error.code.includes('PROHIBITED_ENDPOINT') ||
      error.code.includes('UNTRUSTED_BASE_URL')
    ) {
      return {
        code: 'INVALID_SOURCE_CONFIG',
        message: sanitizeIngestionErrorMessage(error),
      };
    }
    if (
      error.code.includes('MALFORMED') ||
      error.code.includes('INVALID_XML') ||
      error.code.includes('INVALID_MANIFEST') ||
      error.code.includes('INVALID_RESPONSE')
    ) {
      return {
        code: 'PROVIDER_RESPONSE_INVALID',
        message: sanitizeIngestionErrorMessage(error),
      };
    }
    if (error.code === 'SOURCE_DISABLED') {
      return {
        code: 'SOURCE_DISABLED',
        message: sanitizeIngestionErrorMessage(error),
      };
    }
    if (error.code === 'SOURCE_INGESTION_IN_PROGRESS') {
      return {
        code: 'SOURCE_INGESTION_IN_PROGRESS',
        message: sanitizeIngestionErrorMessage(error),
      };
    }
  }

  if (error instanceof ZodError) {
    const issueSummary = error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
      .join('; ');
    return {
      code: 'PROVIDER_RESPONSE_INVALID',
      message: sanitizeIngestionErrorMessage(issueSummary || error.message),
    };
  }

  if (error instanceof BadRequestError) {
    return {
      code: 'INVALID_SOURCE_CONFIG',
      message: sanitizeIngestionErrorMessage(error),
    };
  }

  if (isPrismaPersistenceError(error)) {
    return {
      code: 'PERSISTENCE_ERROR',
      message: sanitizeIngestionErrorMessage(
        error,
        'Database persistence error occurred during ingestion.',
      ),
    };
  }

  return {
    code: 'UNEXPECTED_ERROR',
    message: sanitizeIngestionErrorMessage(error),
  };
}
