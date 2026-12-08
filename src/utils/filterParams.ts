/**
 * Shared filter parameter encoding/decoding utilities.
 * Ensures values containing commas (e.g. "P13 - Ra Phôi(Gỗ, Kính, Đá, Kim Loại, Tấm/Ván, veneer)")
 * are preserved intact across URL query parameters and server-side SQL filters.
 */

export function encodeFilterArrayParam(values: Array<string | null | undefined>): string {
  const cleaned = values
    .map((v) => String(v ?? '').trim())
    .filter((v) => v.length > 0 && v !== 'ALL');

  if (cleaned.length === 0) return '';
  if (cleaned.length === 1 && !cleaned[0].includes(',') && !cleaned[0].startsWith('[')) {
    return cleaned[0];
  }
  return JSON.stringify(cleaned);
}

function splitCsvRespectingParens(raw: string): string[] {
  const result: string[] = [];
  let current = '';
  let parenDepth = 0;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '(') {
      parenDepth++;
      current += ch;
    } else if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
      current += ch;
    } else if (ch === ',' && parenDepth === 0) {
      const trimmed = current.trim();
      if (trimmed.length > 0 && trimmed !== 'ALL') {
        result.push(trimmed);
      }
      current = '';
    } else {
      current += ch;
    }
  }

  const tail = current.trim();
  if (tail.length > 0 && tail !== 'ALL') {
    result.push(tail);
  }
  return result;
}

export function parseFilterArrayParam(val: unknown): string[] {
  if (val === undefined || val === null) return [];

  if (Array.isArray(val)) {
    const out: string[] = [];
    for (const item of val) {
      out.push(...parseFilterArrayParam(item));
    }
    return Array.from(new Set(out));
  }

  const raw = String(val).trim();
  if (!raw || raw === 'ALL') return [];

  if (raw.startsWith('[') && raw.endsWith(']')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return Array.from(
          new Set(
            parsed
              .map((item) => String(item ?? '').trim())
              .filter((s) => s.length > 0 && s !== 'ALL')
          )
        );
      }
    } catch {
      // Fall back to string splitting below
    }
  }

  if (raw.includes('|||')) {
    return Array.from(
      new Set(
        raw
          .split('|||')
          .map((s) => s.trim())
          .filter((s) => s.length > 0 && s !== 'ALL')
      )
    );
  }

  return Array.from(new Set(splitCsvRespectingParens(raw)));
}
