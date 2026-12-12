export type SkillEvidenceType = 'demonstrated' | 'claimed';
export type LeadershipKind = 'leadership' | 'volunteering';

export interface ProfileLink {
  id?: string;
  profileId?: string;
  platform: string;
  label: string | null;
  url: string;
}

export interface Education {
  id?: string;
  profileId?: string;
  institution: string;
  degree: string;
  fieldOfStudy: string;
  startDate: string | null;
  endDate: string | null;
  description: string | null;
}

export interface Skill {
  id?: string;
  profileId?: string;
  name: string;
  category: string | null;
  evidenceType: SkillEvidenceType | null;
}

export interface Project {
  id?: string;
  profileId?: string;
  title: string;
  description: string;
  technologies: string[];
  url: string | null;
  startDate: string | null;
  endDate: string | null;
  status: string | null;
}

export interface Experience {
  id?: string;
  profileId?: string;
  organization: string;
  role: string;
  description: string;
  startDate: string | null;
  endDate: string | null;
}

export interface Achievement {
  id?: string;
  profileId?: string;
  title: string;
  description: string | null;
}

export interface Interest {
  id?: string;
  profileId?: string;
  name: string;
}

export interface ResearchWork {
  id?: string;
  profileId?: string;
  title: string;
  type: string | null;
  domain: string | null;
  status: string | null;
  startDate: string | null;
  endDate: string | null;
  description: string;
}

export interface LeadershipRole {
  id?: string;
  profileId?: string;
  organization: string;
  role: string;
  kind: LeadershipKind;
  location: string | null;
  startDate: string | null;
  endDate: string | null;
  description: string;
}

export interface ExtracurricularActivity {
  id?: string;
  profileId?: string;
  title: string;
  category: string | null;
  description: string;
  startDate: string | null;
  endDate: string | null;
}

export interface CompetitiveProgrammingProfile {
  id?: string;
  profileId?: string;
  platform: string;
  handle: string | null;
  profileUrl: string | null;
  problemsSolved: number | null;
  rating: number | null;
  details: string | null;
}

export interface Profile {
  id: string;
  userId?: string;
  fullName: string | null;
  email: string | null;
  phone: string | null;
  location: string | null;
  headline: string | null;
  summary: string | null;
  createdAt: string;
  updatedAt: string;
  profileLinks: ProfileLink[];
  educations: Education[];
  skills: Skill[];
  projects: Project[];
  experiences: Experience[];
  achievements: Achievement[];
  interests: Interest[];
  researchWorks: ResearchWork[];
  leadershipRoles: LeadershipRole[];
  extracurriculars: ExtracurricularActivity[];
  competitiveProfiles: CompetitiveProgrammingProfile[];
}

export interface ProfileUpdatePayload {
  fullName: string | null;
  email: string | null;
  phone: string | null;
  location: string | null;
  headline: string | null;
  summary: string | null;
  profileLinks: Array<Omit<ProfileLink, 'id' | 'profileId'>>;
  educations: Array<Omit<Education, 'id' | 'profileId'>>;
  skills: Array<Omit<Skill, 'id' | 'profileId'>>;
  projects: Array<Omit<Project, 'id' | 'profileId'>>;
  experiences: Array<Omit<Experience, 'id' | 'profileId'>>;
  achievements: Array<Omit<Achievement, 'id' | 'profileId'>>;
  interests: Array<Omit<Interest, 'id' | 'profileId'>>;
  researchWorks: Array<Omit<ResearchWork, 'id' | 'profileId'>>;
  leadershipRoles: Array<Omit<LeadershipRole, 'id' | 'profileId'>>;
  extracurriculars: Array<Omit<ExtracurricularActivity, 'id' | 'profileId'>>;
  competitiveProfiles: Array<Omit<CompetitiveProgrammingProfile, 'id' | 'profileId'>>;
}
