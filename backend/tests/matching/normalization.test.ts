import { describe, expect, it } from 'vitest';
import {
  assertValidClock,
  canonicalizeDegreeToken,
  canonicalizeSkill,
  containsCanonicalTermInText,
  normalizeKeywordTerm,
} from '../../src/matching/normalization.js';

describe('M4.2.2 matching normalization helpers', () => {
  it('validates injected clock strictly and throws TypeError on invalid Date', () => {
    const valid = new Date('2026-12-23T00:00:00.000Z');
    const cloned = assertValidClock(valid);
    expect(cloned.toISOString()).toBe('2026-12-23T00:00:00.000Z');
    expect(cloned).not.toBe(valid);

    expect(() => assertValidClock(new Date('invalid-date'))).toThrow(TypeError);
    expect(() => assertValidClock(null)).toThrow(TypeError);
    expect(() => assertValidClock(undefined)).toThrow(TypeError);
    expect(() => assertValidClock('2026-12-23')).toThrow(TypeError);
  });

  it('canonicalizes known skill aliases while preserving technical punctuation', () => {
    expect(canonicalizeSkill('TS')).toBe('typescript');
    expect(canonicalizeSkill('TypeScript')).toBe('typescript');
    expect(canonicalizeSkill('Postgres')).toBe('postgresql');
    expect(canonicalizeSkill('Node.js')).toBe('node.js');
    expect(canonicalizeSkill('NodeJS')).toBe('node.js');
    expect(canonicalizeSkill('K8s')).toBe('kubernetes');
    expect(canonicalizeSkill('C++')).toBe('cpp');
    expect(canonicalizeSkill('C#')).toBe('csharp');
    expect(canonicalizeSkill('.NET')).toBe('dotnet');
    expect(canonicalizeSkill('C')).toBe('c');
    expect(canonicalizeSkill('R')).toBe('r');
  });

  it('excludes standalone generic stop terms while allowing multi-word phrases and safe C/R skills', () => {
    expect(normalizeKeywordTerm('AI', false)).toBeNull();
    expect(normalizeKeywordTerm('data', false)).toBeNull();
    expect(normalizeKeywordTerm('Research', false)).toBeNull();
    expect(normalizeKeywordTerm('Engineering', false)).toBeNull();

    // Multi-word technical phrases remain specific
    expect(normalizeKeywordTerm('Machine Learning', false)).toBe('machine learning');
    expect(normalizeKeywordTerm('Distributed Systems', false)).toBe('distributed systems');

    // Single-letter languages are allowed only for skills/project technologies
    expect(normalizeKeywordTerm('C', true)).toBe('c');
    expect(normalizeKeywordTerm('R', true)).toBe('r');
    expect(normalizeKeywordTerm('C', false)).toBeNull();
    expect(normalizeKeywordTerm('x', true)).toBeNull();
  });

  it('enforces strict token boundaries for C, C++, C#, .NET, Java, JavaScript, R, and R&D', () => {
    expect(containsCanonicalTermInText('Seeking C, Python developer', 'c')).toBe(true);
    expect(containsCanonicalTermInText('Seeking C/C++ engineer', 'c')).toBe(true);
    expect(containsCanonicalTermInText('Seeking C++ engineer', 'c')).toBe(false);
    expect(containsCanonicalTermInText('Seeking C# engineer', 'c')).toBe(false);
    expect(containsCanonicalTermInText('Working with C-suite stakeholders', 'c')).toBe(false);

    expect(containsCanonicalTermInText('Seeking C++ engineer', 'cpp')).toBe(true);
    expect(containsCanonicalTermInText('Seeking C# and .NET developer', 'csharp')).toBe(true);
    expect(containsCanonicalTermInText('Seeking C# and .NET developer', 'dotnet')).toBe(true);
    expect(containsCanonicalTermInText('Visit C#/.NET Core portal', 'dotnet')).toBe(true);
    expect(containsCanonicalTermInText('Apply on example.net portal', 'dotnet')).toBe(false);

    expect(containsCanonicalTermInText('JavaScript frontend role', 'java')).toBe(false);
    expect(containsCanonicalTermInText('Java 17 backend role', 'java')).toBe(true);
    expect(containsCanonicalTermInText('JavaScript frontend role', 'javascript')).toBe(true);

    expect(containsCanonicalTermInText('Statistical modeling in R and Python', 'r')).toBe(true);
    expect(containsCanonicalTermInText('Join our R&D software lab', 'r')).toBe(false);
    expect(containsCanonicalTermInText('Join our R & D software lab', 'r')).toBe(false);

    expect(containsCanonicalTermInText('Build distributed   systems at scale', 'distributed systems')).toBe(true);
    expect(containsCanonicalTermInText('Distribute systems cleanly', 'distributed systems')).toBe(false);

    // Go / Golang: preserve Golang in prose while avoiding ordinary English "go" false positives
    expect(canonicalizeSkill('Go')).toBe('go');
    expect(canonicalizeSkill('Golang')).toBe('go');
    expect(containsCanonicalTermInText('Seeking a Golang systems intern', 'go')).toBe(true);
    expect(containsCanonicalTermInText('Build reliable services with Golang.', 'go')).toBe(true);
    expect(containsCanonicalTermInText('You will go through onboarding and go beyond expectations.', 'go')).toBe(false);
    expect(containsCanonicalTermInText('Go beyond conventional engineering limits.', 'go')).toBe(false);
  });

  it('conservatively canonicalizes recognizable degree tokens and preserves ambiguity', () => {
    expect(canonicalizeDegreeToken('B.Tech')).toBe('BACHELORS');
    expect(canonicalizeDegreeToken('B.Tech in Computer Science')).toBe('BACHELORS');
    expect(canonicalizeDegreeToken('B.Sc.')).toBe('BACHELORS');
    expect(canonicalizeDegreeToken('Bachelor of Engineering')).toBe('BACHELORS');
    expect(canonicalizeDegreeToken('M.Sc.')).toBe('MASTERS');
    expect(canonicalizeDegreeToken('Master of Technology')).toBe('MASTERS');
    expect(canonicalizeDegreeToken('Ph.D.')).toBe('PHD');
    expect(canonicalizeDegreeToken('PhD in Robotics')).toBe('PHD');
    expect(canonicalizeDegreeToken('Postdoctoral Fellow')).toBe('POSTDOC');

    // Ambiguous, hybrid, or non-mapped qualifications remain UNKNOWN
    expect(canonicalizeDegreeToken('B.Tech + M.Tech Dual Degree')).toBe('UNKNOWN');
    expect(canonicalizeDegreeToken('Integrated M.Sc.')).toBe('UNKNOWN');
    expect(canonicalizeDegreeToken('PG Diploma in Data Science')).toBe('UNKNOWN');
    expect(canonicalizeDegreeToken('Certificate Program')).toBe('UNKNOWN');
    expect(canonicalizeDegreeToken('Be fluent in Python')).toBe('UNKNOWN');
    expect(canonicalizeDegreeToken('OTHER')).toBe('UNKNOWN');
  });
});
