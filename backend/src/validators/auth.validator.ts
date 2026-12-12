import { z } from 'zod';

const normalizedEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email('Please provide a valid email address.')
  .max(255, 'Email address must be at most 255 characters.');

export const registerSchema = z
  .object({
    email: normalizedEmailSchema,
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters.')
      .max(128, 'Password must be at most 128 characters.')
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
      .max(128, 'Password must be at most 128 characters.'),
  })
  .strict();

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
