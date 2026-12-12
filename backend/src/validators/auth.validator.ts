import { z } from 'zod';

/** bcrypt silently truncates UTF-8 inputs beyond 72 bytes. */
export const MAX_BCRYPT_PASSWORD_BYTES = 72;

const normalizedEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email('Please provide a valid email address.')
  .max(255, 'Email address must be at most 255 characters.');

const utf8ByteLimitRefinement = {
  check: (value: string) => Buffer.byteLength(value, 'utf8') <= MAX_BCRYPT_PASSWORD_BYTES,
  message: `Password must be at most ${MAX_BCRYPT_PASSWORD_BYTES} bytes in UTF-8 encoding.`,
};

export const registerSchema = z
  .object({
    email: normalizedEmailSchema,
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters.')
      .refine(utf8ByteLimitRefinement.check, utf8ByteLimitRefinement.message)
      .refine(
        (value) => /[A-Za-z]/.test(value) && /\d/.test(value),
        'Password must include at least one letter and one number.',
      ),
    fullName: z
      .string()
      .trim()
      .min(1, 'Full name cannot be empty.')
      .max(120, 'Full name must be at most 120 characters.')
      .optional(),
  })
  .strict();

export const loginSchema = z
  .object({
    email: normalizedEmailSchema,
    password: z
      .string()
      .min(1, 'Password is required.')
      .refine(utf8ByteLimitRefinement.check, utf8ByteLimitRefinement.message),
  })
  .strict();

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
