export function isSafeHttpUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return false;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return 'Not specified';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return 'Not specified';
  return parsed.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return 'Unknown';
  return parsed.toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function formatDeadlineCountdown(
  iso: string | null | undefined,
  referenceNow: Date = new Date(),
): { label: string; isUrgent: boolean; isPassed: boolean } {
  if (!iso) {
    return { label: 'No deadline listed', isUrgent: false, isPassed: false };
  }
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return { label: 'Invalid date', isUrgent: false, isPassed: false };
  }
  const diffMs = parsed.getTime() - referenceNow.getTime();
  if (diffMs <= 0) {
    return {
      label: `Deadline passed (${formatShortDate(iso)})`,
      isUrgent: false,
      isPassed: true,
    };
  }
  const daysRemaining = Math.ceil(diffMs / (24 * 60 * 60 * 1000));
  if (daysRemaining <= 14) {
    return {
      label: `Due in ${daysRemaining}d · ${formatShortDate(iso)}`,
      isUrgent: true,
      isPassed: false,
    };
  }
  return {
    label: `Due ${formatShortDate(iso)}`,
    isUrgent: false,
    isPassed: false,
  };
}

export function formatStaleReasonLabel(reason: string): string {
  switch (reason) {
    case 'PROFILE_CHANGED':
      return 'Your CV or preferences changed since this evaluation';
    case 'OPPORTUNITY_CHANGED':
      return 'The opportunity posting details changed since this evaluation';
    case 'DEADLINE_PASSED':
      return 'Application deadline has passed';
    case 'SCORING_VERSION_CHANGED':
      return 'Scoring engine version updated';
    case 'PROMPT_VERSION_CHANGED':
      return 'Semantic prompt version updated';
    case 'MODEL_CHANGED':
      return 'Configured AI model changed';
    case 'AI_FALLBACK_PENDING':
      return 'Previous AI semantic step fell back to deterministic scoring';
    default:
      return reason;
  }
}

export function formatEnumLabel(value: string | null | undefined): string {
  if (!value) return 'Unknown';
  return value
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ');
}

export function formatComponentName(key: string): string {
  switch (key) {
    case 'structuredSkillAlignment':
      return 'Structured Skills';
    case 'keywordOverlap':
      return 'Keyword Overlap';
    case 'preferenceAlignment':
      return 'Preference Alignment';
    case 'lifecycleSignal':
      return 'Lifecycle Signal';
    case 'semanticProjectExperience':
      return 'AI Project & Experience Alignment';
    case 'semanticDomainResearch':
      return 'AI Domain & Research Alignment';
    default:
      return key;
  }
}
