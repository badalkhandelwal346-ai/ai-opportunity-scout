import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { ProfileServiceLike } from '../src/controllers/profile.controller.js';
import { extractTextFromPdf, MAX_CV_FILE_SIZE_BYTES } from '../src/utils/pdf.js';
import { createSimplePdfBuffer } from './helpers/pdfFixtures.js';

function createMockProfileService(overrides: Partial<ProfileServiceLike> = {}): ProfileServiceLike {
  return {
    processUploadedCv: vi.fn().mockImplementation(async (buffer: Buffer) => {
      await extractTextFromPdf(buffer);
      return { id: 'prof_1' };
    }) as ProfileServiceLike['processUploadedCv'],
    getCurrentProfile: vi.fn(),
    updateCurrentProfile: vi.fn(),
    getCurrentProfileSkills: vi.fn(),
    ...overrides,
  };
}

describe('Upload validation & PDF extraction', () => {
  it('rejects missing PDF file with 400', async () => {
    const app = createApp({ profileService: createMockProfileService() });

    const res = await request(app).post('/api/v1/profile/cv');

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      success: false,
      error: {
        code: 'MISSING_FILE',
      },
    });
  });

  it('rejects invalid file extension even with application/pdf MIME type', async () => {
    const app = createApp({ profileService: createMockProfileService() });
    const pdfBuffer = createSimplePdfBuffer(['Jane Doe Software Engineer']);

    const res = await request(app)
      .post('/api/v1/profile/cv')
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
    const app = createApp({ profileService: createMockProfileService() });
    const pdfBuffer = createSimplePdfBuffer(['Jane Doe Software Engineer']);

    const res = await request(app)
      .post('/api/v1/profile/cv')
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
    const app = createApp({ profileService: createMockProfileService() });
    const fakePdf = Buffer.from('This is plain text pretending to be a PDF file.', 'utf8');

    const res = await request(app)
      .post('/api/v1/profile/cv')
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
    const app = createApp({ profileService: createMockProfileService() });
    const oversized = Buffer.concat([
      Buffer.from('%PDF-1.4\n', 'utf8'),
      Buffer.alloc(MAX_CV_FILE_SIZE_BYTES + 1024, 0x20),
    ]);

    const res = await request(app)
      .post('/api/v1/profile/cv')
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
    const app = createApp({ profileService: createMockProfileService() });
    const corrupted = Buffer.from('%PDF-1.7\n%corrupted-binary-payload-without-xref', 'utf8');

    const res = await request(app)
      .post('/api/v1/profile/cv')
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
    const app = createApp({ profileService: createMockProfileService() });
    const blankPdf = createSimplePdfBuffer([]);

    const res = await request(app)
      .post('/api/v1/profile/cv')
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
});
