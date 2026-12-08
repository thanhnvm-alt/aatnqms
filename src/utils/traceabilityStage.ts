export interface ParsedTraceStageInfo {
  stageKey: string;
  stageCode?: string;
  pNumber?: number;
  stageLabel: string;
  stageOrder: number;
  isFactoryPStage: boolean;
}

const TYPE_STAGE_DEFAULTS: Record<
  string,
  { stageKey: string; stageLabel: string; stageOrder: number; pNumber?: number; isFactoryPStage?: boolean }
> = {
  IQC: { stageKey: 'IQC', stageLabel: 'IQC · Đầu vào', stageOrder: 100 },
  SQC_VT: { stageKey: 'SQC_VT', stageLabel: 'SQC-VT · Vật tư GCN', stageOrder: 200 },
  SQC_MAT: { stageKey: 'SQC_VT', stageLabel: 'SQC-VT · Vật tư GCN', stageOrder: 200 },
  SQC_BTP: { stageKey: 'SQC_BTP', stageLabel: 'SQC-BTP · Bán thành phẩm GCN', stageOrder: 300 },
  SQC_TP: { stageKey: 'SQC_TP', stageLabel: 'SQC-TP · Thành phẩm GCN', stageOrder: 400 },
  STEP: { stageKey: 'STEP', stageLabel: 'STEP · Sơn / Vecni', stageOrder: 1018.5 },
  FSR: { stageKey: 'FSR', stageLabel: 'FSR · Mẫu đầu tiên', stageOrder: 1950 },
  FQC: { stageKey: 'FQC', stageLabel: 'FQC · Thành phẩm', stageOrder: 2000 },
  SPR: { stageKey: 'SPR', stageLabel: 'SPR · Kiểm mẫu', stageOrder: 2100 },
  SITE: { stageKey: 'SITE', stageLabel: 'SITE · Công trường', stageOrder: 3100 },
};

const EXCLUDED_QTY_STATUSES = new Set([
  'DRAFT',
  'REJECTED',
  'REJECT',
  'FLAGGED',
  'FAILED',
  'FAIL',
  'CANCELLED',
  'DELETED',
]);

export function isTraceabilityQtyValidStatus(status?: string | null): boolean {
  const st = String(status || '').trim().toUpperCase();
  if (!st) return false;
  return !EXCLUDED_QTY_STATUSES.has(st);
}

/**
 * Tại các công đoạn P trong nhà máy (P01..P22), chỉ cộng sản lượng từ phiếu PQC.
 * Các phiếu FSR (Mẫu đầu tiên) / STEP (Bước màu) vẫn hiển thị và xếp đúng công đoạn P nhưng không cộng dồn sản lượng.
 */
export function isTraceabilityPStageQtyEligible(
  type?: string | null,
  isFactoryPStage: boolean = true
): boolean {
  if (!isFactoryPStage) return true;
  return String(type || 'PQC').trim().toUpperCase() === 'PQC';
}

/**
 * Trích xuất mã công đoạn Pxx (VD: P01, P16, P18, P22) từ tên công đoạn.
 */
export function extractPStageNumber(stageRaw?: string | null): number | undefined {
  const s = String(stageRaw || '').trim();
  if (!s) return undefined;
  // Match P followed by 1-2 digits at word boundary (e.g., "P16 - Lắp ráp", "P5", "P18_Son")
  const match = s.match(/(?:^|[\s\-_/(])P0*(\d{1,2})(?=$|[\s\-_/):,.])/i);
  if (!match) return undefined;
  const n = parseInt(match[1], 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function inferKeywordPOrder(stageRaw: string): number {
  const lower = stageRaw.toLowerCase();
  if (lower.includes('lựa phôi') || lower.includes('phôi')) return 1002;
  if (lower.includes('cut to size') || lower.includes('cắt')) return 1004;
  if (lower.includes('máy mộc') || lower.includes('gia công chi tiết')) return 1008;
  if (lower.includes('lắp ráp thô')) return 1012;
  if (lower.includes('kiểm tra trắng')) return 1014;
  if (lower.includes('lắp ráp tinh')) return 1016;
  if (
    lower.includes('sơn') ||
    lower.includes('vecni') ||
    lower.includes('uv') ||
    lower.includes('pvd') ||
    lower.includes('bả trét') ||
    lower.includes('chà nhám')
  ) {
    return 1018;
  }
  if (lower.includes('sofa') || lower.includes('bọc') || lower.includes('uph')) return 1020;
  if (lower.includes('đóng gói') || lower.includes('packing') || lower.includes('fitting')) return 1022;
  return 1900;
}

export function resolveTraceStageInfo(
  type?: string | null,
  stageRaw?: string | null,
  subStageRaw?: string | null
): ParsedTraceStageInfo {
  const tUpper = String(type || 'PQC').trim().toUpperCase();
  const cleanStage = String(stageRaw || '').trim();
  const cleanSub = String(subStageRaw || '').trim();

  const fullStageText =
    cleanStage && cleanSub && !cleanStage.toLowerCase().includes(cleanSub.toLowerCase())
      ? `${cleanStage} (${cleanSub})`
      : cleanStage || cleanSub;

  const pNum = extractPStageNumber(cleanStage) ?? extractPStageNumber(cleanSub);

  if (pNum !== undefined) {
    const stageCode = `P${String(pNum).padStart(2, '0')}`;
    return {
      stageKey: stageCode,
      stageCode,
      pNumber: pNum,
      stageLabel: fullStageText || stageCode,
      stageOrder: 1000 + pNum,
      isFactoryPStage: true,
    };
  }

  const def = TYPE_STAGE_DEFAULTS[tUpper];
  if (def) {
    return {
      stageKey: def.stageKey,
      stageLabel: fullStageText ? `${tUpper} · ${fullStageText}` : def.stageLabel,
      stageOrder: def.stageOrder,
      pNumber: def.pNumber,
      isFactoryPStage: Boolean(def.isFactoryPStage),
    };
  }

  // PQC or unknown type without explicit Pxx number
  if (fullStageText) {
    return {
      stageKey: `STAGE:${fullStageText.toLowerCase()}`,
      stageLabel: fullStageText,
      stageOrder: inferKeywordPOrder(fullStageText),
      isFactoryPStage: tUpper === 'PQC',
    };
  }

  return {
    stageKey: `${tUpper || 'PQC'}_UNSPECIFIED`,
    stageLabel: `${tUpper || 'PQC'} · Chưa chọn công đoạn`,
    stageOrder: 1990,
    isFactoryPStage: false,
  };
}

export interface ResolvedTraceDayInfo {
  dayKey: string;       // YYYY-MM-DD (GMT+7)
  displayDate: string;  // DD/MM/YYYY (GMT+7)
  sortTs: number;       // Unix seconds for chronological sorting
}

/**
 * Chuẩn hóa mốc ngày kiểm tra (ưu tiên `date` hiển thị DD/MM/YYYY hoặc YYYY-MM-DD,
 * dự phòng `createdAt` theo múi giờ GMT+7) để tính khoảng ngày và đối chiếu thứ tự ngày.
 */
export function resolveTraceDayInfo(
  dateRaw?: string | null,
  createdAtRaw?: number | null
): ResolvedTraceDayInfo | null {
  const createdSec =
    typeof createdAtRaw === 'number' && Number.isFinite(createdAtRaw) && createdAtRaw > 0
      ? (createdAtRaw > 1e12 ? Math.floor(createdAtRaw / 1000) : Math.floor(createdAtRaw))
      : undefined;

  const str = String(dateRaw || '').trim();
  let yyyy = '';
  let mm = '';
  let dd = '';

  const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  const ymdMatch = str.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);

  if (dmyMatch) {
    dd = dmyMatch[1].padStart(2, '0');
    mm = dmyMatch[2].padStart(2, '0');
    yyyy = dmyMatch[3];
  } else if (ymdMatch) {
    yyyy = ymdMatch[1];
    mm = ymdMatch[2].padStart(2, '0');
    dd = ymdMatch[3].padStart(2, '0');
  } else if (str) {
    const parsedMs = Date.parse(str);
    if (!Number.isNaN(parsedMs) && parsedMs > 0) {
      const dtGmt7 = new Date(parsedMs + 7 * 3600 * 1000);
      yyyy = String(dtGmt7.getUTCFullYear());
      mm = String(dtGmt7.getUTCMonth() + 1).padStart(2, '0');
      dd = String(dtGmt7.getUTCDate()).padStart(2, '0');
    }
  }

  if (!yyyy && createdSec) {
    const dtGmt7 = new Date((createdSec + 7 * 3600) * 1000);
    if (!Number.isNaN(dtGmt7.getTime())) {
      yyyy = String(dtGmt7.getUTCFullYear());
      mm = String(dtGmt7.getUTCMonth() + 1).padStart(2, '0');
      dd = String(dtGmt7.getUTCDate()).padStart(2, '0');
    }
  }

  if (!yyyy || !mm || !dd) return null;

  const dayKey = `${yyyy}-${mm}-${dd}`;
  const displayDate = `${dd}/${mm}/${yyyy}`;
  const dayStartMs = Date.parse(`${dayKey}T00:00:00+07:00`);
  const dayStartSec = !Number.isNaN(dayStartMs) ? Math.floor(dayStartMs / 1000) : 0;

  // If createdSec falls on the same GMT+7 calendar day, keep intra-day precision; otherwise anchor at dayStartSec
  let sortTs = dayStartSec;
  if (createdSec) {
    const cGmt7 = new Date((createdSec + 7 * 3600) * 1000);
    const cDayKey = !Number.isNaN(cGmt7.getTime())
      ? `${cGmt7.getUTCFullYear()}-${String(cGmt7.getUTCMonth() + 1).padStart(2, '0')}-${String(cGmt7.getUTCDate()).padStart(2, '0')}`
      : '';
    if (cDayKey === dayKey) {
      sortTs = createdSec;
    }
  }

  return { dayKey, displayDate, sortTs };
}

export interface StageDateSummaryInput {
  stageKey: string;
  stageCode?: string;
  pNumber?: number;
  stageLabel: string;
  isFactoryPStage: boolean;
  firstDate?: string;
  lastDate?: string;
  firstDayKey?: string;
  lastDayKey?: string;
}

export interface DetectedStageSequenceWarning {
  prevStageKey: string;
  prevStageCode: string;
  prevStageLabel: string;
  prevFirstDate: string;
  prevLastDate: string;
  nextStageKey: string;
  nextStageCode: string;
  nextStageLabel: string;
  nextFirstDate: string;
  nextLastDate: string;
  conflictType: 'START_AFTER_NEXT' | 'END_AFTER_NEXT' | 'BOTH';
  message: string;
}

/**
 * Phát hiện công đoạn P trước có ngày đầu hoặc ngày cuối muộn hơn công đoạn P sau:
 * - min(P trước) > min(P sau) HOẶC max(P trước) > max(P sau).
 */
export function detectStageSequenceWarnings(
  stages: StageDateSummaryInput[]
): DetectedStageSequenceWarning[] {
  const pStages = stages
    .filter(
      (s) =>
        s.isFactoryPStage &&
        typeof s.pNumber === 'number' &&
        Boolean(s.firstDayKey) &&
        Boolean(s.lastDayKey)
    )
    .sort((a, b) => (a.pNumber || 0) - (b.pNumber || 0));

  const warnings: DetectedStageSequenceWarning[] = [];

  for (let i = 0; i < pStages.length; i++) {
    const prev = pStages[i];
    for (let j = i + 1; j < pStages.length; j++) {
      const next = pStages[j];
      if ((prev.pNumber || 0) >= (next.pNumber || 0)) continue;

      const startAfter = String(prev.firstDayKey) > String(next.firstDayKey);
      const endAfter = String(prev.lastDayKey) > String(next.lastDayKey);
      if (!startAfter && !endAfter) continue;

      const prevCode = prev.stageCode || prev.stageKey;
      const nextCode = next.stageCode || next.stageKey;
      const prevFirst = prev.firstDate || String(prev.firstDayKey);
      const prevLast = prev.lastDate || String(prev.lastDayKey);
      const nextFirst = next.firstDate || String(next.firstDayKey);
      const nextLast = next.lastDate || String(next.lastDayKey);

      const conflictType: DetectedStageSequenceWarning['conflictType'] =
        startAfter && endAfter ? 'BOTH' : startAfter ? 'START_AFTER_NEXT' : 'END_AFTER_NEXT';

      let message = '';
      if (conflictType === 'BOTH') {
        message = `${prevCode} (đầu ${prevFirst}, cuối ${prevLast}) có ngày sau công đoạn ${nextCode} (đầu ${nextFirst}, cuối ${nextLast})`;
      } else if (conflictType === 'START_AFTER_NEXT') {
        message = `Phiếu đầu ${prevCode} (${prevFirst}) có ngày sau phiếu đầu ${nextCode} (${nextFirst})`;
      } else {
        message = `Phiếu cuối ${prevCode} (${prevLast}) có ngày sau phiếu cuối ${nextCode} (${nextLast})`;
      }

      warnings.push({
        prevStageKey: prev.stageKey,
        prevStageCode: prevCode,
        prevStageLabel: prev.stageLabel,
        prevFirstDate: prevFirst,
        prevLastDate: prevLast,
        nextStageKey: next.stageKey,
        nextStageCode: nextCode,
        nextStageLabel: next.stageLabel,
        nextFirstDate: nextFirst,
        nextLastDate: nextLast,
        conflictType,
        message,
      });
    }
  }

  return warnings;
}
