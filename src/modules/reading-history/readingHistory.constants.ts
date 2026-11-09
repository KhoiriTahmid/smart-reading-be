export const ReadingStatus = {
  PENDING: 'PENDING',
  OCR_PROCESSING: 'OCR_PROCESSING',
  OCR_DONE: 'OCR_DONE',
  TTS_PROCESSING: 'TTS_PROCESSING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
} as const;

export type ReadingStatusType =
  (typeof ReadingStatus)[keyof typeof ReadingStatus];

export const MAX_IMAGE_SIZE = 15 * 1024 * 1024; // 15 MB (supports PDFs & images)

export const ALLOWED_IMAGE_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'application/pdf': 'pdf',
};

/** mimetype comes from the client, so also check the real file signature */
export function detectImageType(
  buf: Buffer,
): 'image/png' | 'image/jpeg' | 'application/pdf' | null {
  if (
    buf.length >= 8 &&
    buf
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  if (
    buf.length >= 3 &&
    buf[0] === 0xff &&
    buf[1] === 0xd8 &&
    buf[2] === 0xff
  ) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 4 &&
    buf.subarray(0, 4).equals(Buffer.from([0x25, 0x50, 0x44, 0x46]))
  ) {
    return 'application/pdf';
  }
  return null;
}
