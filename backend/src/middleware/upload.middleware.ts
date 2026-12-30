import path from 'node:path';
import multer from 'multer';
import type { NextFunction, Request, Response } from 'express';
import { BadRequestError, PayloadTooLargeError } from '../utils/appError.js';
import { hasPdfSignature, MAX_CV_FILE_SIZE_BYTES } from '../utils/pdf.js';

const ALLOWED_MIME_TYPES = new Set(['application/pdf', 'application/x-pdf']);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_CV_FILE_SIZE_BYTES,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ext !== '.pdf') {
      cb(new BadRequestError('Invalid file extension. Only .pdf files are allowed.', 'INVALID_FILE_EXTENSION'));
      return;
    }
    if (!ALLOWED_MIME_TYPES.has(file.mimetype.toLowerCase())) {
      cb(new BadRequestError('Invalid MIME type. Only application/pdf files are allowed.', 'INVALID_MIME_TYPE'));
      return;
    }
    cb(null, true);
  },
});

export function uploadCvMiddleware(req: Request, res: Response, next: NextFunction): void {
  upload.single('cv')(req, res, (err: unknown) => {
    if (err) {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          next(
            new PayloadTooLargeError(
              'Uploaded file exceeds the 5 MB maximum size limit.',
              'FILE_TOO_LARGE',
            ),
          );
          return;
        }
        if (err.code === 'LIMIT_UNEXPECTED_FILE') {
          next(
            new BadRequestError(
              'Unexpected file field. Upload your PDF using the "cv" form field.',
              'INVALID_UPLOAD_FIELD',
            ),
          );
          return;
        }
        next(new BadRequestError(err.message, 'UPLOAD_ERROR'));
        return;
      }
      next(err);
      return;
    }

    if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
      next(new BadRequestError('No CV file uploaded. Please attach a PDF file in the "cv" field.', 'MISSING_FILE'));
      return;
    }

    if (!hasPdfSignature(req.file.buffer)) {
      next(
        new BadRequestError(
          'Invalid PDF file signature. The uploaded file is not a valid PDF document.',
          'INVALID_PDF_SIGNATURE',
        ),
      );
      return;
    }

    next();
  });
}
