import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { ProfileServiceLike } from '../src/controllers/profile.controller.js';
import { signAuthToken } from '../src/utils/jwt.js';
import { extractTextFromPdf, MAX_CV_FILE_SIZE_BYTES } from '../src/utils/pdf.js';
import { createSimplePdfBuffer } from './helpers/pdfFixtures.js';

const TEST_JWT_SECRET = 'test_upload_jwt_secret_minimum_32_characters_long';

function createUploadTestApp(overrides: Partial<ProfileServiceLike> = {}) {
  const profileService: ProfileServiceLike = {
    processUploadedCv: vi.fn().mockImplementation(async (_userId: string, buffer: Buffer) => {
      await extractTextFromPdf(buffer);
      return { id: 'prof_1' };
    }) as ProfileServiceLike['processUploadedCv'],
    getCurrentProfile: vi.fn(),
    updateCurrentProfile: vi.fn(),
    getCurrentProfileSkills: vi.fn(),
    updateCurrentProfilePreferences: vi.fn(),
    ...overrides,
  };

  const app = createApp({
    profileService,
    jwtSecret: TEST_JWT_SECRET,
    cvUploadRateLimiter: (_req, _res, next) => next(),
  });

  const token = signAuthToken(
    { sub: 'user_upload_1', email: 'uploader@example.com' },
    { secret: TEST_JWT_SECRET, expiresIn: '24h' },
  );

  return {
    app,
    cookieHeader: `aos_token=${token}`,
  };
}

describe('Upload validation & PDF extraction', () => {
  it('rejects missing PDF file with 400', async () => {
    const { app, cookieHeader } = createUploadTestApp();

    const res = await request(app)
      .post('/api/v1/profile/cv')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', [cookieHeader]);

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      success: false,
      error: {
        code: 'MISSING_FILE',
      },
    });
  });

  it('rejects invalid file extension even with application/pdf MIME type', async () => {
    const { app, cookieHeader } = createUploadTestApp();
    const pdfBuffer = createSimplePdfBuffer(['Jane Doe Software Engineer']);

    const res = await request(app)
      .post('/api/v1/profile/cv')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', [cookieHeader])
      .attach('cv', pdfBuffer, { filename: 'resume.txt', contentType: 'application/pdf' });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      success: false,
      error: {
        code: 'INVALID_FILE_EXTENSION',
      },
    });
  });

  it('rejects invalid MIME type even with .pdf extension', async () => {
    const { app, cookieHeader } = createUploadTestApp();
    const pdfBuffer = createSimplePdfBuffer(['Jane Doe Software Engineer']);

    const res = await request(app)
      .post('/api/v1/profile/cv')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', [cookieHeader])
      .attach('cv', pdfBuffer, { filename: 'resume.pdf', contentType: 'text/plain' });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      success: false,
      error: {
        code: 'INVALID_MIME_TYPE',
      },
    });
  });

  it('rejects invalid PDF signature despite .pdf extension and application/pdf MIME', async () => {
    const { app, cookieHeader } = createUploadTestApp();
    const fakePdf = Buffer.from('This is plain text pretending to be a PDF file.', 'utf8');

    const res = await request(app)
      .post('/api/v1/profile/cv')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', [cookieHeader])
      .attach('cv', fakePdf, { filename: 'fake.pdf', contentType: 'application/pdf' });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      success: false,
      error: {
        code: 'INVALID_PDF_SIGNATURE',
      },
    });
  });

  it('rejects oversized PDF (> 5 MB) with 413', async () => {
    const { app, cookieHeader } = createUploadTestApp();
    const oversized = Buffer.concat([
      Buffer.from('%PDF-1.4\n', 'utf8'),
      Buffer.alloc(MAX_CV_FILE_SIZE_BYTES + 1024, 0x20),
    ]);

    const res = await request(app)
      .post('/api/v1/profile/cv')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', [cookieHeader])
      .attach('cv', oversized, { filename: 'huge.pdf', contentType: 'application/pdf' });

    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({
      success: false,
      error: {
        code: 'FILE_TOO_LARGE',
      },
    });
  });

  it('rejects corrupted PDF with 422', async () => {
    const { app, cookieHeader } = createUploadTestApp();
    const corrupted = Buffer.from('%PDF-1.7\n%corrupted-binary-payload-without-xref', 'utf8');

    const res = await request(app)
      .post('/api/v1/profile/cv')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', [cookieHeader])
      .attach('cv', corrupted, { filename: 'corrupted.pdf', contentType: 'application/pdf' });

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      success: false,
      error: {
        code: 'CORRUPTED_PDF',
      },
    });
  });

  it('rejects PDF with empty extracted text with 422', async () => {
    const { app, cookieHeader } = createUploadTestApp();
    const blankPdf = createSimplePdfBuffer([]);

    const res = await request(app)
      .post('/api/v1/profile/cv')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', [cookieHeader])
      .attach('cv', blankPdf, { filename: 'blank.pdf', contentType: 'application/pdf' });

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      success: false,
      error: {
        code: 'EMPTY_PDF_TEXT',
      },
    });
  });

  it('extracts text cleanly from a valid PDF buffer', async () => {
    const validPdf = createSimplePdfBuffer([
      'Aarav Mehta',
      'B.Tech Computer Science, IIIT Hyderabad',
      'Built TypeScript APIs with Express and PostgreSQL',
    ]);

    const text = await extractTextFromPdf(validPdf);

    expect(text).toContain('Aarav Mehta');
    expect(text).toContain('IIIT Hyderabad');
    expect(text).toContain('TypeScript');
  });

  it('accepts a spec-valid PDF with UTF-8 BOM / leading whitespace and application/x-pdf MIME type', async () => {
    const { app, cookieHeader } = createUploadTestApp();
    const basePdf = createSimplePdfBuffer([
      'Priya Nair',
      'M.Sc. Computer Science, IISc Bengaluru',
      'Research in Distributed Consensus Protocols',
    ]);
    const bomPrefixedPdf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf, 0x20, 0x0a]), basePdf]);

    const res = await request(app)
      .post('/api/v1/profile/cv')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', [cookieHeader])
      .attach('cv', bomPrefixedPdf, {
        filename: 'priya-cv.pdf',
        contentType: 'application/x-pdf',
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      success: true,
      data: { id: 'prof_1' },
    });
  });
});
