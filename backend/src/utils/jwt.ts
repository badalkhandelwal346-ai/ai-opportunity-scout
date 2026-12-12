import jwt from 'jsonwebtoken';
import { getEnv } from '../config/env.js';
import { UnauthorizedError } from './appError.js';

export interface AuthTokenPayload {
  sub: string;
  email: string;
}

export interface SignAuthTokenOptions {
  secret?: string;
  expiresIn?: string;
}

export function signAuthToken(
  payload: AuthTokenPayload,
  options: SignAuthTokenOptions = {},
): string {
  const secret = options.secret ?? getEnv().JWT_SECRET;
  const expiresIn = (options.expiresIn ?? getEnv().JWT_EXPIRES_IN) as jwt.SignOptions['expiresIn'];

  return jwt.sign(
    { email: payload.email },
    secret,
    {
      algorithm: 'HS256',
      subject: payload.sub,
      expiresIn,
    },
  );
}

export function verifyAuthToken(token: string, secret?: string): AuthTokenPayload {
  const resolvedSecret = secret ?? getEnv().JWT_SECRET;

  try {
    const decoded = jwt.verify(token, resolvedSecret, {
      algorithms: ['HS256'],
    });

    if (
      typeof decoded !== 'object' ||
      decoded === null ||
      typeof decoded.sub !== 'string' ||
      decoded.sub.trim().length === 0 ||
      typeof decoded.email !== 'string' ||
      decoded.email.trim().length === 0
    ) {
      throw new UnauthorizedError('Invalid authentication token.', 'INVALID_TOKEN');
    }

    return {
      sub: decoded.sub,
      email: decoded.email,
    };
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      throw error;
    }
    if (error instanceof jwt.TokenExpiredError) {
      throw new UnauthorizedError('Authentication session has expired.', 'TOKEN_EXPIRED');
    }
    throw new UnauthorizedError('Invalid authentication token.', 'INVALID_TOKEN');
  }
}
