import { prisma as defaultPrisma } from '../config/prisma.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { ConflictError, UnauthorizedError } from '../utils/appError.js';
import { signAuthToken, type SignAuthTokenOptions } from '../utils/jwt.js';
import { hashPassword, verifyPassword } from '../utils/password.js';
import type { LoginInput, RegisterInput } from '../validators/auth.validator.js';

export interface PublicUser {
  id: string;
  email: string;
  fullName: string | null;
  createdAt: Date;
}

export interface AuthResult {
  user: PublicUser;
  token: string;
}

export interface AuthServiceLike {
  register(input: RegisterInput): Promise<AuthResult>;
  login(input: LoginInput): Promise<AuthResult>;
  getCurrentUserById(userId: string): Promise<PublicUser>;
}

const PUBLIC_USER_SELECT = {
  id: true,
  email: true,
  fullName: true,
  createdAt: true,
} as const;

function isUniqueEmailViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const maybePrismaError = error as { code?: unknown };
  return maybePrismaError.code === 'P2002';
}

export function createAuthService(
  db: PrismaClient = defaultPrisma,
  tokenOptions: SignAuthTokenOptions = {},
): AuthServiceLike {
  return {
    async register(input: RegisterInput): Promise<AuthResult> {
      const normalizedEmail = input.email.trim().toLowerCase();
      const existing = await db.user.findUnique({
        where: { email: normalizedEmail },
        select: { id: true },
      });

      if (existing) {
        throw new ConflictError(
          'An account with this email already exists.',
          'EMAIL_ALREADY_EXISTS',
        );
      }

      const passwordHash = await hashPassword(input.password);

      try {
        const user = await db.user.create({
          data: {
            email: normalizedEmail,
            passwordHash,
            fullName: input.fullName?.trim() || null,
          },
          select: PUBLIC_USER_SELECT,
        });

        const token = signAuthToken(
          { sub: user.id, email: user.email },
          tokenOptions,
        );

        return { user, token };
      } catch (error) {
        if (isUniqueEmailViolation(error)) {
          throw new ConflictError(
            'An account with this email already exists.',
            'EMAIL_ALREADY_EXISTS',
          );
        }
        throw error;
      }
    },

    async login(input: LoginInput): Promise<AuthResult> {
      const normalizedEmail = input.email.trim().toLowerCase();
      const userRecord = await db.user.findUnique({
        where: { email: normalizedEmail },
        select: {
          ...PUBLIC_USER_SELECT,
          passwordHash: true,
        },
      });

      if (!userRecord) {
        throw new UnauthorizedError('Invalid email or password.', 'INVALID_CREDENTIALS');
      }

      const passwordMatches = await verifyPassword(
        input.password,
        userRecord.passwordHash,
      );

      if (!passwordMatches) {
        throw new UnauthorizedError('Invalid email or password.', 'INVALID_CREDENTIALS');
      }

      const user: PublicUser = {
        id: userRecord.id,
        email: userRecord.email,
        fullName: userRecord.fullName,
        createdAt: userRecord.createdAt,
      };

      const token = signAuthToken(
        { sub: user.id, email: user.email },
        tokenOptions,
      );

      return { user, token };
    },

    async getCurrentUserById(userId: string): Promise<PublicUser> {
      const user = await db.user.findUnique({
        where: { id: userId },
        select: PUBLIC_USER_SELECT,
      });

      if (!user) {
        throw new UnauthorizedError('Authentication is required.', 'UNAUTHORIZED');
      }

      return user;
    },
  };
}

export const defaultAuthService = createAuthService();
