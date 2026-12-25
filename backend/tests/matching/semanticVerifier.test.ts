import { describe, expect, it } from 'vitest';
import {
  buildEvidenceCatalog,
  verifySemanticOutput,
  type SemanticMatchModelOutput,
} from '../../src/matching/index.js';
import type {
  OpportunityContentDigestInput,
  ProfileContentDigestInput,
} from '../../src/utils/matchingDigests.js';

function createBaseProfile(overrides: Partial<ProfileContentDigestInput> = {}): ProfileContentDigestInput {
  return {
    headline: 'CS Undergraduate',
    summary: 'Interested in systems software.',
    location: 'Bengaluru, India',
    skills: [
      { name: 'TypeScript', category: 'Languages', evidenceType: 'demonstrated' },
      { name: 'Rust', category: 'Languages', evidenceType: 'claimed' },
    ],
    educations: [
      {
        institution: 'NIT Karnataka',
        degree: 'B.Tech',
        fieldOfStudy: 'Computer Science',
        startDate: '2022',
        endDate: '2026',
        description: null,
      },
    ],
    projects: [
      {
        title: 'StreamDB',
        description: 'Built distributed storage layer in TypeScript.',
        technologies: ['TypeScript'],
      },
    ],
    experiences: [
      {
        organization: 'CoreSys',
        role: 'Backend Intern',
        description: 'Implemented TypeScript APIs.',
      },
    ],
    researchWorks: [
      {
        title: 'Consensus Protocols',
        type: 'Paper',
        domain: 'Distributed Systems',
        status: 'Published',
        description: 'Evaluated Raft recovery.',
      },
    ],
    leadershipRoles: [
      {
        organization: 'Systems Club',
        role: 'Lead',
        kind: 'leadership',
        description: 'Organized systems workshops.',
      },
    ],
    interests: [{ name: 'Distributed Systems' }],
    preference: {
      currentDegreeLevel: 'BACHELORS',
      targetGraduationYear: 2026,
      preferredCategories: ['INTERNSHIP'],
    },
    ...overrides,
  };
}

function createBaseOpportunity(
  overrides: Partial<OpportunityContentDigestInput> = {},
): OpportunityContentDigestInput {
  return {
    title: 'Distributed Systems Fellowship',
    description:
      'Build reliable TypeScript and Python distributed systems infrastructure alongside researchers.',
    organization: 'Systems Institute',
    category: 'FELLOWSHIP',
    status: 'OPEN',
    eligibilityCriteria: 'Open to current B.Tech/B.Sc students graduating in 2026.',
    degreeRequirements: ['B.Tech'],
    graduationYears: [2026],
    skills: [{ name: 'TypeScript' }, { name: 'Python' }],
    ...overrides,
  };
}

function createValidModelOutput(
  overrides: Partial<SemanticMatchModelOutput> = {},
): SemanticMatchModelOutput {
  return {
    overallAssessment: 'Strong project and research overlap in distributed TypeScript systems.',
    projectExperienceAlignment: {
      score: 88,
      rationale: 'StreamDB and Backend Intern demonstrate applied TypeScript systems work.',
      profileEvidenceIds: ['P-PRJ-1', 'P-SKL-1'],
      opportunityEvidenceIds: ['O-DESC-1', 'O-SKL-2'],
    },
    domainResearchAlignment: {
      score: 82,
      rationale: 'Published consensus research aligns with fellowship systems focus.',
      profileEvidenceIds: ['P-RES-1', 'P-EDU-1'],
      opportunityEvidenceIds: ['O-DESC-1'],
    },
    proseEligibilityAssessment: {
      status: 'LIKELY_ELIGIBLE',
      rationale: 'B.Tech CS graduating 2026 aligns with stated B.Tech 2026 requirement.',
      profileEvidenceIds: ['P-EDU-1', 'P-PREF'],
      opportunityEvidenceIds: ['O-ELIG'],
    },
    skillEvidenceSignals: [
      {
        skillName: 'TypeScript',
        assessment: 'STRONG',
        rationale: 'Demonstrated in StreamDB project and CoreSys internship.',
        profileEvidenceIds: ['P-SKL-1', 'P-PRJ-1'],
        opportunityEvidenceIds: ['O-SKL-2'],
      },
    ],
    strengths: [
      {
        statement: 'Applied distributed systems project and published consensus work.',
        profileEvidenceIds: ['P-PRJ-1', 'P-RES-1'],
        opportunityEvidenceIds: ['O-DESC-1'],
      },
    ],
    weaknesses: [
      {
        statement: 'Profile projects focus on TypeScript without documented Python experience.',
        profileEvidenceIds: ['P-PRJ-1'],
        opportunityEvidenceIds: ['O-SKL-1'],
      },
    ],
    ...overrides,
  };
}

describe('M4.2.3.2 Semantic Citation & Evidence Verifier', () => {
  it('accepts properly grounded two-sided outputs and records structured VerifiedSemanticEvidenceLink provenance', () => {
    const catalog = buildEvidenceCatalog({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity(),
    });
    const verified = verifySemanticOutput(createValidModelOutput(), catalog);

    expect(verified.projectExperienceAlignment.status).toBe('EVALUATED');
    expect(verified.projectExperienceAlignment.score).toBe(88);
    expect(verified.domainResearchAlignment.status).toBe('EVALUATED');
    expect(verified.domainResearchAlignment.score).toBe(82);
    expect(verified.proseEligibilityAssessment.status).toBe('LIKELY_ELIGIBLE');
    expect(verified.skillEvidenceSignals).toHaveLength(1);
    expect(verified.strengths).toHaveLength(1);
    expect(verified.weaknesses).toHaveLength(1);
    expect(verified.accounting.fabricatedCitationCount).toBe(0);
    expect(verified.accounting.componentGroundingFailures).toBe(0);

    // Every verified link has both profileCitations and opportunityCitations populated
    expect(verified.verifiedEvidenceLinks.length).toBeGreaterThanOrEqual(5);
    for (const link of verified.verifiedEvidenceLinks) {
      expect(link.profileCitations.length).toBeGreaterThanOrEqual(1);
      expect(link.opportunityCitations.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('rejects known catalog IDs disallowed for a specific component (e.g. P-META / O-META / claimed skill in projectExperienceAlignment)', () => {
    const catalog = buildEvidenceCatalog({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity(),
    });

    // Ensure P-META, O-META, and claimed P-SKL-2 (Rust) ARE in the admitted catalog
    expect(catalog.profileMap.has('P-META')).toBe(true);
    expect(catalog.opportunityMap.has('O-META')).toBe(true);
    expect(catalog.profileMap.get('P-SKL-2')?.evidenceType).toBe('claimed');

    // projectExperienceAlignment cites disallowed P-META + P-SKL-2[claimed] and O-DESC-1 (2 invalid among 12 total -> passes global ratio, fails component)
    const verified = verifySemanticOutput(
      createValidModelOutput({
        projectExperienceAlignment: {
          score: 70,
          rationale: 'Based on profile headline and claimed skill.',
          profileEvidenceIds: ['P-META', 'P-SKL-2'],
          opportunityEvidenceIds: ['O-DESC-1'],
        },
      }),
      catalog,
    );

    expect(verified.projectExperienceAlignment.status).toBe('UNAVAILABLE');
    expect(verified.projectExperienceAlignment.score).toBeNull();
    expect(verified.domainResearchAlignment.status).toBe('EVALUATED');
    expect(verified.accounting.fabricatedCitationCount).toBe(2);
    expect(verified.accounting.componentGroundingFailures).toBe(1);
  });

  it('evaluates the same catalog ID independently across components (P-LED-1 valid in strengths, invalid in projectExperienceAlignment)', () => {
    const catalog = buildEvidenceCatalog({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity(),
    });
    expect(catalog.profileMap.has('P-LED-1')).toBe(true);

    const verified = verifySemanticOutput(
      createValidModelOutput({
        projectExperienceAlignment: {
          score: 77,
          rationale: 'Only cites leadership role.',
          profileEvidenceIds: ['P-LED-1'],
          opportunityEvidenceIds: ['O-DESC-1'],
        },
        strengths: [
          {
            statement: 'Led technical systems club workshops.',
            profileEvidenceIds: ['P-LED-1'],
            opportunityEvidenceIds: ['O-DESC-1'],
          },
        ],
      }),
      catalog,
    );

    expect(verified.strengths).toHaveLength(1);
    expect(verified.strengths[0]?.profileCitations.map((c) => c.id)).toEqual(['P-LED-1']);
    expect(verified.projectExperienceAlignment.status).toBe('UNAVAILABLE');
    expect(verified.projectExperienceAlignment.score).toBeNull();
    expect(verified.accounting.fabricatedCitationCount).toBe(1);
  });

  it('handles disallowed citations in strengths, weaknesses, and skillEvidenceSignals (drops offending items & enforces global thresholds)', () => {
    const catalog = buildEvidenceCatalog({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity(),
    });

    // Subcase A: 1 invalid citation across non-alignment items (wrong O-SKL-1 Python for TypeScript signal) -> drops signal, keeps rest
    const singleBadItem = verifySemanticOutput(
      createValidModelOutput({
        skillEvidenceSignals: [
          {
            skillName: 'TypeScript',
            assessment: 'STRONG',
            rationale: 'Wrong opportunity skill citation.',
            profileEvidenceIds: ['P-SKL-1'],
            opportunityEvidenceIds: ['O-SKL-1'], // O-SKL-1 is Python, O-SKL-2 is TypeScript
          },
        ],
      }),
      catalog,
    );
    expect(singleBadItem.skillEvidenceSignals).toHaveLength(0);
    expect(singleBadItem.accounting.droppedSkillSignals).toBe(1);
    expect(singleBadItem.accounting.fabricatedCitationCount).toBe(1);
    expect(singleBadItem.projectExperienceAlignment.status).toBe('EVALUATED');

    // Subcase B: Disallowed IDs across strengths (P-META, O-META), weaknesses (O-META), and unknown skill signal (> 2 invalid -> whole-response reject)
    expect(() =>
      verifySemanticOutput(
        createValidModelOutput({
          skillEvidenceSignals: [
            {
              skillName: 'UnknownSkill',
              assessment: 'STRONG',
              rationale: 'Hallucinated skill.',
              profileEvidenceIds: ['P-SKL-1'],
              opportunityEvidenceIds: ['O-SKL-2'],
            },
          ],
          strengths: [
            {
              statement: 'Headline fit.',
              profileEvidenceIds: ['P-META'],
              opportunityEvidenceIds: ['O-META'],
            },
          ],
          weaknesses: [
            {
              statement: 'Metadata gap.',
              profileEvidenceIds: ['P-PRJ-1'],
              opportunityEvidenceIds: ['O-META'],
            },
          ],
        }),
        catalog,
      ),
    ).toThrowError(/fabricated citation/i);
  });

  it('counts duplicate citation IDs in totalCitedCount and fabricatedCitationCount for thresholds and deduplicates valid citations on output', () => {
    const catalog = buildEvidenceCatalog({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity(),
    });

    // Duplicate valid IDs (4 valid) + 1 invalid O-META => total 5, fabricated 1 (0.2 <= 0.5, 1 <= 2) => passes & deduplicates output
    const dedupCheck = verifySemanticOutput(
      createValidModelOutput({
        projectExperienceAlignment: {
          score: 85,
          rationale: 'Valid alignment.',
          profileEvidenceIds: ['P-PRJ-1', 'P-PRJ-1'],
          opportunityEvidenceIds: ['O-DESC-1', 'O-DESC-1', 'O-META'],
        },
        domainResearchAlignment: {
          score: 80,
          rationale: 'Valid research.',
          profileEvidenceIds: ['P-RES-1'],
          opportunityEvidenceIds: ['O-DESC-1'],
        },
        proseEligibilityAssessment: {
          status: 'UNVERIFIED',
          rationale: 'No prose check needed.',
          profileEvidenceIds: [],
          opportunityEvidenceIds: [],
        },
        skillEvidenceSignals: [],
        strengths: [],
        weaknesses: [],
      }),
      catalog,
    );
    expect(dedupCheck.accounting.totalCitedCount).toBe(7);
    expect(dedupCheck.accounting.fabricatedCitationCount).toBe(1);
    expect(
      dedupCheck.projectExperienceAlignment.profileCitations.map((c) => c.id),
    ).toEqual(['P-PRJ-1']);
    expect(
      dedupCheck.projectExperienceAlignment.opportunityCitations.map((c) => c.id),
    ).toEqual(['O-DESC-1']);

    // Duplicate disallowed IDs repeated 3 times in weaknesses (P-INT-1 is disallowed in weaknesses) -> fabricatedCitationCount = 3 > 2 -> throws AI_UNGROUNDED_OUTPUT
    try {
      verifySemanticOutput(
        createValidModelOutput({
          weaknesses: [
            {
              statement: 'Invalid repeated citation.',
              profileEvidenceIds: ['P-INT-1', 'P-INT-1', 'P-INT-1'],
              opportunityEvidenceIds: ['O-DESC-1'],
            },
          ],
        }),
        catalog,
      );
      expect.unreachable('Expected AI_UNGROUNDED_OUTPUT for 3 duplicate invalid IDs');
    } catch (err) {
      expect(err).toMatchObject({ code: 'AI_UNGROUNDED_OUTPUT', statusCode: 502 });
    }

    // Ratio > 0.5 with duplicates: 2 invalid ('P-META', 'P-META' in strengths) out of 3 total => 2/3 > 0.5 => AI_UNGROUNDED_OUTPUT
    try {
      verifySemanticOutput(
        createValidModelOutput({
          projectExperienceAlignment: {
            score: 0,
            rationale: 'None.',
            profileEvidenceIds: [],
            opportunityEvidenceIds: [],
          },
          domainResearchAlignment: {
            score: 0,
            rationale: 'None.',
            profileEvidenceIds: [],
            opportunityEvidenceIds: [],
          },
          proseEligibilityAssessment: {
            status: 'UNVERIFIED',
            rationale: 'None.',
            profileEvidenceIds: [],
            opportunityEvidenceIds: [],
          },
          skillEvidenceSignals: [],
          strengths: [
            {
              statement: 'Invalid ratio.',
              profileEvidenceIds: ['P-META', 'P-META'],
              opportunityEvidenceIds: ['O-DESC-1'],
            },
          ],
          weaknesses: [],
        }),
        buildEvidenceCatalog({
          profile: createBaseProfile({
            skills: [],
            projects: [],
            experiences: [],
            educations: [],
            researchWorks: [],
            leadershipRoles: [],
            achievements: [],
            competitiveProfiles: [],
            extracurriculars: [],
            preference: null,
            interests: ['AI'],
          }),
          opportunity: createBaseOpportunity(),
        }),
      );
      expect.unreachable('Expected AI_UNGROUNDED_OUTPUT when >50% citations invalid');
    } catch (err) {
      expect(err).toMatchObject({ code: 'AI_UNGROUNDED_OUTPUT', statusCode: 502 });
    }
  });

  it('does not throw false AI_UNGROUNDED_OUTPUT on sparse or truncated catalogs, while still catching citations of omitted IDs', () => {
    // Subcase A: Sparse profile (only P-META and P-INT-1) -> 0 eligible semantic components
    const sparseProfile = createBaseProfile({
      skills: [],
      projects: [],
      experiences: [],
      educations: [],
      researchWorks: [],
      leadershipRoles: [],
      achievements: [],
      competitiveProfiles: [],
      extracurriculars: [],
      preference: null,
      interests: ['Systems'],
    });
    const sparseCatalog = buildEvidenceCatalog({
      profile: sparseProfile,
      opportunity: createBaseOpportunity(),
    });

    const sparseVerified = verifySemanticOutput(
      {
        overallAssessment: 'Insufficient applied project, skill, or academic records in profile.',
        projectExperienceAlignment: {
          score: 0,
          rationale: 'No projects or experiences available.',
          profileEvidenceIds: [],
          opportunityEvidenceIds: [],
        },
        domainResearchAlignment: {
          score: 0,
          rationale: 'No academic or research records available.',
          profileEvidenceIds: [],
          opportunityEvidenceIds: [],
        },
        proseEligibilityAssessment: {
          status: 'UNVERIFIED',
          rationale: 'Cannot verify.',
          profileEvidenceIds: [],
          opportunityEvidenceIds: [],
        },
        skillEvidenceSignals: [],
        strengths: [],
        weaknesses: [],
      },
      sparseCatalog,
    );

    expect(sparseVerified.projectExperienceAlignment.status).toBe('UNAVAILABLE');
    expect(sparseVerified.projectExperienceAlignment.catalogEligible).toBe(false);
    expect(sparseVerified.domainResearchAlignment.status).toBe('UNAVAILABLE');
    expect(sparseVerified.domainResearchAlignment.catalogEligible).toBe(false);
    expect(sparseVerified.accounting.eligibleComponentCount).toBe(0);
    expect(sparseVerified.accounting.componentGroundingFailures).toBe(0);

    // Subcase B: Truncated catalog drops P-RES-1/P-EDU-1 -> model citing omitted P-RES-1 is flagged as fabricated
    const opp = createBaseOpportunity({
      skills: Array.from({ length: 30 }, (_, i) => ({ name: `Skill_${i}` })),
      description: 'Systems engineering role '.repeat(20),
    });
    const truncatedProfile = createBaseProfile({
      skills: Array.from({ length: 25 }, (_, i) => ({
        name: `Demo_${i}`,
        evidenceType: 'demonstrated',
      })),
      projects: Array.from({ length: 6 }, (_, i) => ({
        title: `Proj_${i}`,
        description: 'Large distributed systems project '.repeat(12),
      })),
      experiences: Array.from({ length: 6 }, (_, i) => ({
        organization: `Org_${i}`,
        role: `Role_${i}`,
        description: 'Large backend internship work '.repeat(12),
      })),
      educations: [],
      researchWorks: [
        { title: 'Omitted Research', description: 'Should be dropped under tight total entry cap.' },
      ],
    });
    const tightCatalog = buildEvidenceCatalog(
      { profile: truncatedProfile, opportunity: opp },
      { maxTotalEntries: 50, maxOppEntries: 40 }, // only 10 profile entries fit (all skills) -> no PRJ/EXP/RES admitted
    );
    expect(tightCatalog.profileMap.has('P-RES-1')).toBe(false);
    expect(tightCatalog.profileMap.has('P-PRJ-1')).toBe(false);

    // Model leaves domainResearchAlignment uncited without inventing truncated IDs while grounding projectExperienceAlignment on admitted P-SKL-1 (demonstrated skill) + O-DESC-1 -> clean UNAVAILABLE for domainResearchAlignment without throwing AI_UNGROUNDED_OUTPUT
    const tightVerified = verifySemanticOutput(
      {
        overallAssessment: 'Catalog budget admitted demonstrated skills only; domain/research omitted.',
        projectExperienceAlignment: {
          score: 70,
          rationale: 'Demonstrated skill P-SKL-1 aligns with opportunity description.',
          profileEvidenceIds: ['P-SKL-1'],
          opportunityEvidenceIds: ['O-DESC-1'],
        },
        domainResearchAlignment: {
          score: 0,
          rationale: 'No admitted research entries.',
          profileEvidenceIds: [],
          opportunityEvidenceIds: [],
        },
        proseEligibilityAssessment: {
          status: 'UNVERIFIED',
          rationale: 'Unverified.',
          profileEvidenceIds: [],
          opportunityEvidenceIds: [],
        },
        skillEvidenceSignals: [],
        strengths: [],
        weaknesses: [],
      },
      tightCatalog,
    );
    expect(tightVerified.projectExperienceAlignment.status).toBe('EVALUATED');
    expect(tightVerified.domainResearchAlignment.status).toBe('UNAVAILABLE');
    expect(tightVerified.domainResearchAlignment.catalogEligible).toBe(false);
    expect(tightVerified.accounting.eligibleComponentCount).toBe(1);
    expect(tightVerified.accounting.componentGroundingFailures).toBe(0);

    // If model hallucinates the truncated ID P-RES-1 anyway -> counted as fabricated and rejected
    expect(() =>
      verifySemanticOutput(
        createValidModelOutput({
          domainResearchAlignment: {
            score: 60,
            rationale: 'Cited omitted entry.',
            profileEvidenceIds: ['P-RES-1'],
            opportunityEvidenceIds: ['O-DESC-1'],
          },
        }),
        tightCatalog,
      ),
    ).toThrowError(/fabricated/i);
  });

  it('downgrades proseEligibilityAssessment to UNVERIFIED when opportunity eligibility is truncated, missing, or single-sided', () => {
    const truncatedCatalog = buildEvidenceCatalog({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity({
        eligibilityCriteria: 'E'.repeat(4_500),
      }),
    });
    expect(truncatedCatalog.truncation.opportunityEligibilityTruncated).toBe(true);

    const verifiedTruncated = verifySemanticOutput(createValidModelOutput(), truncatedCatalog);
    expect(verifiedTruncated.proseEligibilityAssessment.status).toBe('UNVERIFIED');
    expect(verifiedTruncated.proseEligibilityAssessment.downgradedToUnverified).toBe(true);

    const missingEligCatalog = buildEvidenceCatalog({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity({
        eligibilityCriteria: null,
        degreeRequirements: [],
        graduationYears: [],
        sourceDeadlineText: null,
      }),
    });
    expect(missingEligCatalog.hasSubstantiveEligibilityEvidence).toBe(false);
    const verifiedMissingElig = verifySemanticOutput(createValidModelOutput(), missingEligCatalog);
    expect(verifiedMissingElig.proseEligibilityAssessment.status).toBe('UNVERIFIED');
    expect(verifiedMissingElig.proseEligibilityAssessment.downgradedToUnverified).toBe(true);
  });

  it('throws AI_UNGROUNDED_OUTPUT when overallAssessment is empty after sanitization or all eligible components fail grounding', () => {
    const catalog = buildEvidenceCatalog({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity(),
    });

    // Empty overallAssessment
    try {
      verifySemanticOutput(
        createValidModelOutput({ overallAssessment: '   \u0007  ' }),
        catalog,
      );
      expect.unreachable('Expected AI_UNGROUNDED_OUTPUT for empty overallAssessment');
    } catch (err) {
      expect(err).toMatchObject({ code: 'AI_UNGROUNDED_OUTPUT', statusCode: 502 });
    }

    // Both catalog-eligible components fail grounding even with <= 2 fabricated citations and <= 50% ratio
    try {
      verifySemanticOutput(
        createValidModelOutput({
          projectExperienceAlignment: {
            score: 80,
            rationale: 'Missing opportunity side.',
            profileEvidenceIds: ['P-PRJ-1'],
            opportunityEvidenceIds: [],
          },
          domainResearchAlignment: {
            score: 75,
            rationale: 'Missing profile side.',
            profileEvidenceIds: [],
            opportunityEvidenceIds: ['O-DESC-1'],
          },
        }),
        catalog,
      );
      expect.unreachable('Expected AI_UNGROUNDED_OUTPUT when all eligible components fail grounding');
    } catch (err) {
      expect(err).toMatchObject({ code: 'AI_UNGROUNDED_OUTPUT', statusCode: 502 });
    }
  });
});
