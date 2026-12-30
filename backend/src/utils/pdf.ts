import { PDFParse } from 'pdf-parse';
import { BadRequestError, UnprocessableEntityError } from './appError.js';

export const MAX_CV_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB
const PDF_MAGIC_SIGNATURE = '%PDF-';
const MIN_ALPHANUMERIC_CHARS = 15;

const PDF_SIGNATURE_SCAN_LIMIT_BYTES = 1024;

export function hasPdfSignature(buffer: Buffer): boolean {
  if (!Buffer.isBuffer(buffer) || buffer.length < PDF_MAGIC_SIGNATURE.length) {
    return false;
  }
  const head = buffer.subarray(0, Math.min(buffer.length, PDF_SIGNATURE_SCAN_LIMIT_BYTES));
  let offset = 0;
  // Skip optional UTF-8 BOM if present
  if (head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) {
    offset = 3;
  }
  // Skip leading ASCII whitespace bytes before the PDF header
  while (
    offset < head.length &&
    (head[offset] === 0x20 ||
      head[offset] === 0x09 ||
      head[offset] === 0x0a ||
      head[offset] === 0x0d ||
      head[offset] === 0x00)
  ) {
    offset += 1;
  }
  return (
    head.subarray(offset, offset + PDF_MAGIC_SIGNATURE.length).toString('ascii') ===
    PDF_MAGIC_SIGNATURE
  );
}

export function normalizePdfText(rawText: string): string {
  return rawText
    .replaceAll('\0', '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function isUsableExtractedText(text: string): boolean {
  const cleaned = normalizePdfText(text);
  if (cleaned.length < MIN_ALPHANUMERIC_CHARS) {
    return false;
  }
  const alphanumericMatches = cleaned.match(/[a-zA-Z0-9]/g);
  return (alphanumericMatches?.length ?? 0) >= MIN_ALPHANUMERIC_CHARS;
}

export async function extractTextFromPdf(buffer: Buffer): Promise<string> {
  if (!hasPdfSignature(buffer)) {
    throw new BadRequestError(
      'Invalid PDF file signature. The uploaded file is not a valid PDF document.',
      'INVALID_PDF_SIGNATURE',
    );
  }

  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  try {
    const result = await parser.getText();
    const pageText =
      result.pages && result.pages.length > 0
        ? result.pages.map((page) => page.text).join('\n')
        : result.text;

    const normalized = normalizePdfText(pageText ?? '');
    if (!isUsableExtractedText(normalized)) {
      throw new UnprocessableEntityError(
        'No readable text could be extracted from the PDF. Please upload a text-based PDF CV rather than a blank or image-only scan.',
        'EMPTY_PDF_TEXT',
      );
    }

    return normalized;
  } catch (error) {
    if (error instanceof BadRequestError || error instanceof UnprocessableEntityError) {
      throw error;
    }
    throw new UnprocessableEntityError(
      'Unable to read the uploaded PDF. The file may be corrupted, encrypted, or malformed.',
      'CORRUPTED_PDF',
    );
  } finally {
    await parser.destroy().catch(() => undefined);
  }
}
