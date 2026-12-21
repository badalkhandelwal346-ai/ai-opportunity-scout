import type {
  NormalizedOpportunityInput,
  SOURCE_PROVIDER_VALUES,
} from '../validators/opportunity.validator.js';

export type SourceProvider = (typeof SOURCE_PROVIDER_VALUES)[number];

export interface SourceMetadata {
  id: string;
  sourceKey: string;
  name: string;
  provider: SourceProvider;
  baseUrl: string | null;
  boardUrl: string | null;
  pollIntervalMinutes: number;
  config: Record<string, unknown> | null;
}

export interface HttpResponseResult {
  status: number;
  headers: Headers;
  url: string;
  bodyText: string;
  byteLength: number;
}

export interface IngestionHttpRequestOptions {
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxResponseBytes?: number;
  signal?: AbortSignal;
  allowedHosts?: readonly string[];
  allowHttp?: boolean;
  maxRedirects?: number;
}

export interface IngestionHttpClientLike {
  fetchText(url: string, options?: IngestionHttpRequestOptions): Promise<HttpResponseResult>;
  fetchJson<T = unknown>(
    url: string,
    options?: IngestionHttpRequestOptions,
  ): Promise<{ data: T; response: HttpResponseResult }>;
}

export interface HostRateLimitPolicy {
  maxConcurrent?: number;
  minDelayMs?: number;
}

export interface AdapterExecutionContext {
  httpClient: IngestionHttpClientLike;
  now?: Date;
  signal?: AbortSignal;
}

export interface AdapterFetchResult<TRaw = unknown> {
  items: TRaw[];
  completedCompletely: boolean;
  fetchedCount: number;
  skippedOrFailedPages?: number;
  warnings?: string[];
}

export type CanonicalOpportunityCandidate = Omit<
  NormalizedOpportunityInput,
  'sourceId' | 'externalId'
>;

export type AdapterNormalizeOutcome =
  | {
      kind: 'opportunity';
      externalId: string;
      input: CanonicalOpportunityCandidate;
    }
  | {
      kind: 'filtered';
      externalId?: string;
      reason: string;
    }
  | {
      kind: 'invalid';
      externalId?: string;
      reason: string;
    };

/**
 * Contract implemented by every independent opportunity source adapter.
 * Keeps provider pagination, authentication headers, and payload parsing isolated
 * while emitting canonical candidates validated against Zod at the ingestion boundary.
 */
export interface OpportunitySourceAdapter<TRaw = unknown> {
  readonly provider: SourceProvider;
  fetchPublishedRecords(
    source: SourceMetadata,
    ctx: AdapterExecutionContext,
  ): Promise<AdapterFetchResult<TRaw>>;
  extractExternalId(rawRecord: TRaw): string | null;
  normalizeRecord(
    rawRecord: TRaw,
    source: SourceMetadata,
  ): AdapterNormalizeOutcome | Promise<AdapterNormalizeOutcome>;
}

export interface SourceIngestionItemError {
  externalId: string | null;
  code: string;
  message: string;
}

export interface SourceIngestionSummary {
  runId: string;
  sourceId: string;
  sourceKey: string;
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED';
  completedCompletely: boolean;
  startedAt: Date;
  finishedAt: Date;
  durationMs: number;
  fetchedCount: number;
  createdCount: number;
  updatedCount: number;
  mergedCount: number;
  skippedCount: number;
  failedCount: number;
  invalidCount: number;
  markedMissingCount: number;
  itemErrors: SourceIngestionItemError[];
  errorCode: string | null;
  errorSummary: string | null;
}
