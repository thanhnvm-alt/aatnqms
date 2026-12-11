import { Inspection, Workshop } from '../../types.js';

export type SqcInspectionLocationType = 'BOOKING' | 'AATN_FACTORY';

export const AATN_FACTORY_BOOKING_SENTINEL = '__AATN_FACTORY__';
export const AATN_FACTORY_BASE_ADDRESS = 'Nhà máy AA Tây Ninh (AATN)';

export interface AatnWorkshopOption {
  value: string;
  label: string;
  description?: string;
}

export const STANDARD_AATN_LOCATIONS: AatnWorkshopOption[] = [
  {
    value: 'Kho BTP AATN',
    label: 'Kho BTP AATN',
    description: 'Kho tiếp nhận Bán thành phẩm tại Nhà máy AA Tây Ninh',
  },
  {
    value: 'Kho Thành Phẩm AATN',
    label: 'Kho Thành Phẩm AATN',
    description: 'Kho tiếp nhận Thành phẩm tại Nhà máy AA Tây Ninh',
  },
  {
    value: 'Khu Tiếp Nhận Hàng Ngoài AATN',
    label: 'Khu Tiếp Nhận Hàng Ngoài AATN',
    description: 'Cổng / Khu tập kết nghiệm thu hàng gia công ngoài tại AATN',
  },
];

export function normalizeSqcLocationType(raw?: string | null): SqcInspectionLocationType {
  const upper = String(raw || '').trim().toUpperCase();
  if (upper === 'AATN_FACTORY' || upper === 'AATN') {
    return 'AATN_FACTORY';
  }
  return 'BOOKING';
}

export function isSqcAatnFactoryMode(record?: Partial<Inspection> | Record<string, any> | null): boolean {
  if (!record) return false;
  const rawType =
    (record as any).inspectionLocationType ??
    (record as any).inspection_location_type;
  return normalizeSqcLocationType(rawType) === 'AATN_FACTORY';
}

export function getAatnWorkshopRaw(record?: Partial<Inspection> | Record<string, any> | null): string {
  if (!record) return '';
  return String(
    (record as any).aatnWorkshop ??
    (record as any).aatn_workshop ??
    ''
  ).trim();
}

export function buildAatnWorkshopOptions(workshops: Workshop[] = []): AatnWorkshopOption[] {
  const seen = new Set<string>();
  const result: AatnWorkshopOption[] = [];

  for (const std of STANDARD_AATN_LOCATIONS) {
    const key = std.value.trim().toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(std);
    }
  }

  for (const ws of workshops) {
    const name = String(ws?.name || '').trim();
    const code = String(ws?.code || '').trim();
    const value = name || code;
    if (!value) continue;
    const key = value.toLowerCase();
    const codeKey = code.toLowerCase();
    if (seen.has(key) || (codeKey && seen.has(codeKey))) continue;
    seen.add(key);
    if (codeKey) seen.add(codeKey);
    const label = code && name && code.toLowerCase() !== name.toLowerCase()
      ? `${name} (${code})`
      : value;
    result.push({
      value,
      label,
      description: ws?.address ? `Xưởng AATN · ${ws.address}` : 'Xưởng sản xuất tại Nhà máy AATN',
    });
  }

  return result;
}

export function resolveSqcAatnWorkshopLabel(
  record?: Partial<Inspection> | Record<string, any> | null,
  workshops: Workshop[] = []
): string {
  const raw = getAatnWorkshopRaw(record) || String((record as any)?.workshop || '').trim();
  if (!raw) return '';
  const options = buildAatnWorkshopOptions(workshops);
  const found = options.find(
    (opt) =>
      opt.value.toLowerCase() === raw.toLowerCase() ||
      opt.label.toLowerCase() === raw.toLowerCase()
  );
  if (found) return found.label;
  const matchedWs = workshops.find(
    (w) =>
      String(w?.code || '').trim().toLowerCase() === raw.toLowerCase() ||
      String(w?.name || '').trim().toLowerCase() === raw.toLowerCase()
  );
  if (matchedWs) {
    const name = String(matchedWs.name || '').trim();
    const code = String(matchedWs.code || '').trim();
    return code && name && code.toLowerCase() !== name.toLowerCase()
      ? `${name} (${code})`
      : name || code;
  }
  return raw;
}

export function buildAatnInspectionAddress(aatnWorkshop?: string): string {
  const cleanWs = String(aatnWorkshop || '').trim();
  if (!cleanWs) return AATN_FACTORY_BASE_ADDRESS;
  return `${AATN_FACTORY_BASE_ADDRESS} - ${cleanWs}`;
}

export function isAatnDefaultAddress(addr?: string): boolean {
  const s = String(addr || '').trim();
  if (!s) return true;
  return s.startsWith(AATN_FACTORY_BASE_ADDRESS);
}
