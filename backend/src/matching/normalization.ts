import type { DegreeLevel } from '../generated/prisma/enums.js';
import type { CanonicalDegreeToken } from './types.js';

const SKILL_SYNONYM_MAP: Readonly<Record<string, string>> = {
  ts: 'typescript',
  typescript: 'typescript',
  js: 'javascript',
  javascript: 'javascript',
  ecmascript: 'javascript',
  py: 'python',
  python: 'python',
  python3: 'python',
  postgres: 'postgresql',
  postgresql: 'postgresql',
  psql: 'postgresql',
  node: 'node.js',
  nodejs: 'node.js',
  'node.js': 'node.js',
  'node js': 'node.js',
  reactjs: 'react',
  'react.js': 'react',
  react: 'react',
  nextjs: 'next.js',
  'next.js': 'next.js',
  'next js': 'next.js',
  vuejs: 'vue.js',
  'vue.js': 'vue.js',
  vue: 'vue.js',
  k8s: 'kubernetes',
  kubernetes: 'kubernetes',
  'c++': 'cpp',
  cpp: 'cpp',
  'c#': 'csharp',
  csharp: 'csharp',
  '.net': 'dotnet',
  dotnet: 'dotnet',
  golang: 'go',
  go: 'go',
  'tailwind css': 'tailwind css',
  tailwindcss: 'tailwind css',
  tailwind: 'tailwind css',
  aws: 'aws',
  'amazon web services': 'aws',
  gcp: 'gcp',
  'google cloud': 'gcp',
  'google cloud platform': 'gcp',
  graphql: 'graphql',
  'graph ql': 'graphql',
};

const TEXT_SEARCH_VARIANTS: Readonly<Record<string, readonly string[]>> = {
  cpp: ['c++', 'cpp'],
  csharp: ['c#', 'csharp'],
  dotnet: ['.net', 'dotnet'],
  'node.js': ['node.js', 'nodejs', 'node js'],
  'next.js': ['next.js', 'nextjs', 'next js'],
  'vue.js': ['vue.js', 'vuejs'],
  'tailwind css': ['tailwind css', 'tailwindcss'],
  postgresql: ['postgresql', 'postgres'],
  kubernetes: ['kubernetes', 'k8s'],
  typescript: ['typescript'],
  javascript: ['javascript'],
  python: ['python'],
  react: ['react', 'reactjs', 'react.js'],
  aws: ['aws', 'amazon web services'],
  gcp: ['gcp', 'google cloud', 'google cloud platform'],
  graphql: ['graphql'],
  go: ['golang'],
};

/**
 * Standalone generic tokens excluded from lexical keywordOverlap so broad words
 * such as "AI", "data", "research", and "engineering" never inflate scores on their own.
 */
export const GENERIC_STOP_TERMS: ReadonlySet<string> = new Set([
  'ai',
  'ml',
  'dl',
  'data',
  'research',
  'engineering',
  'engineer',
  'engineers',
  'software',
  'computer',
  'science',
  'sciences',
  'systems',
  'system',
  'tech',
  'technology',
  'technologies',
  'development',
  'developer',
  'developers',
  'intern',
  'internship',
  'internships',
  'fellowship',
  'fellowships',
  'fellow',
  'student',
  'students',
  'project',
  'projects',
  'work',
  'experience',
  'analysis',
  'analytics',
  'design',
  'management',
  'team',
  'teams',
  'cloud',
  'web',
  'code',
  'coding',
  'programming',
  'learning',
  'model',
  'models',
  'platform',
  'platforms',
  'api',
  'apis',
  'tool',
  'tools',
  'other',
  'general',
  'computing',
  'applied',
  'technical',
]);

const SINGLE_LETTER_ALLOWED_LANGUAGES: ReadonlySet<string> = new Set(['c', 'r']);

const DEGREE_LEVEL_VALUES: ReadonlySet<DegreeLevel> = new Set([
  'HIGH_SCHOOL',
  'ASSOCIATE',
  'BACHELORS',
  'MASTERS',
  'PHD',
  'POSTDOC',
  'OTHER',
]);

const EXACT_DEGREE_MAPPINGS: Readonly<Record<string, DegreeLevel>> = {
  // HIGH_SCHOOL
  'high school': 'HIGH_SCHOOL',
  'secondary school': 'HIGH_SCHOOL',
  'senior secondary': 'HIGH_SCHOOL',
  'higher secondary': 'HIGH_SCHOOL',
  '12th': 'HIGH_SCHOOL',
  '10+2': 'HIGH_SCHOOL',
  'a-levels': 'HIGH_SCHOOL',
  'a levels': 'HIGH_SCHOOL',
  'ib diploma': 'HIGH_SCHOOL',

  // ASSOCIATE
  associate: 'ASSOCIATE',
  'associate degree': 'ASSOCIATE',
  associates: 'ASSOCIATE',
  aa: 'ASSOCIATE',
  as: 'ASSOCIATE',
  aas: 'ASSOCIATE',

  // BACHELORS
  bachelor: 'BACHELORS',
  bachelors: 'BACHELORS',
  "bachelor's": 'BACHELORS',
  btech: 'BACHELORS',
  'b.tech': 'BACHELORS',
  'b tech': 'BACHELORS',
  'b.e': 'BACHELORS',
  'b e': 'BACHELORS',
  bs: 'BACHELORS',
  'b.s': 'BACHELORS',
  bsc: 'BACHELORS',
  'b.sc': 'BACHELORS',
  'b sc': 'BACHELORS',
  ba: 'BACHELORS',
  'b.a': 'BACHELORS',
  bca: 'BACHELORS',
  beng: 'BACHELORS',
  'b.eng': 'BACHELORS',
  undergraduate: 'BACHELORS',

  // MASTERS
  master: 'MASTERS',
  masters: 'MASTERS',
  "master's": 'MASTERS',
  mtech: 'MASTERS',
  'm.tech': 'MASTERS',
  'm tech': 'MASTERS',
  ms: 'MASTERS',
  'm.s': 'MASTERS',
  msc: 'MASTERS',
  'm.sc': 'MASTERS',
  'm sc': 'MASTERS',
  ma: 'MASTERS',
  'm.a': 'MASTERS',
  'm.e': 'MASTERS',
  meng: 'MASTERS',
  'm.eng': 'MASTERS',
  mca: 'MASTERS',
  mba: 'MASTERS',
  postgraduate: 'MASTERS',

  // PHD
  phd: 'PHD',
  'ph.d': 'PHD',
  'ph d': 'PHD',
  doctorate: 'PHD',
  doctoral: 'PHD',
  dphil: 'PHD',
  'd.phil': 'PHD',

  // POSTDOC
  postdoc: 'POSTDOC',
  postdoctoral: 'POSTDOC',
  'post-doctoral': 'POSTDOC',
  'postdoctoral fellow': 'POSTDOC',
};

const AMBIGUOUS_COMPOUND_DEGREE_PATTERN =
  /\b(?:dual|integrated|joint|diploma|certificate|pgdm|pgd)\b|\+/i;

const PREFIX_DEGREE_PATTERNS: ReadonlyArray<readonly [RegExp, DegreeLevel]> = [
  [/^bachelor(?:'s)?\s+of\b/i, 'BACHELORS'],
  [/^b\.?\s*tech(?:\s+in\b|\s*\(|$)/i, 'BACHELORS'],
  [/^b\.?\s*sc(?:\s+in\b|\s*\(|$)/i, 'BACHELORS'],
  [/^b\.?\s*s\.(?:\s+in\b|\s*\(|$)/i, 'BACHELORS'],
  [/^b\.?\s*e\.(?:\s+in\b|\s*\(|$)/i, 'BACHELORS'],
  [/^b\.?\s*eng(?:\s+in\b|\s*\(|$)/i, 'BACHELORS'],
  [/^master(?:'s)?\s+of\b/i, 'MASTERS'],
  [/^m\.?\s*tech(?:\s+in\b|\s*\(|$)/i, 'MASTERS'],
  [/^m\.?\s*sc(?:\s+in\b|\s*\(|$)/i, 'MASTERS'],
  [/^m\.?\s*s\.(?:\s+in\b|\s*\(|$)/i, 'MASTERS'],
  [/^m\.?\s*eng(?:\s+in\b|\s*\(|$)/i, 'MASTERS'],
  [/^ph\.?\s*d\.?(?:\s+in\b|\s*\(|$)/i, 'PHD'],
  [/^doctor\s+of\s+philosophy\b/i, 'PHD'],
  [/^post-?\s*doctoral\b/i, 'POSTDOC'],
];

/**
 * Validates that an injected evaluation timestamp is a non-NaN Date instance.
 * Never defaults to wall-clock time inside the pure engine.
 */
export function assertValidClock(now: unknown): Date {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new TypeError('Evaluation timestamp (now) must be a valid Date instance.');
  }
  return new Date(now.getTime());
}

export function parseOptionalDate(
  value: Date | string | null | undefined,
): { valid: boolean; date: Date | null } {
  if (value === null || value === undefined) {
    return { valid: true, date: null };
  }

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      return { valid: false, date: null };
    }
    return { valid: true, date: new Date(value.getTime()) };
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return { valid: true, date: null };
    }
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      return { valid: false, date: null };
    }
    return { valid: true, date: parsed };
  }

  return { valid: false, date: null };
}

export function collapseText(value: string | null | undefined): string {
  if (!value) return '';
  return value.trim().replace(/\s+/g, ' ');
}

/**
 * Normalizes a skill or technology name while preserving technical punctuation
 * (+, #, leading .) before mapping well-known aliases.
 */
export function canonicalizeSkill(value: string | null | undefined): string {
  const collapsed = collapseText(value).toLowerCase();
  if (!collapsed) return '';

  const trimmedOuter = collapsed.replace(/^[,;:()[\]{}'"]+/, '').replace(/[,;:()[\]{}'"]+$/, '');
  if (!trimmedOuter) return '';

  return SKILL_SYNONYM_MAP[trimmedOuter] ?? trimmedOuter;
}

export function isSingleLetterTechnicalSkill(term: string): boolean {
  return term.length === 1 && SINGLE_LETTER_ALLOWED_LANGUAGES.has(term);
}

/**
 * Filters a canonicalized term for lexical keyword overlap scoring.
 * Returns null if excluded as generic noise or invalid short token.
 */
export function normalizeKeywordTerm(
  rawTerm: string | null | undefined,
  allowSingleLetterLanguage: boolean,
): string | null {
  const canonical = canonicalizeSkill(rawTerm);
  if (!canonical) return null;

  if (canonical.length === 1) {
    if (allowSingleLetterLanguage && isSingleLetterTechnicalSkill(canonical)) {
      return canonical;
    }
    return null;
  }

  if (!canonical.includes(' ') && GENERIC_STOP_TERMS.has(canonical)) {
    return null;
  }

  return canonical;
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function preprocessSearchText(rawText: string): string {
  return rawText
    .toLowerCase()
    .replace(/\br\s*&\s*d\b/g, 'r&d')
    .replace(/\s+/g, ' ')
    .trim();
}

function isTokenBoundaryChar(
  ch: string | undefined,
  adjacentCh: string | undefined,
  isStart: boolean,
  variant: string,
): boolean {
  if (ch === undefined) return true;

  // For ".net", disallow alphanumeric, underscore, dot, or hyphen left of "." (prevents "site.net" while allowing "C#/.NET")
  if (isStart && variant.startsWith('.')) {
    return !/[a-z0-9_.-]/.test(ch);
  }

  // Trailing sentence-ending period (followed by whitespace/end/punctuation rather than identifier chars) is a valid right boundary.
  if (!isStart && ch === '.') {
    return adjacentCh === undefined || !/[a-z0-9_+#.-]/.test(adjacentCh);
  }

  // Prevent matching inside compound technical identifiers (e.g. C vs C++, C vs C#, Java vs JavaScript, R vs R&D)
  return !/[a-z0-9_+#.&-]/.test(ch);
}

function matchesVariantAtTokenBoundaries(preprocessedText: string, rawVariant: string): boolean {
  const variant = rawVariant.toLowerCase().trim();
  if (!variant) return false;

  const patternSource = escapeRegexLiteral(variant).replace(/\\ /g, '\\s+');
  const matcher = new RegExp(patternSource, 'g');

  for (const match of preprocessedText.matchAll(matcher)) {
    const startIndex = match.index;
    if (startIndex === undefined) continue;
    const endIndex = startIndex + match[0].length;

    const prevChar = startIndex > 0 ? preprocessedText[startIndex - 1] : undefined;
    const prevPrevChar = startIndex > 1 ? preprocessedText[startIndex - 2] : undefined;
    const nextChar = endIndex < preprocessedText.length ? preprocessedText[endIndex] : undefined;
    const nextNextChar =
      endIndex + 1 < preprocessedText.length ? preprocessedText[endIndex + 1] : undefined;

    if (
      isTokenBoundaryChar(prevChar, prevPrevChar, true, variant) &&
      isTokenBoundaryChar(nextChar, nextNextChar, false, variant)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Checks whether a canonical term appears in raw text under strict token-boundary rules.
 * Keeps C, C++, C#, .NET, Java, JavaScript, R, and R&D strictly separated, and requires
 * contiguous token-boundary matching for multi-word phrases.
 */
export function containsCanonicalTermInText(rawText: string, canonicalTerm: string): boolean {
  if (!rawText || !canonicalTerm) return false;

  const preprocessed = preprocessSearchText(rawText);
  if (!preprocessed) return false;

  const variants = TEXT_SEARCH_VARIANTS[canonicalTerm] ?? [canonicalTerm];
  return variants.some((variant) => matchesVariantAtTokenBoundaries(preprocessed, variant));
}

export function normalizeEnumDegreeLevel(value: string | null | undefined): DegreeLevel | null {
  if (!value) return null;
  const upper = value.trim().toUpperCase() as DegreeLevel;
  return DEGREE_LEVEL_VALUES.has(upper) ? upper : null;
}

/**
 * Conservatively maps recognizable degree tokens/titles into Prisma DegreeLevel values.
 * Ambiguous, dual/integrated, diploma, or unrecognized qualifications return 'UNKNOWN'.
 */
export function canonicalizeDegreeToken(raw: string | null | undefined): CanonicalDegreeToken {
  const collapsed = collapseText(raw);
  if (!collapsed) return 'UNKNOWN';

  const enumMatch = normalizeEnumDegreeLevel(collapsed);
  if (enumMatch && enumMatch !== 'OTHER') {
    return enumMatch;
  }

  if (AMBIGUOUS_COMPOUND_DEGREE_PATTERN.test(collapsed)) {
    return 'UNKNOWN';
  }

  const normalizedKey = collapsed
    .toLowerCase()
    .replace(/\.+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  const exact = EXACT_DEGREE_MAPPINGS[normalizedKey];
  if (exact) {
    return exact;
  }

  for (const [pattern, mapped] of PREFIX_DEGREE_PATTERNS) {
    if (pattern.test(collapsed)) {
      return mapped;
    }
  }

  return 'UNKNOWN';
}
