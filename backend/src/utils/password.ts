import bcrypt from 'bcryptjs';
import { BadRequestError } from './appError.js';
import { MAX_BCRYPT_PASSWORD_BYTES } from '../validators/auth.validator.js';

export const BCRYPT_COST_FACTOR = 12;

export async function hashPassword(password: string): Promise<string> {
  if (Buffer.byteLength(password, 'utf8') > MAX_BCRYPT_PASSWORD_BYTES) {
    throw new BadRequestError(
      `Password must be at most ${MAX_BCRYPT_PASSWORD_BYTES} bytes in UTF-8 encoding.`,
      'VALIDATION_ERROR',
    );
  }
  return bcrypt.hash(password, BCRYPT_COST_FACTOR);
}

export async function verifyPassword(
  password: string,
  passwordHash: string,
): Promise<boolean> {
  if (Buffer.byteLength(password, 'utf8') > MAX_BCRYPT_PASSWORD_BYTES) {
    return false;
  }
  return bcrypt.compare(password, passwordHash);
}
