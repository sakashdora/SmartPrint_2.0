import { prepare, validateOptions } from './printing.js';
import { CircuitBreaker } from './circuit-breaker.js';

export const processorBreaker = new CircuitBreaker({
  name: 'Document Processor',
  failureThreshold: 3,
  cooldownMs: 15000,
  maxConcurrent: Math.max(1, Number(process.env.PROCESSOR_MAX_CONCURRENT || 1))
});

export function supportsLocalPreparation(files) {
  return Array.isArray(files) && files.length > 0 && files.every(file => {
    if (typeof file.data !== 'string') return false;
    const header = Buffer.from(file.data.slice(0, 16), 'base64');
    return header.subarray(0, 5).toString() === '%PDF-' ||
      header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
      (header[0] === 255 && header[1] === 216 && header[2] === 255);
  });
}

export async function processDocument(files, options) {
  if (process.env.PROCESSOR_URL) {
    return processorBreaker.exec(async () => {
      const response = await fetch(new URL('/prepare', process.env.PROCESSOR_URL), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.PROCESSOR_SECRET}` },
        body: JSON.stringify({ files, options }),
        signal: AbortSignal.timeout(125000)
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        const status = response.status >= 500 || response.status === 429 ? 503 : 400;
        throw Object.assign(new Error(result.error || 'Document processing is unavailable.'), { status });
      }
      return { ...result, bytes: Buffer.from(result.data, 'base64') };
    });
  }
  return prepare(files, validateOptions(options));
}

export function localProcess(files, options) {
  return prepare(files, validateOptions(options));
}
