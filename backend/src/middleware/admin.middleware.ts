import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { parseAdminEmails } from '../config/env.js';
import { prisma as defaultPrisma } from '../config/prisma.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { ForbiddenError, UnauthorizedError } from '../utils/appError.js';

export interface AdminMiddlewareOptions {
  db?: PrismaClient;
  adminEmails?: readonly string[];
}

function buildAdminAllowlist(explicitEmails?: readonly string[]): Set<string> {
  if (explicitEmails !== undefined) {
    return new Set(
      explicitEmails
        .map((email) => email.trim().toLowerCase())
        .filter((email) => email.length > 0),
    );
  }

  return new Set(parseAdminEmails(process.env.ADMIN_EMAILS));
}

/**
 * Authorizes ingestion operational endpoints using fail-closed server-configured
 * operator allowlist (`ADMIN_EMAILS`) cross-checked against the persisted DB User record.
 *
 * Ordinary registered users receive `403 ADMIN_ACCESS_REQUIRED` unless explicitly listed.
 */
export function createRequireAdmin(options: AdminMiddlewareOptions = {}): RequestHandler {
  const db = options.db ?? defaultPrisma;

  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    const authUserId = req.user?.id?.trim();
    const authUserEmail = req.user?.email?.trim().toLowerCase();

    if (!authUserId || !authUserEmail) {
      next(new UnauthorizedError('Authentication is required.', 'UNAUTHORIZED'));
      return;
    }

    try {
      const persistedUser = await db.user.findUnique({
        where: { id: authUserId },
        select: { id: true, email: true },
      });

      if (!persistedUser) {
        next(new UnauthorizedError('Authentication is required.', 'UNAUTHORIZED'));
        return;
      }

      const persistedEmail = persistedUser.email.trim().toLowerCase();
      const allowlist = buildAdminAllowlist(options.adminEmails);

      if (persistedEmail !== authUserEmail || !allowlist.has(persistedEmail)) {
        next(
          new ForbiddenError(
            'Administrator authorization is required for ingestion operations.',
            'ADMIN_ACCESS_REQUIRED',
          ),
        );
        return;
      }

      next();
    } catch (error) {
      next(error);
    }
  };
}
