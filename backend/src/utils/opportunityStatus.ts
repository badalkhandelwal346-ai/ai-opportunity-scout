export type CanonicalOpportunityStatus = 'OPEN' | 'CLOSED' | 'EXPIRED' | 'UNKNOWN';
export type SourceAvailabilityStatus = 'ACTIVE' | 'MISSING' | 'CLOSED' | 'ERROR';
export type RunExecutionStatus = 'RUNNING' | 'SUCCESS' | 'PARTIAL' | 'FAILED';

export interface OpportunityTransitionInput {
  currentStatus: CanonicalOpportunityStatus;
  applicationDeadline: Date | null;
  now?: Date;
  explicitClosureEvidence?: boolean;
  explicitReopenEvidence?: boolean;
}

export interface OpportunityTransitionResult {
  nextStatus: CanonicalOpportunityStatus;
  reason: string;
  changed: boolean;
}

/**
 * Explicit canonical opportunity status transition rules:
 * 1. Explicit closure evidence transitions OPEN/UNKNOWN -> CLOSED.
 * 2. A passed applicationDeadline transitions OPEN/UNKNOWN -> EXPIRED.
 * 3. CLOSED or EXPIRED records are NEVER reopened merely by feed reappearance;
 *    reopening requires `explicitReopenEvidence: true` and a non-expired deadline.
 * 4. Disappearance from one feed is handled at the source-record level, not via
 *    immediate automatic closure of the canonical opportunity.
 */
export function evaluateOpportunityStatusTransition(
  input: OpportunityTransitionInput,
): OpportunityTransitionResult {
  const now = input.now ?? new Date();
  const isDeadlinePassed =
    input.applicationDeadline !== null && input.applicationDeadline.getTime() <= now.getTime();

  if (input.currentStatus === 'CLOSED' || input.currentStatus === 'EXPIRED') {
    if (input.explicitReopenEvidence && !input.explicitClosureEvidence && !isDeadlinePassed) {
      return {
        nextStatus: 'OPEN',
        reason: 'EXPLICIT_REOPEN',
        changed: true,
      };
    }

    return {
      nextStatus: input.currentStatus,
      reason:
        input.currentStatus === 'CLOSED'
          ? 'PRESERVED_CLOSED_WITHOUT_EXPLICIT_REOPEN'
          : 'PRESERVED_EXPIRED_WITHOUT_EXPLICIT_REOPEN',
      changed: false,
    };
  }

  if (input.explicitClosureEvidence) {
    return {
      nextStatus: 'CLOSED',
      reason: 'EXPLICIT_CLOSURE',
      changed: true,
    };
  }

  if (isDeadlinePassed) {
    return {
      nextStatus: 'EXPIRED',
      reason: 'DEADLINE_PASSED',
      changed: true,
    };
  }

  if (input.currentStatus === 'UNKNOWN' && input.explicitReopenEvidence) {
    return {
      nextStatus: 'OPEN',
      reason: 'EXPLICIT_REOPEN',
      changed: true,
    };
  }

  return {
    nextStatus: input.currentStatus,
    reason: 'UNCHANGED',
    changed: false,
  };
}

export interface SourceObservationInput {
  currentAvailability: SourceAvailabilityStatus;
  currentConsecutiveMissingRuns: number;
  runStatus: RunExecutionStatus;
  completedCompletely: boolean;
  seenInRun: boolean;
  explicitlyClosedInSource?: boolean;
  missingThreshold?: number;
}

export interface SourceObservationResult {
  nextAvailability: SourceAvailabilityStatus;
  nextConsecutiveMissingRuns: number;
  ignoredIncompleteRun: boolean;
}

export const DEFAULT_MISSING_RUN_THRESHOLD = 2;

/**
 * Evaluates a single source record observation for an ingestion run.
 *
 * Safeguards:
 * - Failed or incomplete runs (`runStatus !== 'SUCCESS'` or `completedCompletely !== true`)
 *   NEVER increment missing counters and NEVER mark records `MISSING` or `CLOSED`.
 * - Missing from a single successful complete run increments `consecutiveMissingRuns` to 1
 *   while leaving availability `ACTIVE`; repeated clean omissions (`>= missingThreshold`)
 *   transition availability to `MISSING`.
 */
export function evaluateSourceRecordObservation(
  input: SourceObservationInput,
): SourceObservationResult {
  const threshold = input.missingThreshold ?? DEFAULT_MISSING_RUN_THRESHOLD;

  if (input.runStatus !== 'SUCCESS' || !input.completedCompletely) {
    return {
      nextAvailability: input.currentAvailability,
      nextConsecutiveMissingRuns: input.currentConsecutiveMissingRuns,
      ignoredIncompleteRun: true,
    };
  }

  if (input.seenInRun) {
    if (input.explicitlyClosedInSource) {
      return {
        nextAvailability: 'CLOSED',
        nextConsecutiveMissingRuns: 0,
        ignoredIncompleteRun: false,
      };
    }
    return {
      nextAvailability: 'ACTIVE',
      nextConsecutiveMissingRuns: 0,
      ignoredIncompleteRun: false,
    };
  }

  const nextMissing = input.currentConsecutiveMissingRuns + 1;
  if (nextMissing >= threshold) {
    return {
      nextAvailability: 'MISSING',
      nextConsecutiveMissingRuns: nextMissing,
      ignoredIncompleteRun: false,
    };
  }

  return {
    nextAvailability: input.currentAvailability,
    nextConsecutiveMissingRuns: nextMissing,
    ignoredIncompleteRun: false,
  };
}
