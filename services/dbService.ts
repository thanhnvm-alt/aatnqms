import crypto from 'crypto';
import { query, getPool } from '../lib/db.js';
import { writeAuditLog } from './dbModuleService.js';
import { assertNoNewBase64DataUri, stripTransientMediaUrlParams } from './storageService.js';
import {
  normalizeTraceCode,
  splitAndNormalizeTraceCodes,
  extractStrictTraceKeys,
  syncInspectionTraceabilityIndex,
} from './traceabilityIndexService.js';
import {
  splitPoTokens,
  collectBookingAllPoTokens,
  MAX_BOOKING_PO_TOKENS,
  MAX_BOOKING_PO_TOKEN_LEN,
  areBookingAndSqcSuppliersCompatible,
} from '../src/utils/poTokens.js';
import {
  resolveTraceStageInfo,
  isTraceabilityQtyValidStatus,
  isTraceabilityPStageQtyEligible,
  resolveTraceDayInfo,
  detectStageSequenceWarnings,
} from '../src/utils/traceabilityStage.js';
import {
  parseQty,
  roundQty,
  sumQty,
  isQtyGreater,
} from '../src/utils/quantityMath.js';
import {
  parseFilterArrayParam,
} from '../src/utils/filterParams.js';
import {
  SubcontractorBooking,
  SubcontractorBookingItem,
  BookingSupplierMismatchWarning,
  Inspection,
  SubcontractorInspection,
  SubcontractorReinspectionCost,
  Supplier,
  NCR,
  RelatedSqcMatchReason,
  RelatedSqcReport,
  RelatedSqcResponse,
  RelatedSqcSummary,
  RelatedBookingSummary,
  RelatedBookingsResponse,
  TraceabilityMatchReason,
  TraceabilityInspectionItem,
  TraceabilityStageProgress,
  TraceabilityStageSequenceWarning,
  TraceabilityNcrItem,
  TraceabilityBookingItem,
  TraceabilityBundle
} from '../types.js';


const SCHEMA = '"appQAQC"';

export const MODULE_TABLES = ['iqc', 'sqc_vt', 'sqc_btp', 'fsr', 'step', 'fqc', 'spr', 'site'];

const safeJsonParse = <T>(jsonString: any, defaultValue: T): T => {
  if (!jsonString || jsonString === "undefined" || jsonString === "null") return defaultValue;
  try {
    if (typeof jsonString === 'object' && jsonString !== null) return jsonString as T;
    return JSON.parse(jsonString) as T;
  } catch (e) {
    return defaultValue;
  }
};

function splitBookingPoTokens(poNumber?: string | string[] | null): string[] {
  return splitPoTokens(poNumber, { minLength: 3 });
}

function collectBookingPrTokens(booking: { prNumber?: string; items?: any[] }): string[] {
  const out: string[] = [];
  if (booking.prNumber && String(booking.prNumber).trim().length >= 3) {
    out.push(...splitPoTokens(booking.prNumber, { minLength: 3 }));
  }
  for (const it of Array.isArray(booking.items) ? booking.items : []) {
    const prVal = String(it?.prNumber || it?.pr_number || '').trim();
    if (prVal.length >= 3) {
      out.push(...splitPoTokens(prVal, { minLength: 3 }));
    }
  }
  return Array.from(new Set(out));
}

function sanitizeBookingItemsAndPo(
  rawItems: any,
  rawPoNumber?: string | null,
  rawPoNumbers?: string[] | null
): {
  sanitizedItems: SubcontractorBookingItem[];
  poTokens: string[];
  normalizedPoNumber: string;
} {
  const parsedItems = Array.isArray(rawItems)
    ? rawItems
    : safeJsonParse<any[]>(rawItems, []);

  const sanitizedItems: SubcontractorBookingItem[] = (Array.isArray(parsedItems) ? parsedItems : [])
    .slice(0, 200)
    .map((it: any, idx: number) => {
      const itemPo = splitPoTokens([it?.poNumber, it?.po_number], { minLength: 2, maxTokens: 10 }).join(', ');
      const itemPr = splitPoTokens([it?.prNumber, it?.pr_number], { minLength: 2, maxTokens: 10 }).join(', ');
      const itemSupplier = String(it?.supplierName || '').trim().slice(0, 200);
      return {
        id: String(it?.id || idx + 1).slice(0, 64),
        itemName: String(it?.itemName || '').trim().slice(0, 500),
        quantity: Number.isFinite(Number(it?.quantity)) && Number(it?.quantity) > 0 ? Number(it.quantity) : 1,
        unit: String(it?.unit || 'Bộ').trim().slice(0, 40) || 'Bộ',
        specifications: String(it?.specifications || '').trim().slice(0, 1000),
        isInspected: it?.isInspected !== false,
        ...(itemPo ? { poNumber: itemPo.slice(0, MAX_BOOKING_PO_TOKEN_LEN * 2) } : {}),
        ...(itemPr ? { prNumber: itemPr.slice(0, MAX_BOOKING_PO_TOKEN_LEN * 2) } : {}),
        ...(itemSupplier ? { supplierName: itemSupplier } : {}),
      };
    });

  const poTokens = collectBookingAllPoTokens({
    poNumber: rawPoNumber,
    poNumbers: Array.isArray(rawPoNumbers) ? rawPoNumbers : undefined,
    items: sanitizedItems,
  }).slice(0, MAX_BOOKING_PO_TOKENS);

  const normalizedPoNumber = poTokens.join(', ') || String(rawPoNumber || '').trim();
  return { sanitizedItems, poTokens, normalizedPoNumber };
}

function sanitizeSupplierMismatchWarnings(rawWarnings: any): BookingSupplierMismatchWarning[] | undefined {
  if (!Array.isArray(rawWarnings) || rawWarnings.length === 0) return undefined;
  const cleaned = rawWarnings
    .slice(0, 50)
    .map((w: any) => ({
      poNumber: String(w?.poNumber || '').trim().slice(0, MAX_BOOKING_PO_TOKEN_LEN),
      expectedSupplier: String(w?.expectedSupplier || '').trim().slice(0, 200),
      currentSupplier: String(w?.currentSupplier || '').trim().slice(0, 200),
    }))
    .filter((w) => w.poNumber && w.expectedSupplier && w.currentSupplier);
  return cleaned.length > 0 ? cleaned : undefined;
}

interface BookingSyncCandidate {
  id: string;
  bookingCode: string;
  poNumber: string;
  prNumber?: string;
  supplierId?: string;
  supplierName?: string;
  sqcType?: string;
  requestedDate?: number;
  status: string;
  requesterId?: string;
  sqcResult?: 'PASS' | 'FAIL';
  lastSqcId?: string;
  lastSqcStatus?: string;
  rejectedAt?: number;
  rejectionReason?: string;
  manualStatusOverride?: boolean;
  manualOverrideAt?: number;
  rolledBackMismatchedSqcIds?: string[];
  items?: any[];
}

interface EvaluatedBookingSync {
  id: string;
  bookingCode: string;
  poNumber: string;
  oldStatus: string;
  newStatus: SubcontractorBooking['status'];
  newSqcResult?: 'PASS' | 'FAIL';
  lastSqcId?: string;
  lastSqcStatus?: string;
  rejectionReason?: string;
  requesterId?: string;
  clearManualOverride?: boolean;
  needsUpdate: boolean;
  transitionType: 'COMPLETE' | 'FAIL' | 'IN_PROGRESS' | 'NONE';
}

function evaluateBookingSyncFromSqc(
  booking: BookingSyncCandidate,
  sqcRows: SqcLightRow[],
  bridge: ErpPoPrBridge,
  subInspRows: any[]
): { evaluated: EvaluatedBookingSync; summary: RelatedSqcSummary } {
  const summary = buildRelatedSqcSummaryForBooking(booking, sqcRows, bridge);
  const bStatus = String(booking.status || '').toUpperCase() as SubcontractorBooking['status'];

  const noChange: EvaluatedBookingSync = {
    id: booking.id,
    bookingCode: booking.bookingCode,
    poNumber: booking.poNumber,
    oldStatus: bStatus,
    newStatus: bStatus,
    newSqcResult: booking.sqcResult,
    lastSqcId: booking.lastSqcId,
    lastSqcStatus: booking.lastSqcStatus,
    rejectionReason: booking.rejectionReason,
    requesterId: booking.requesterId,
    needsUpdate: false,
    transitionType: 'NONE',
  };

  if (bStatus === 'CANCELLED') {
    return { evaluated: noChange, summary };
  }

  const { reports } = matchBookingAgainstSqcRows(booking, sqcRows, bridge);
  const ownReports = filterStrictReportsForBooking(booking, reports);

  const bCodeLower = String(booking.bookingCode || '').trim().toLowerCase();
  const isManualOverrideActive = Boolean(booking.manualStatusOverride);
  const manualAt = Number(booking.manualOverrideAt || 0);

  const rolledBackSet = new Set(
    (Array.isArray(booking.rolledBackMismatchedSqcIds) ? booking.rolledBackMismatchedSqcIds : [])
      .map((x) => String(x || '').trim())
      .filter(Boolean)
  );

  // Exclude previously rolled-back mismatched reports unless NOW explicitly linked to this booking.
  const safeOwnReports = ownReports.filter((s) => {
    const explicitlyLinked = Boolean(
      (s.bookingId && s.bookingId === booking.id) ||
      (s.bookingCode && bCodeLower && String(s.bookingCode).trim().toLowerCase() === bCodeLower)
    );
    if (explicitlyLinked) return true;
    return !rolledBackSet.has(s.id);
  });

  // If this booking was manually assigned PASS/FAIL, preserve manual status across reloads & auto-reconcile
  // until a NEW SQC report is explicitly linked to this booking after the manual override timestamp.
  const effectiveOwnReports = isManualOverrideActive
    ? safeOwnReports.filter((s) => {
        const explicitlyLinked = Boolean(
          (s.bookingId && s.bookingId === booking.id) ||
          (s.bookingCode && bCodeLower && String(s.bookingCode).trim().toLowerCase() === bCodeLower)
        );
        if (!explicitlyLinked) return false;
        const ts = Number(s.updatedAt || s.createdAt || 0);
        return ts > manualAt;
      })
    : safeOwnReports;

  const matchingSub = subInspRows.filter((si: any) => {
    const linked =
      (si.booking_id && si.booking_id === booking.id) ||
      (si.booking_code && bCodeLower && String(si.booking_code).toLowerCase() === bCodeLower);
    if (!linked) return false;
    if (!isManualOverrideActive) return true;
    const subTs = parseUnixSeconds(si?.created_at) || 0;
    return subTs > manualAt;
  });

  if (isManualOverrideActive && effectiveOwnReports.length === 0 && matchingSub.length === 0) {
    return { evaluated: noChange, summary };
  }

  const reportedPassEligibleStatuses = new Set(['PENDING', 'SUBMITTED', 'COMPLETED', 'APPROVED', 'VERIFIED', 'PASSED', 'PASS', 'CLOSED', 'LOCKED']);
  const failStatuses = new Set(['REJECTED', 'FAILED', 'FLAGGED', 'REJECT']);

  const latestReportedSqc = effectiveOwnReports.find((s) => {
    const st = String(s.status || '').toUpperCase();
    return reportedPassEligibleStatuses.has(st) || failStatuses.has(st);
  });

  const latestDraftSqc = !latestReportedSqc
    ? effectiveOwnReports.find((s) => String(s.status || '').toUpperCase() === 'DRAFT')
    : undefined;

  let targetOutcome: 'PASS' | 'FAIL' | 'DRAFT' | null = null;
  let latestSqcId: string | undefined;
  let latestSqcStatus: string | undefined;
  let latestSqcTs = 0;

  if (latestReportedSqc) {
    const st = String(latestReportedSqc.status || '').toUpperCase();
    latestSqcId = latestReportedSqc.id;
    latestSqcStatus = st;
    latestSqcTs = latestReportedSqc.updatedAt || latestReportedSqc.createdAt || parseUnixSeconds(latestReportedSqc.date) || 0;
    if (
      failStatuses.has(st) ||
      Number(latestReportedSqc.failedQuantity || 0) > 0 ||
      Boolean(latestReportedSqc.hasJsonFail)
    ) {
      targetOutcome = 'FAIL';
    } else {
      targetOutcome = 'PASS';
    }
  } else if (latestDraftSqc) {
    targetOutcome = 'DRAFT';
    latestSqcId = latestDraftSqc.id;
    latestSqcStatus = String(latestDraftSqc.status || 'DRAFT').toUpperCase();
    latestSqcTs = latestDraftSqc.updatedAt || latestDraftSqc.createdAt || parseUnixSeconds(latestDraftSqc.date) || 0;
  } else if (matchingSub.length > 0) {
    const latestSubRes = String(matchingSub[0]?.inspection_result || '').toUpperCase();
    latestSqcTs = parseUnixSeconds(matchingSub[0]?.created_at) || 0;
    if (latestSubRes === 'REJECT') targetOutcome = 'FAIL';
    else if (['PASS', 'CONDITIONAL_PASS'].includes(latestSubRes)) targetOutcome = 'PASS';
  }

  if (!targetOutcome) {
    return { evaluated: noChange, summary };
  }

  // Guard: If QC Lead manually returned booking for supplement *after* the SQC report timestamp, do not overwrite manual decision
  const isManualSupplementReturn = bStatus === 'RETURNED_FOR_SUPPLEMENT' && booking.sqcResult !== 'FAIL';
  if (isManualSupplementReturn && booking.rejectedAt && latestSqcTs && booking.rejectedAt > latestSqcTs) {
    return { evaluated: noChange, summary };
  }

  if (targetOutcome === 'PASS') {
    const needsUpdate =
      isManualOverrideActive ||
      bStatus !== 'COMPLETED' ||
      booking.sqcResult !== 'PASS' ||
      Boolean(latestSqcId && booking.lastSqcId !== latestSqcId);
    return {
      evaluated: {
        id: booking.id,
        bookingCode: booking.bookingCode,
        poNumber: booking.poNumber,
        oldStatus: bStatus,
        newStatus: 'COMPLETED',
        newSqcResult: 'PASS',
        lastSqcId: latestSqcId || booking.lastSqcId,
        lastSqcStatus: latestSqcStatus || booking.lastSqcStatus,
        rejectionReason: '',
        requesterId: booking.requesterId,
        clearManualOverride: isManualOverrideActive,
        needsUpdate,
        transitionType: needsUpdate ? 'COMPLETE' : 'NONE',
      },
      summary,
    };
  }

  if (targetOutcome === 'FAIL') {
    const needsUpdate =
      isManualOverrideActive ||
      bStatus !== 'RETURNED_FOR_SUPPLEMENT' ||
      booking.sqcResult !== 'FAIL' ||
      Boolean(latestSqcId && booking.lastSqcId !== latestSqcId);
    const defaultFailReason = 'Kết quả nghiệm thu SQC: KHÔNG ĐẠT / FAIL (Yêu cầu kiểm lại)';
    return {
      evaluated: {
        id: booking.id,
        bookingCode: booking.bookingCode,
        poNumber: booking.poNumber,
        oldStatus: bStatus,
        newStatus: 'RETURNED_FOR_SUPPLEMENT',
        newSqcResult: 'FAIL',
        lastSqcId: latestSqcId || booking.lastSqcId,
        lastSqcStatus: latestSqcStatus || booking.lastSqcStatus,
        rejectionReason: booking.rejectionReason || defaultFailReason,
        requesterId: booking.requesterId,
        clearManualOverride: isManualOverrideActive,
        needsUpdate,
        transitionType: needsUpdate ? 'FAIL' : 'NONE',
      },
      summary,
    };
  }

  // DRAFT SQC exists and booking is still PENDING, ASSIGNED, or superseded manual override -> IN_PROGRESS
  if (
    targetOutcome === 'DRAFT' &&
    (isManualOverrideActive || bStatus === 'PENDING' || bStatus === 'ASSIGNED')
  ) {
    return {
      evaluated: {
        id: booking.id,
        bookingCode: booking.bookingCode,
        poNumber: booking.poNumber,
        oldStatus: bStatus,
        newStatus: 'IN_PROGRESS',
        newSqcResult: booking.sqcResult,
        lastSqcId: latestSqcId || booking.lastSqcId,
        lastSqcStatus: latestSqcStatus || booking.lastSqcStatus,
        rejectionReason: booking.rejectionReason,
        requesterId: booking.requesterId,
        clearManualOverride: isManualOverrideActive,
        needsUpdate: true,
        transitionType: 'IN_PROGRESS',
      },
      summary,
    };
  }

  return { evaluated: noChange, summary };
}

async function persistEvaluatedBookingUpdates(
  updates: EvaluatedBookingSync[],
  mode: 'AUTO_LOAD' | 'MANUAL_RECONCILE'
) {
  const nowTs = Math.floor(Date.now() / 1000);
  const toPersist = updates.filter(u => u.needsUpdate);

  for (const item of toPersist) {
    const patchPayload: Record<string, any> = {
      ...(item.newSqcResult ? { sqcResult: item.newSqcResult } : {}),
      ...(item.lastSqcId ? { lastSqcId: item.lastSqcId } : {}),
      ...(item.lastSqcStatus ? { lastSqcStatus: item.lastSqcStatus } : {}),
      lastSqcUpdatedAt: nowTs,
      ...(item.clearManualOverride ? { manualStatusOverride: false, manualClearedAt: nowTs } : {}),
    };

    if (item.newStatus === 'COMPLETED') {
      patchPayload.rejectionReason = '';
    } else if (item.newStatus === 'RETURNED_FOR_SUPPLEMENT' && item.newSqcResult === 'FAIL') {
      patchPayload.rejectionReason =
        item.rejectionReason || 'Kết quả nghiệm thu SQC: KHÔNG ĐẠT / FAIL (Yêu cầu kiểm lại)';
    }

    await query(
      `UPDATE ${SCHEMA}.subcontractor_bookings
       SET status = $1,
           version = COALESCE(version, 1) + 1,
           updated_at = $2,
           data = COALESCE(data, '{}'::jsonb) || $3::jsonb
       WHERE id = $4 AND deleted_at IS NULL`,
      [item.newStatus, nowTs, JSON.stringify(patchPayload), item.id]
    );

    const auditAction =
      mode === 'AUTO_LOAD'
        ? 'AUTO_SYNC_BOOKING_FROM_SQC'
        : item.transitionType === 'COMPLETE'
          ? 'RECONCILE_COMPLETE_BOOKING'
          : item.transitionType === 'FAIL'
            ? 'RECONCILE_RETURN_BOOKING'
            : 'RECONCILE_PROGRESS_BOOKING';

    await writeAuditLog({
      userId: mode === 'AUTO_LOAD' ? 'system-auto-audit' : 'system-reconcile',
      action: auditAction,
      entityType: 'subcontractor_booking',
      entityId: item.id,
      oldValue: { status: item.oldStatus },
      newValue: {
        status: item.newStatus,
        sqc_result: item.newSqcResult || null,
        last_sqc_id: item.lastSqcId || null,
        booking_code: item.bookingCode,
        po_number: item.poNumber,
      },
    });

    if (
      mode === 'MANUAL_RECONCILE' &&
      item.transitionType === 'FAIL' &&
      item.oldStatus !== 'RETURNED_FOR_SUPPLEMENT' &&
      item.requesterId
    ) {
      createNotificationRecord({
        userId: item.requesterId,
        type: 'ALERT',
        title: `⚠️ Đã nghiệm thu (FAIL) - Cần kiểm lại: ${item.bookingCode}`,
        message: `PO: ${item.poNumber || '---'} | Kết quả nghiệm thu SQC: KHÔNG ĐẠT (Yêu cầu kiểm lại)`,
        link: { view: 'SUBCONTRACTOR_BOOKING', id: item.id },
        data: { link: { view: 'SUBCONTRACTOR_BOOKING', id: item.id } },
      }).catch(() => {});
    }
  }
}

function findPersistedSqcMismatchReason(
  booking: {
    id: string;
    bookingCode: string;
    supplierId?: string | null;
    supplierName?: string | null;
    lastSqcId?: string | null;
    manualStatusOverride?: boolean;
  },
  sqcById: Map<string, SqcLightRow>
): string | null {
  if (booking.manualStatusOverride) return null;
  const lastSqcId = String(booking.lastSqcId || '').trim();
  if (!lastSqcId) return null;
  const sqc = sqcById.get(lastSqcId);
  if (!sqc) return null;

  const bkCodeLower = String(booking.bookingCode || '').trim().toLowerCase();
  const sBookingId = String(sqc.bookingId || '').trim();
  const sBookingCodeLower = String(sqc.bookingCode || '').trim().toLowerCase();
  const hasExplicitSqcBooking = Boolean(sBookingId || sBookingCodeLower);

  if (hasExplicitSqcBooking) {
    const matchesThisBooking =
      (sBookingId && sBookingId === booking.id) ||
      (sBookingCodeLower && bkCodeLower && sBookingCodeLower === bkCodeLower);
    if (!matchesThisBooking) {
      return `SQC ${lastSqcId} gắn trực tiếp Book khác (${sqc.bookingCode || sqc.bookingId})`;
    }
    return null;
  }

  const supplierOk = areBookingAndSqcSuppliersCompatible(
    booking.supplierName,
    booking.supplierId,
    sqc.supplier
  );
  if (!supplierOk) {
    return `SQC ${lastSqcId} thuộc nhà cung cấp khác (${sqc.supplier || 'không rõ'})`;
  }
  return null;
}

const SYNC_ROLLBACK_ACTIONS = new Set([
  'AUTO_SYNC_BOOKING_FROM_SQC',
  'RECONCILE_COMPLETE_BOOKING',
  'RECONCILE_RETURN_BOOKING',
  'RECONCILE_PROGRESS_BOOKING',
  'ROLLBACK_MISMATCHED_SQC_SYNC',
]);

const ALLOWED_BOOKING_RESTORE_STATUSES = new Set([
  'PENDING',
  'ASSIGNED',
  'RETURNED_FOR_SUPPLEMENT',
  'IN_PROGRESS',
]);

async function rollbackSingleMismatchedBookingRow(params: {
  id: string;
  bookingCode: string;
  supplierName?: string | null;
  assignedQcId?: string | null;
  assignedQcName?: string | null;
  oldStatus: string;
  extraData: Record<string, any>;
  lastSqcId: string;
  mismatchReason: string;
  nowTs?: number;
}): Promise<{
  restoredStatus: SubcontractorBooking['status'];
  clearedAutoReason: boolean;
  rolledBackMismatchedSqcIds: string[];
  updatedAt: number;
}> {
  const nowTs = params.nowTs || Math.floor(Date.now() / 1000);
  let restoredStatus: SubcontractorBooking['status'] =
    String(params.assignedQcId || '').trim() || String(params.assignedQcName || '').trim()
      ? 'ASSIGNED'
      : 'PENDING';

  try {
    const alRes = await query(
      `SELECT action, old_value, new_value
       FROM ${SCHEMA}.audit_logs
       WHERE entity_id = $1
       ORDER BY timestamp DESC
       LIMIT 30`,
      [params.id]
    );
    for (const al of alRes.rows) {
      const action = String(al.action || '').toUpperCase();
      if (SYNC_ROLLBACK_ACTIONS.has(action)) {
        const oldSt = String(al.old_value?.status || '').toUpperCase().trim();
        if (ALLOWED_BOOKING_RESTORE_STATUSES.has(oldSt)) {
          restoredStatus = oldSt as SubcontractorBooking['status'];
        }
        continue;
      }
      const newSt = String(al.new_value?.status || '').toUpperCase().trim();
      if (ALLOWED_BOOKING_RESTORE_STATUSES.has(newSt)) {
        restoredStatus = newSt as SubcontractorBooking['status'];
        break;
      }
    }
  } catch (alErr) {
    console.warn('Audit log lookup warning during rollback:', alErr);
  }

  const existingRej = String(params.extraData?.rejectionReason || '');
  const wasAutoFailReason =
    existingRej.includes(params.lastSqcId) ||
    existingRej.includes('KHÔNG ĐẠT / FAIL');

  const rolledBackMismatchedSqcIds = Array.from(
    new Set(
      [
        params.extraData?.rolledBackMismatchedSqcId,
        ...(Array.isArray(params.extraData?.rolledBackMismatchedSqcIds)
          ? params.extraData.rolledBackMismatchedSqcIds
          : []),
        params.lastSqcId,
      ]
        .map((v) => String(v || '').trim())
        .filter(Boolean)
    )
  );

  const patchPayload: Record<string, any> = {
    sqcResult: null,
    lastSqcId: null,
    lastSqcStatus: null,
    lastSqcUpdatedAt: null,
    rolledBackMismatchedSqcId: params.lastSqcId,
    rolledBackMismatchedSqcIds,
    rolledBackAt: nowTs,
    ...(wasAutoFailReason ? { rejectionReason: '' } : {}),
  };

  await query(
    `UPDATE ${SCHEMA}.subcontractor_bookings
     SET status = $1,
         version = COALESCE(version, 1) + 1,
         updated_at = $2,
         data = COALESCE(data, '{}'::jsonb) || $3::jsonb
     WHERE id = $4 AND deleted_at IS NULL`,
    [restoredStatus, nowTs, JSON.stringify(patchPayload), params.id]
  );

  await writeAuditLog({
    userId: 'system-rollback',
    action: 'ROLLBACK_MISMATCHED_SQC_SYNC',
    entityType: 'subcontractor_booking',
    entityId: params.id,
    oldValue: {
      status: params.oldStatus,
      sqc_result: params.extraData?.sqcResult || null,
      last_sqc_id: params.lastSqcId,
      booking_code: params.bookingCode,
      supplier_name: params.supplierName || '',
    },
    newValue: {
      status: restoredStatus,
      sqc_result: null,
      last_sqc_id: null,
      booking_code: params.bookingCode,
      reason: params.mismatchReason,
    },
  });

  return {
    restoredStatus,
    clearedAutoReason: wasAutoFailReason,
    rolledBackMismatchedSqcIds,
    updatedAt: nowTs,
  };
}

export async function rollbackMismatchedSqcBookings(): Promise<{
  rolledBackCount: number;
  rolledBackBookings: Array<{
    id: string;
    bookingCode: string;
    supplierName: string;
    oldStatus: string;
    restoredStatus: string;
    removedSqcId: string;
    reason: string;
  }>;
}> {
  const rolledBackBookings: Array<{
    id: string;
    bookingCode: string;
    supplierName: string;
    oldStatus: string;
    restoredStatus: string;
    removedSqcId: string;
    reason: string;
  }> = [];

  try {
    const [bksRes, sqcRows] = await Promise.all([
      query(`
        SELECT id, booking_code, po_number, supplier_id, supplier_name, assigned_qc_id, assigned_qc_name,
               sqc_type, requested_date, status, data
        FROM ${SCHEMA}.subcontractor_bookings
        WHERE deleted_at IS NULL
          AND UPPER(COALESCE(status, '')) <> 'CANCELLED'
          AND COALESCE(data->>'lastSqcId', '') <> ''
          AND COALESCE(data->>'manualStatusOverride', 'false') <> 'true'
      `),
      fetchAllSqcLightSummaries(),
    ]);

    if (bksRes.rows.length === 0 || sqcRows.length === 0) {
      return { rolledBackCount: 0, rolledBackBookings };
    }

    const sqcById = new Map<string, SqcLightRow>();
    for (const s of sqcRows) {
      if (s?.id && !sqcById.has(s.id)) {
        sqcById.set(s.id, s);
      }
    }

    const nowTs = Math.floor(Date.now() / 1000);

    for (const row of bksRes.rows) {
      const extraData = safeJsonParse<Record<string, any>>(row.data, {});
      const lastSqcId = String(extraData?.lastSqcId || '').trim();
      if (!lastSqcId) continue;

      const mismatchReason = findPersistedSqcMismatchReason(
        {
          id: row.id,
          bookingCode: row.booking_code,
          supplierId: row.supplier_id,
          supplierName: row.supplier_name,
          lastSqcId,
          manualStatusOverride: Boolean(extraData?.manualStatusOverride),
        },
        sqcById
      );
      if (!mismatchReason) continue;

      const oldStatus = String(row.status || '').toUpperCase().trim();
      const rb = await rollbackSingleMismatchedBookingRow({
        id: row.id,
        bookingCode: row.booking_code,
        supplierName: row.supplier_name,
        assignedQcId: row.assigned_qc_id,
        assignedQcName: row.assigned_qc_name,
        oldStatus,
        extraData,
        lastSqcId,
        mismatchReason,
        nowTs,
      });

      rolledBackBookings.push({
        id: row.id,
        bookingCode: row.booking_code,
        supplierName: row.supplier_name || '',
        oldStatus,
        restoredStatus: rb.restoredStatus,
        removedSqcId: lastSqcId,
        reason: mismatchReason,
      });
    }

    return {
      rolledBackCount: rolledBackBookings.length,
      rolledBackBookings,
    };
  } catch (e: any) {
    console.warn('rollbackMismatchedSqcBookings warning:', e?.message || e);
    return { rolledBackCount: 0, rolledBackBookings };
  }
}

export async function reconcileSubcontractorBookings() {
  try {
    const rollbackRes = await rollbackMismatchedSqcBookings();

    const [bookingsRes, sqcRows, subInspRes] = await Promise.all([
      query(`
        SELECT id, booking_code, po_number, supplier_id, supplier_name, sqc_type,
               requested_date, status, requester_id, items_json, data
        FROM ${SCHEMA}.subcontractor_bookings
        WHERE deleted_at IS NULL AND UPPER(COALESCE(status, '')) <> 'CANCELLED'
      `),
      fetchAllSqcLightSummaries(),
      query(`
        SELECT booking_id, booking_code, inspection_result, created_at
        FROM ${SCHEMA}.subcontractor_inspections
        ORDER BY created_at DESC
      `).catch(() => ({ rows: [] as any[] })),
    ]);

    const candidates: BookingSyncCandidate[] = bookingsRes.rows.map((row: any) => {
      const bExtra = safeJsonParse(row.data, {}) as any;
      const rolledBackList = Array.from(
        new Set(
          [
            bExtra?.rolledBackMismatchedSqcId,
            ...(Array.isArray(bExtra?.rolledBackMismatchedSqcIds) ? bExtra.rolledBackMismatchedSqcIds : []),
          ]
            .map((v: any) => String(v || '').trim())
            .filter(Boolean)
        )
      );
      return {
        id: row.id,
        bookingCode: row.booking_code,
        poNumber: row.po_number || '',
        prNumber: bExtra?.prNumber || bExtra?.pr_number || undefined,
        supplierId: row.supplier_id || undefined,
        supplierName: row.supplier_name || undefined,
        sqcType: row.sqc_type || bExtra?.sqcType || 'SQC_BTP',
        requestedDate: parseInt(row.requested_date || '0', 10) || 0,
        status: String(row.status || ''),
        requesterId: row.requester_id || undefined,
        sqcResult: bExtra?.sqcResult === 'PASS' || bExtra?.sqcResult === 'FAIL' ? bExtra.sqcResult : undefined,
        lastSqcId: bExtra?.lastSqcId || undefined,
        lastSqcStatus: bExtra?.lastSqcStatus || undefined,
        rejectedAt: bExtra?.rejectedAt ? parseInt(bExtra.rejectedAt, 10) : undefined,
        rejectionReason: bExtra?.rejectionReason || undefined,
        manualStatusOverride: Boolean(bExtra?.manualStatusOverride),
        manualOverrideAt: bExtra?.manualOverrideAt ? parseInt(bExtra.manualOverrideAt, 10) : undefined,
        rolledBackMismatchedSqcIds: rolledBackList,
        items: safeJsonParse(row.items_json, []),
      };
    });

    const allPoTokens = Array.from(new Set(candidates.flatMap(c => splitBookingPoTokens(c.poNumber))));
    const allPrTokens = Array.from(new Set(candidates.flatMap(c => collectBookingPrTokens(c))));
    const bridge = await lookupErpPoPrBridge(allPoTokens, allPrTokens);

    const evaluations = candidates.map((c) => evaluateBookingSyncFromSqc(c, sqcRows, bridge, subInspRes.rows).evaluated);
    const updates = evaluations.filter(e => e.needsUpdate);

    await persistEvaluatedBookingUpdates(updates, 'MANUAL_RECONCILE');

    const completedBookings = updates.filter(u => u.transitionType === 'COMPLETE').map(u => ({
      id: u.id,
      booking_code: u.bookingCode,
      po_number: u.poNumber,
      old_status: u.oldStatus,
      last_sqc_id: u.lastSqcId,
      last_sqc_status: u.lastSqcStatus,
    }));
    const rejectedBookings = updates.filter(u => u.transitionType === 'FAIL').map(u => ({
      id: u.id,
      booking_code: u.bookingCode,
      po_number: u.poNumber,
      old_status: u.oldStatus,
      requester_id: u.requesterId,
      last_sqc_id: u.lastSqcId,
      last_sqc_status: u.lastSqcStatus,
    }));

    return {
      success: true,
      updatedCount: updates.length,
      completedCount: completedBookings.length,
      rejectedCount: rejectedBookings.length,
      rolledBackCount: rollbackRes.rolledBackCount,
      rolledBackBookings: rollbackRes.rolledBackBookings,
      completedBookings,
      rejectedBookings,
    };
  } catch (e: any) {
    console.error("Error reconciling subcontractor bookings:", e);
    return { success: false, updatedCount: 0, error: e.message };
  }
}

export async function getSubcontractorBookings(filters: any = {}) {
  let sql = `
    WITH batch_ranks AS (
      SELECT
        id,
        ROW_NUMBER() OVER (
          PARTITION BY LOWER(TRIM(po_number)), LOWER(TRIM(COALESCE(NULLIF(supplier_id, ''), supplier_name, '')))
          ORDER BY created_at ASC, id ASC
        )::INT AS batch_number,
        COUNT(*) OVER (
          PARTITION BY LOWER(TRIM(po_number)), LOWER(TRIM(COALESCE(NULLIF(supplier_id, ''), supplier_name, '')))
        )::INT AS total_batches_for_po
      FROM ${SCHEMA}.subcontractor_bookings
      WHERE deleted_at IS NULL
        AND UPPER(COALESCE(status, '')) <> 'CANCELLED'
        AND TRIM(COALESCE(po_number, '')) <> ''
    )
    SELECT
      sb.id,
      sb.booking_code,
      sb.po_id,
      sb.po_number,
      sb.supplier_id,
      sb.supplier_name,
      sb.requester_id,
      sb.requester_name,
      sb.location_address,
      sb.contact_person,
      sb.contact_phone,
      sb.requested_date,
      sb.assigned_qc_id,
      sb.assigned_qc_name,
      sb.status,
      sb.notes,
      sb.sqc_type,
      sb.items_json,
      sb.documents_json,
      sb.data,
      sb.created_at,
      sb.updated_at,
      sb.version,
      br.batch_number,
      br.total_batches_for_po
    FROM ${SCHEMA}.subcontractor_bookings sb
    LEFT JOIN batch_ranks br ON br.id = sb.id
    WHERE sb.deleted_at IS NULL`;
  const params: any[] = [];
  let idx = 1;

  if (filters.status && filters.status !== 'ALL') {
    sql += ` AND sb.status = $${idx++}`;
    params.push(filters.status);
  }
  const unassignedRaw = filters.assignedQcUnassigned ?? filters.assigned_qc_unassigned;
  const rawQcId = String(filters.assignedQcId || filters.assigned_qc_id || '').trim();
  const rawQcName = String(filters.assignedQcName || filters.assigned_qc_name || '').trim();
  const isUnassignedFilter =
    unassignedRaw === true ||
    unassignedRaw === 'true' ||
    unassignedRaw === '1' ||
    rawQcId === '__UNASSIGNED__';

  // [Update - Lịch Nghiệm Thu GCN] - [2026-11-30 / v3.1.0] - Hỗ trợ lọc QC phụ trách (bao gồm Chưa phân công) và Người book
  if (isUnassignedFilter) {
    sql += ` AND (sb.assigned_qc_id IS NULL OR TRIM(sb.assigned_qc_id) = '') AND TRIM(COALESCE(sb.assigned_qc_name, '')) = ''`;
  } else if (rawQcId) {
    if (rawQcName) {
      sql += ` AND (sb.assigned_qc_id = $${idx} OR sb.assigned_qc_name ILIKE $${idx + 1})`;
      params.push(rawQcId, `%${rawQcName}%`);
      idx += 2;
    } else {
      sql += ` AND sb.assigned_qc_id = $${idx++}`;
      params.push(rawQcId);
    }
  } else if (rawQcName) {
    sql += ` AND sb.assigned_qc_name ILIKE $${idx++}`;
    params.push(`%${rawQcName}%`);
  }

  const rawRequesterId = String(filters.requesterId || filters.requester_id || '').trim();
  const rawRequesterName = String(filters.requesterName || filters.requester_name || '').trim();
  if (rawRequesterId) {
    if (rawRequesterName) {
      sql += ` AND (sb.requester_id = $${idx} OR sb.requester_name ILIKE $${idx + 1})`;
      params.push(rawRequesterId, `%${rawRequesterName}%`);
      idx += 2;
    } else {
      sql += ` AND sb.requester_id = $${idx++}`;
      params.push(rawRequesterId);
    }
  } else if (rawRequesterName) {
    sql += ` AND sb.requester_name ILIKE $${idx++}`;
    params.push(`%${rawRequesterName}%`);
  }

  if (filters.search) {
    sql += ` AND (sb.booking_code ILIKE $${idx} OR sb.po_number ILIKE $${idx} OR sb.supplier_name ILIKE $${idx} OR sb.contact_person ILIKE $${idx} OR sb.assigned_qc_name ILIKE $${idx} OR sb.requester_name ILIKE $${idx} OR sb.items_json::text ILIKE $${idx})`;
    params.push(`%${filters.search}%`);
    idx++;
  }

  sql += ` ORDER BY sb.created_at DESC`;

  const [res, lightSqcRows, subInspRes] = await Promise.all([
    query(sql, params),
    fetchAllSqcLightSummaries().catch((err) => {
      console.warn("fetchAllSqcLightSummaries warning:", err);
      return [] as SqcLightRow[];
    }),
    query(`
      SELECT booking_id, booking_code, inspection_result, created_at
      FROM ${SCHEMA}.subcontractor_inspections
      ORDER BY created_at DESC
    `).catch(() => ({ rows: [] as any[] })),
  ]);

  const bookingPrExtras = new Map<string, string | undefined>();
  const bookingExtraDataMap = new Map<string, Record<string, any>>();
  const bookingRolledBackMap = new Map<string, string[]>();
  let bookings: SubcontractorBooking[] = res.rows.map((row: any): SubcontractorBooking => {
    const extraData = safeJsonParse(row.data, {}) as any;
    bookingExtraDataMap.set(row.id, extraData);
    bookingRolledBackMap.set(
      row.id,
      Array.from(
        new Set(
          [
            extraData?.rolledBackMismatchedSqcId,
            ...(Array.isArray(extraData?.rolledBackMismatchedSqcIds)
              ? extraData.rolledBackMismatchedSqcIds
              : []),
          ]
            .map((v: any) => String(v || '').trim())
            .filter(Boolean)
        )
      )
    );
    const prExtra = extraData.prNumber || extraData.pr_number || undefined;
    bookingPrExtras.set(row.id, prExtra);
    const parsedItems = safeJsonParse<SubcontractorBookingItem[]>(row.items_json, []);
    const poNumbers = collectBookingAllPoTokens({
      poNumber: row.po_number,
      poNumbers: Array.isArray(extraData.poNumbers) ? extraData.poNumbers : undefined,
      prNumber: prExtra,
      items: parsedItems,
    });
    const supplierMismatchWarnings = sanitizeSupplierMismatchWarnings(extraData.supplierMismatchWarnings);
    return {
      id: row.id,
      bookingCode: row.booking_code,
      poId: row.po_id,
      poNumber: row.po_number || poNumbers.join(', '),
      poNumbers,
      ...(supplierMismatchWarnings ? { supplierMismatchWarnings } : {}),
      supplierId: row.supplier_id,
      supplierName: row.supplier_name,
      requesterId: row.requester_id,
      requesterName: row.requester_name || extraData.requesterName || 'Chuyên viên Mua hàng',
      locationAddress: row.location_address,
      contactPerson: row.contact_person,
      contactPhone: row.contact_phone,
      requestedDate: parseInt(row.requested_date || '0'),
      assignedQcId: row.assigned_qc_id,
      assignedQcName: row.assigned_qc_name,
      status: row.status,
      notes: row.notes,
      sqcType: row.sqc_type || extraData.sqcType || 'SQC_BTP',
      commodityLine: extraData.commodityLine || '',
      rejectionReason: extraData.rejectionReason || '',
      suggestedDate: extraData.suggestedDate ? parseInt(extraData.suggestedDate) : undefined,
      rejectedAt: extraData.rejectedAt ? parseInt(extraData.rejectedAt) : undefined,
      rejectedByName: extraData.rejectedByName || '',
      sqcResult: extraData.sqcResult === 'PASS' || extraData.sqcResult === 'FAIL' ? extraData.sqcResult : undefined,
      lastSqcId: extraData.lastSqcId || undefined,
      lastSqcStatus: extraData.lastSqcStatus || undefined,
      manualStatusOverride: Boolean(extraData.manualStatusOverride),
      manualOverrideResult: extraData.manualOverrideResult === 'PASS' || extraData.manualOverrideResult === 'FAIL' ? extraData.manualOverrideResult : undefined,
      manualOverrideReason: extraData.manualOverrideReason || undefined,
      manualOverrideById: extraData.manualOverrideById || undefined,
      manualOverrideByName: extraData.manualOverrideByName || undefined,
      manualOverrideAt: extraData.manualOverrideAt ? parseInt(extraData.manualOverrideAt, 10) : undefined,
      manualOverrideSqcRef: extraData.manualOverrideSqcRef || undefined,
      items: parsedItems,
      documents: safeJsonParse(row.documents_json, {
        materialSpecUrl: '',
        approvedSampleUrl: '',
        shopdrawingUrl: '',
        qualityAgreementUrl: ''
      }),
      createdAt: parseInt(row.created_at || '0'),
      updatedAt: parseInt(row.updated_at || '0'),
      version: row.version || 1,
      batchNumber: row.batch_number ? Number(row.batch_number) : undefined,
      totalBatchesForPo: row.total_batches_for_po ? Number(row.total_batches_for_po) : undefined,
    };
  });

  if (bookings.length > 0 && (lightSqcRows.length > 0 || subInspRes.rows.length > 0)) {
    const sqcById = new Map<string, SqcLightRow>();
    for (const s of lightSqcRows) {
      if (s?.id && !sqcById.has(s.id)) sqcById.set(s.id, s);
    }

    const allBookingPoTokens = Array.from(new Set(
      bookings.flatMap(b => collectBookingAllPoTokens({ poNumber: b.poNumber, poNumbers: b.poNumbers, items: b.items }))
    ));
    const allBookingPrTokens = Array.from(new Set(
      bookings.flatMap(b => collectBookingPrTokens({ prNumber: bookingPrExtras.get(b.id), items: b.items }))
    ));
    const bridge = await lookupErpPoPrBridge(allBookingPoTokens, allBookingPrTokens);

    const pendingDbUpdates: EvaluatedBookingSync[] = [];
    const nowTs = Math.floor(Date.now() / 1000);

    for (const bk of bookings) {
      // Read-time self-healing: if lastSqcId belongs to another booking or conflicting supplier, roll back immediately
      if (String(bk.status || '').toUpperCase() !== 'CANCELLED' && bk.lastSqcId && !bk.manualStatusOverride) {
        const mismatchReason = findPersistedSqcMismatchReason(
          {
            id: bk.id,
            bookingCode: bk.bookingCode,
            supplierId: bk.supplierId,
            supplierName: bk.supplierName,
            lastSqcId: bk.lastSqcId,
            manualStatusOverride: bk.manualStatusOverride,
          },
          sqcById
        );
        if (mismatchReason) {
          try {
            const rb = await rollbackSingleMismatchedBookingRow({
              id: bk.id,
              bookingCode: bk.bookingCode,
              supplierName: bk.supplierName,
              assignedQcId: bk.assignedQcId,
              assignedQcName: bk.assignedQcName,
              oldStatus: String(bk.status || '').toUpperCase().trim(),
              extraData: bookingExtraDataMap.get(bk.id) || {},
              lastSqcId: String(bk.lastSqcId).trim(),
              mismatchReason,
              nowTs,
            });
            bk.status = rb.restoredStatus;
            bk.sqcResult = undefined;
            bk.lastSqcId = undefined;
            bk.lastSqcStatus = undefined;
            if (rb.clearedAutoReason) bk.rejectionReason = '';
            bk.version = (bk.version || 1) + 1;
            bk.updatedAt = rb.updatedAt;
            bookingRolledBackMap.set(bk.id, rb.rolledBackMismatchedSqcIds);
          } catch (rbErr) {
            console.warn('Read-time rollback warning:', rbErr);
          }
        }
      }

      const { evaluated, summary } = evaluateBookingSyncFromSqc(
        {
          id: bk.id,
          bookingCode: bk.bookingCode,
          poNumber: bk.poNumber,
          prNumber: bookingPrExtras.get(bk.id),
          supplierId: bk.supplierId,
          supplierName: bk.supplierName,
          sqcType: bk.sqcType,
          requestedDate: bk.requestedDate,
          status: bk.status,
          requesterId: bk.requesterId,
          sqcResult: bk.sqcResult,
          lastSqcId: bk.lastSqcId,
          lastSqcStatus: bk.lastSqcStatus,
          rejectedAt: bk.rejectedAt,
          rejectionReason: bk.rejectionReason,
          manualStatusOverride: bk.manualStatusOverride,
          manualOverrideAt: bk.manualOverrideAt,
          rolledBackMismatchedSqcIds: bookingRolledBackMap.get(bk.id) || [],
          items: bk.items,
        },
        lightSqcRows,
        bridge,
        subInspRes.rows
      );
      bk.relatedSqcSummary = summary;

      if (evaluated.needsUpdate) {
        pendingDbUpdates.push(evaluated);
        bk.status = evaluated.newStatus;
        if (evaluated.newSqcResult) bk.sqcResult = evaluated.newSqcResult;
        if (evaluated.lastSqcId) bk.lastSqcId = evaluated.lastSqcId;
        if (evaluated.lastSqcStatus) bk.lastSqcStatus = evaluated.lastSqcStatus;
        if (evaluated.clearManualOverride) {
          bk.manualStatusOverride = false;
        }
        if (evaluated.newStatus === 'COMPLETED') {
          bk.rejectionReason = '';
        } else if (evaluated.rejectionReason) {
          bk.rejectionReason = evaluated.rejectionReason;
        }
        bk.version = (bk.version || 1) + 1;
        bk.updatedAt = nowTs;
      }
    }

    if (pendingDbUpdates.length > 0) {
      await persistEvaluatedBookingUpdates(pendingDbUpdates, 'AUTO_LOAD').catch((err) => {
        console.warn('Auto-audit sync bookings warning:', err);
      });
    }

    if (filters.status && filters.status !== 'ALL') {
      bookings = bookings.filter(b => b.status === filters.status);
    }
  } else {
    for (const bk of bookings) {
      bk.relatedSqcSummary = {
        totalCount: 0,
        approvedCount: 0,
        pendingCount: 0,
        rejectedCount: 0,
        reportsPreview: []
      };
    }
  }

  return bookings;
}

export async function getSubcontractorBookingById(id: string): Promise<SubcontractorBooking | null> {
  const res = await query(
    `WITH batch_ranks AS (
       SELECT
         id,
         ROW_NUMBER() OVER (
           PARTITION BY LOWER(TRIM(po_number)), LOWER(TRIM(COALESCE(NULLIF(supplier_id, ''), supplier_name, '')))
           ORDER BY created_at ASC, id ASC
         )::INT AS batch_number,
         COUNT(*) OVER (
           PARTITION BY LOWER(TRIM(po_number)), LOWER(TRIM(COALESCE(NULLIF(supplier_id, ''), supplier_name, '')))
         )::INT AS total_batches_for_po
       FROM ${SCHEMA}.subcontractor_bookings
       WHERE deleted_at IS NULL
         AND UPPER(COALESCE(status, '')) <> 'CANCELLED'
         AND TRIM(COALESCE(po_number, '')) <> ''
     )
     SELECT
       sb.id,
       sb.booking_code,
       sb.po_id,
       sb.po_number,
       sb.supplier_id,
       sb.supplier_name,
       sb.requester_id,
       sb.requester_name,
       sb.location_address,
       sb.contact_person,
       sb.contact_phone,
       sb.requested_date,
       sb.assigned_qc_id,
       sb.assigned_qc_name,
       sb.status,
       sb.notes,
       sb.sqc_type,
       sb.items_json,
       sb.documents_json,
       sb.data,
       sb.created_at,
       sb.updated_at,
       sb.version,
       br.batch_number,
       br.total_batches_for_po
     FROM ${SCHEMA}.subcontractor_bookings sb
     LEFT JOIN batch_ranks br ON br.id = sb.id
     WHERE sb.deleted_at IS NULL AND (sb.id = $1 OR sb.booking_code = $1)`,
    [id]
  );
  if (res.rows.length === 0) return null;
  const row = res.rows[0];
  const extraData = safeJsonParse(row.data, {}) as any;
  const parsedItems = safeJsonParse<SubcontractorBookingItem[]>(row.items_json, []);
  const poNumbers = collectBookingAllPoTokens({
    poNumber: row.po_number,
    poNumbers: Array.isArray(extraData.poNumbers) ? extraData.poNumbers : undefined,
    prNumber: extraData.prNumber || extraData.pr_number,
    items: parsedItems,
  });
  const supplierMismatchWarnings = sanitizeSupplierMismatchWarnings(extraData.supplierMismatchWarnings);
  const bookingObj: SubcontractorBooking = {
    id: row.id,
    bookingCode: row.booking_code,
    poId: row.po_id,
    poNumber: row.po_number || poNumbers.join(', '),
    poNumbers,
    ...(supplierMismatchWarnings ? { supplierMismatchWarnings } : {}),
    supplierId: row.supplier_id,
    supplierName: row.supplier_name,
    requesterId: row.requester_id,
    requesterName: row.requester_name || extraData.requesterName || 'Chuyên viên Mua hàng',
    locationAddress: row.location_address,
    contactPerson: row.contact_person,
    contactPhone: row.contact_phone,
    requestedDate: parseInt(row.requested_date || '0'),
    assignedQcId: row.assigned_qc_id,
    assignedQcName: row.assigned_qc_name,
    status: row.status,
    notes: row.notes,
    sqcType: row.sqc_type || extraData.sqcType || 'SQC_BTP',
    commodityLine: extraData.commodityLine || '',
    rejectionReason: extraData.rejectionReason || '',
    suggestedDate: extraData.suggestedDate ? parseInt(extraData.suggestedDate) : undefined,
    rejectedAt: extraData.rejectedAt ? parseInt(extraData.rejectedAt) : undefined,
    rejectedByName: extraData.rejectedByName || '',
    sqcResult: extraData.sqcResult === 'PASS' || extraData.sqcResult === 'FAIL' ? extraData.sqcResult : undefined,
    lastSqcId: extraData.lastSqcId || undefined,
    lastSqcStatus: extraData.lastSqcStatus || undefined,
    manualStatusOverride: Boolean(extraData.manualStatusOverride),
    manualOverrideResult: extraData.manualOverrideResult === 'PASS' || extraData.manualOverrideResult === 'FAIL' ? extraData.manualOverrideResult : undefined,
    manualOverrideReason: extraData.manualOverrideReason || undefined,
    manualOverrideById: extraData.manualOverrideById || undefined,
    manualOverrideByName: extraData.manualOverrideByName || undefined,
    manualOverrideAt: extraData.manualOverrideAt ? parseInt(extraData.manualOverrideAt, 10) : undefined,
    manualOverrideSqcRef: extraData.manualOverrideSqcRef || undefined,
    items: parsedItems,
    documents: safeJsonParse(row.documents_json, {
      materialSpecUrl: '',
      approvedSampleUrl: '',
      shopdrawingUrl: '',
      qualityAgreementUrl: ''
    }),
    createdAt: parseInt(row.created_at || '0'),
    updatedAt: parseInt(row.updated_at || '0'),
    version: row.version || 1,
    batchNumber: row.batch_number ? Number(row.batch_number) : undefined,
    totalBatchesForPo: row.total_batches_for_po ? Number(row.total_batches_for_po) : undefined,
  };

  if (
    String(bookingObj.status || '').toUpperCase() !== 'CANCELLED' &&
    bookingObj.lastSqcId &&
    !bookingObj.manualStatusOverride
  ) {
    try {
      const sqcLite = await fetchSingleSqcSummaryById(bookingObj.lastSqcId);
      if (sqcLite) {
        const mismatchReason = findPersistedSqcMismatchReason(
          {
            id: bookingObj.id,
            bookingCode: bookingObj.bookingCode,
            supplierId: bookingObj.supplierId,
            supplierName: bookingObj.supplierName,
            lastSqcId: bookingObj.lastSqcId,
            manualStatusOverride: bookingObj.manualStatusOverride,
          },
          new Map([[sqcLite.id, sqcLite]])
        );
        if (mismatchReason) {
          const rb = await rollbackSingleMismatchedBookingRow({
            id: bookingObj.id,
            bookingCode: bookingObj.bookingCode,
            supplierName: bookingObj.supplierName,
            assignedQcId: bookingObj.assignedQcId,
            assignedQcName: bookingObj.assignedQcName,
            oldStatus: String(bookingObj.status || '').toUpperCase().trim(),
            extraData,
            lastSqcId: bookingObj.lastSqcId,
            mismatchReason,
          });
          bookingObj.status = rb.restoredStatus;
          bookingObj.sqcResult = undefined;
          bookingObj.lastSqcId = undefined;
          bookingObj.lastSqcStatus = undefined;
          if (rb.clearedAutoReason) bookingObj.rejectionReason = '';
          bookingObj.version = (bookingObj.version || 1) + 1;
          bookingObj.updatedAt = rb.updatedAt;
        }
      }
    } catch (rbErr) {
      console.warn('getSubcontractorBookingById read-time rollback warning:', rbErr);
    }
  }

  return bookingObj;
}

export async function updateSubcontractorBooking(
  id: string,
  updates: Partial<SubcontractorBooking>,
  actorId?: string | null
): Promise<SubcontractorBooking | null> {
  const existing = await getSubcontractorBookingById(id);
  if (!existing) {
    const err: any = new Error('Không tìm thấy phiếu Book QC để cập nhật');
    err.statusCode = 404;
    throw err;
  }

  if (
    updates.version !== undefined &&
    existing.version !== undefined &&
    Number(updates.version) !== Number(existing.version)
  ) {
    const err: any = new Error('Phiếu Book QC đã được người khác cập nhật trước đó. Vui lòng tải lại trang.');
    err.statusCode = 409;
    throw err;
  }

  updates = stripTransientMediaUrlParams(updates);
  assertNoNewBase64DataUri(updates, existing, 'Lịch nghiệm thu GCN');

  const fields: string[] = [];
  const params: any[] = [];
  let idx = 1;

  if (updates.status !== undefined) {
    fields.push(`status = $${idx++}`);
    params.push(updates.status);
  }
  if (updates.assignedQcId !== undefined) {
    fields.push(`assigned_qc_id = $${idx++}`);
    params.push(updates.assignedQcId || null);
  }
  if (updates.assignedQcName !== undefined) {
    fields.push(`assigned_qc_name = $${idx++}`);
    params.push(updates.assignedQcName || null);
  }
  if (updates.sqcType !== undefined) {
    fields.push(`sqc_type = $${idx++}`);
    params.push(updates.sqcType);
  }
  if (updates.poId !== undefined) {
    fields.push(`po_id = $${idx++}`);
    params.push(updates.poId || null);
  }
  let sanitizedUpdatePoTokens: string[] | undefined;
  let sanitizedUpdateItems: SubcontractorBookingItem[] | undefined;
  const shouldResyncPoAndItems =
    updates.items !== undefined || updates.poNumber !== undefined || updates.poNumbers !== undefined;

  if (shouldResyncPoAndItems) {
    const mergedItemsRaw = updates.items !== undefined ? updates.items : existing.items;
    const mergedPoRaw = updates.poNumber !== undefined ? updates.poNumber : existing.poNumber;
    const mergedPoNumbersRaw =
      updates.poNumbers !== undefined
        ? updates.poNumbers
        : updates.poNumber !== undefined
          ? undefined
          : existing.poNumbers;
    const { sanitizedItems, poTokens, normalizedPoNumber } = sanitizeBookingItemsAndPo(
      mergedItemsRaw,
      mergedPoRaw,
      mergedPoNumbersRaw
    );
    sanitizedUpdateItems = sanitizedItems;
    sanitizedUpdatePoTokens = poTokens;

    fields.push(`po_number = $${idx++}`);
    params.push(normalizedPoNumber);
    fields.push(`items_json = $${idx++}`);
    params.push(JSON.stringify(sanitizedItems));
  }

  if (updates.supplierId !== undefined) {
    fields.push(`supplier_id = $${idx++}`);
    params.push(updates.supplierId || null);
  }
  if (updates.supplierName !== undefined) {
    fields.push(`supplier_name = $${idx++}`);
    params.push(String(updates.supplierName || '').trim());
  }
  if (updates.locationAddress !== undefined) {
    fields.push(`location_address = $${idx++}`);
    params.push(String(updates.locationAddress || '').trim());
  }
  if (updates.contactPerson !== undefined) {
    fields.push(`contact_person = $${idx++}`);
    params.push(String(updates.contactPerson || '').trim());
  }
  if (updates.contactPhone !== undefined) {
    fields.push(`contact_phone = $${idx++}`);
    params.push(String(updates.contactPhone || '').trim());
  }
  if (updates.requestedDate !== undefined) {
    const parsedTs = parseUnixSeconds(updates.requestedDate);
    if (parsedTs) {
      fields.push(`requested_date = $${idx++}`);
      params.push(parsedTs);
    }
  }
  if (updates.notes !== undefined) {
    fields.push(`notes = $${idx++}`);
    params.push(updates.notes ?? '');
  }
  if (updates.documents !== undefined) {
    const docsJson = typeof updates.documents === 'string' ? updates.documents : JSON.stringify(updates.documents || {});
    fields.push(`documents_json = $${idx++}`);
    params.push(docsJson);
  }

  const dataPatch: Record<string, any> = {};
  if (sanitizedUpdatePoTokens !== undefined) {
    dataPatch.poNumbers = sanitizedUpdatePoTokens;
  }
  if (updates.supplierMismatchWarnings !== undefined) {
    dataPatch.supplierMismatchWarnings = sanitizeSupplierMismatchWarnings(updates.supplierMismatchWarnings) || [];
  }
  if (updates.sqcType !== undefined) dataPatch.sqcType = updates.sqcType;
  if (updates.commodityLine !== undefined) dataPatch.commodityLine = updates.commodityLine;
  if (updates.rejectionReason !== undefined) {
    dataPatch.rejectionReason = String(updates.rejectionReason ?? '').trim();
  }
  if (updates.suggestedDate !== undefined) {
    if (updates.suggestedDate === null || Number(updates.suggestedDate) === 0) {
      dataPatch.suggestedDate = null;
    } else {
      const parsedSuggested = parseUnixSeconds(updates.suggestedDate);
      dataPatch.suggestedDate = parsedSuggested ?? null;
    }
  }
  if (updates.rejectedAt !== undefined) {
    dataPatch.rejectedAt = updates.rejectedAt ? (parseUnixSeconds(updates.rejectedAt) ?? null) : null;
  }
  if (updates.rejectedByName !== undefined) {
    dataPatch.rejectedByName = updates.rejectedByName ? String(updates.rejectedByName).trim() : '';
  }
  if (Object.keys(dataPatch).length > 0) {
    fields.push(`data = COALESCE(data, '{}'::jsonb) || $${idx++}::jsonb`);
    params.push(JSON.stringify(dataPatch));
  }

  fields.push(`version = COALESCE(version, 1) + 1`);
  fields.push(`updated_at = EXTRACT(EPOCH FROM NOW())::BIGINT`);

  params.push(existing.id);
  await query(
    `UPDATE ${SCHEMA}.subcontractor_bookings SET ${fields.join(', ')} WHERE id = $${idx}`,
    params
  );

  const updatedBooking = await getSubcontractorBookingById(existing.id);

  await writeAuditLog({
    userId: actorId || null,
    action: 'UPDATE_SUBCONTRACTOR_BOOKING',
    entityType: 'subcontractor_booking',
    entityId: existing.id,
    oldValue: existing,
    newValue: updatedBooking,
  });

  // [Update - Lịch Nghiệm Thu GCN] - [2026-11-14 / v3.1.0] - Tạo thông báo chuông cho đúng QC được phân công
  if (updates.assignedQcId && updatedBooking && updates.assignedQcId !== existing.assignedQcId) {
    const bCode = updatedBooking.bookingCode || existing.id;
    const title = `📌 Phân công nghiệm thu mới: ${bCode}`;
    const dateFormatted = updatedBooking.requestedDate ? new Date(updatedBooking.requestedDate * 1000).toLocaleDateString('vi-VN') : '---';
    const msg = `Xưởng: ${updatedBooking.supplierName || '---'} | PO: ${updatedBooking.poNumber || '---'} | Ngày nghiệm thu: ${dateFormatted}`;
    createNotificationRecord({
      userId: updates.assignedQcId,
      type: 'ASSIGNMENT',
      title,
      message: msg,
      link: { view: 'SUBCONTRACTOR_BOOKING', id: updatedBooking.id },
      data: { link: { view: 'SUBCONTRACTOR_BOOKING', id: updatedBooking.id } }
    }).catch(err => console.warn('Failed to dispatch assignment notification:', err));
  }

  // Thông báo cho người đặt lịch khi QC phản hồi yêu cầu bổ sung hoặc đề xuất dời ngày
  if (
    updates.status === 'RETURNED_FOR_SUPPLEMENT' &&
    existing.status !== 'RETURNED_FOR_SUPPLEMENT' &&
    updatedBooking?.requesterId
  ) {
    const bCode = updatedBooking.bookingCode || existing.id;
    const suggestedFormatted = updatedBooking.suggestedDate
      ? ` | Đề xuất ngày mới: ${new Date(updatedBooking.suggestedDate * 1000).toLocaleDateString('vi-VN')}`
      : '';
    createNotificationRecord({
      userId: updatedBooking.requesterId,
      type: 'ALERT',
      title: `⚠️ Yêu cầu bổ sung thông tin Book QC: ${bCode}`,
      message: `PO: ${updatedBooking.poNumber || '---'} | Ghi chú: ${updatedBooking.rejectionReason || 'Cần bổ sung hồ sơ'}${suggestedFormatted}`,
      link: { view: 'SUBCONTRACTOR_BOOKING', id: updatedBooking.id },
      data: { link: { view: 'SUBCONTRACTOR_BOOKING', id: updatedBooking.id } }
    }).catch(err => console.warn('Failed to dispatch supplement notification:', err));
  }

  return updatedBooking;
}

export async function manualOverrideSubcontractorBookingStatus(
  id: string,
  payload: {
    result: 'PASS' | 'FAIL';
    reason: string;
    sqcCode?: string;
    version?: number;
  },
  actorUser?: { id?: string | null; name?: string | null; username?: string | null } | null
): Promise<SubcontractorBooking> {
  const existing = await getSubcontractorBookingById(id);
  if (!existing) {
    const err: any = new Error('Không tìm thấy phiếu Book QC để gán trạng thái thủ công');
    err.statusCode = 404;
    throw err;
  }

  const existingStatus = String(existing.status || '').toUpperCase().trim();
  if (existingStatus === 'COMPLETED' || existingStatus === 'CANCELLED') {
    const err: any = new Error(
      existingStatus === 'COMPLETED'
        ? 'Phiếu Book QC đã hoàn thành nghiệm thu (COMPLETED), không thể gán trạng thái thủ công.'
        : 'Phiếu Book QC đã hủy (CANCELLED), không thể gán trạng thái thủ công.'
    );
    err.statusCode = 403;
    throw err;
  }

  if (
    payload.version !== undefined &&
    existing.version !== undefined &&
    Number(payload.version) !== Number(existing.version)
  ) {
    const err: any = new Error('Phiếu Book QC đã được người khác cập nhật trước đó. Vui lòng tải lại dữ liệu.');
    err.statusCode = 409;
    throw err;
  }

  const resultUpper = String(payload.result || '').toUpperCase().trim();
  if (resultUpper !== 'PASS' && resultUpper !== 'FAIL') {
    const err: any = new Error('Kết quả gán thủ công không hợp lệ (chỉ chấp nhận PASS hoặc FAIL).');
    err.statusCode = 400;
    throw err;
  }

  const cleanReason = String(payload.reason || '').trim();
  if (!cleanReason) {
    const err: any = new Error('Vui lòng nhập lý do gán trạng thái thủ công.');
    err.statusCode = 400;
    throw err;
  }

  const cleanSqcCode = String(payload.sqcCode || '').trim().slice(0, 120);
  let matchedSqcStatus: string | undefined;
  if (cleanSqcCode) {
    const inspRes = await query(
      `SELECT id, status FROM ${SCHEMA}.inspections WHERE deleted_at IS NULL AND LOWER(id) = LOWER($1) LIMIT 1`,
      [cleanSqcCode]
    ).catch(() => ({ rows: [] as any[] }));
    if (inspRes.rows[0]) {
      matchedSqcStatus = String(inspRes.rows[0].status || '').toUpperCase().trim() || undefined;
    }
  }

  const nowTs = Math.floor(Date.now() / 1000);
  const actorId = actorUser?.id || null;
  const actorName = String(actorUser?.name || actorUser?.username || actorId || 'Quản lý QC').trim();
  const nextStatus: SubcontractorBooking['status'] =
    resultUpper === 'PASS' ? 'COMPLETED' : 'RETURNED_FOR_SUPPLEMENT';

  const dataPatch: Record<string, any> = {
    sqcResult: resultUpper,
    manualStatusOverride: true,
    manualOverrideResult: resultUpper,
    manualOverrideReason: cleanReason,
    manualOverrideById: actorId || '',
    manualOverrideByName: actorName,
    manualOverrideAt: nowTs,
    manualOverrideSqcRef: cleanSqcCode,
    ...(cleanSqcCode ? { lastSqcId: cleanSqcCode } : {}),
    ...(matchedSqcStatus ? { lastSqcStatus: matchedSqcStatus } : {}),
  };

  if (resultUpper === 'PASS') {
    dataPatch.rejectionReason = '';
  } else {
    dataPatch.rejectionReason = cleanReason;
    dataPatch.rejectedAt = nowTs;
    dataPatch.rejectedByName = actorName;
  }

  await query(
    `UPDATE ${SCHEMA}.subcontractor_bookings
     SET status = $1,
         version = COALESCE(version, 1) + 1,
         updated_at = $2,
         data = COALESCE(data, '{}'::jsonb) || $3::jsonb
     WHERE id = $4 AND deleted_at IS NULL`,
    [nextStatus, nowTs, JSON.stringify(dataPatch), existing.id]
  );

  const updatedBooking = await getSubcontractorBookingById(existing.id);
  if (!updatedBooking) {
    const err: any = new Error('Không thể tải lại phiếu Book QC sau khi cập nhật.');
    err.statusCode = 500;
    throw err;
  }

  await writeAuditLog({
    userId: actorId || actorName,
    action: 'MANUAL_OVERRIDE_BOOKING_STATUS',
    entityType: 'subcontractor_booking',
    entityId: existing.id,
    oldValue: {
      status: existing.status,
      sqcResult: existing.sqcResult || null,
      lastSqcId: existing.lastSqcId || null,
      manualStatusOverride: Boolean(existing.manualStatusOverride),
    },
    newValue: {
      status: updatedBooking.status,
      sqcResult: resultUpper,
      manualStatusOverride: true,
      manualOverrideReason: cleanReason,
      manualOverrideSqcRef: cleanSqcCode || null,
      manualOverrideByName: actorName,
      manualOverrideAt: nowTs,
    },
  });

  if (existing.requesterId && existing.requesterId !== actorId) {
    const bCode = updatedBooking.bookingCode || existing.id;
    const sqcRefSuffix = cleanSqcCode ? ` | SQC tham chiếu: ${cleanSqcCode}` : '';
    createNotificationRecord({
      userId: existing.requesterId,
      type: resultUpper === 'PASS' ? 'INFO' : 'ALERT',
      title:
        resultUpper === 'PASS'
          ? `✅ Gán thủ công ĐẠT (PASS): ${bCode}`
          : `⚠️ Gán thủ công KHÔNG ĐẠT (FAIL): ${bCode}`,
      message: `PO: ${updatedBooking.poNumber || '---'} | Người thực hiện: ${actorName} | Lý do: ${cleanReason}${sqcRefSuffix}`,
      link: { view: 'SUBCONTRACTOR_BOOKING', id: updatedBooking.id },
      data: { link: { view: 'SUBCONTRACTOR_BOOKING', id: updatedBooking.id } },
    }).catch((err) => console.warn('Failed to dispatch manual override notification:', err));
  }

  return updatedBooking;
}

// [Update - Danh Sách Phiếu] - [v3.1.0] - Khôi phục đầy đủ bộ lọc server, API cây ngày tháng & danh sách dự án theo múi giờ GMT+7
const EFFECTIVE_INSPECTION_TS_EXPR = `COALESCE(NULLIF(date, 0), created_at)`;
const EFFECTIVE_INSPECTION_TS_SEC_EXPR = `CASE WHEN ${EFFECTIVE_INSPECTION_TS_EXPR} > 1000000000000 THEN (${EFFECTIVE_INSPECTION_TS_EXPR} / 1000) ELSE ${EFFECTIVE_INSPECTION_TS_EXPR} END`;

function parseBoundTimestamp(val: any, isEnd: boolean): number | null {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'number' && !isNaN(val)) {
    return val > 1e12 ? Math.floor(val / 1000) : Math.floor(val);
  }
  const str = String(val).trim();
  if (/^\d+$/.test(str)) {
    const num = Number(str);
    return num > 1e12 ? Math.floor(num / 1000) : num;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const iso = isEnd ? `${str}T23:59:59+07:00` : `${str}T00:00:00+07:00`;
    const ms = Date.parse(iso);
    return isNaN(ms) ? null : Math.floor(ms / 1000);
  }
  const ms = Date.parse(str);
  return isNaN(ms) ? null : Math.floor(ms / 1000);
}

function splitCsvParam(val: any): string[] {
  return parseFilterArrayParam(val);
}

export interface ApprovalMineScope {
  sign1TwoTierTypes: string[];
  sign2OneTierTypes: string[];
  sign2TwoTierTypes: string[];
}

const ONE_TIER_SQL_TYPES = ['IQC', 'SITE'];
const PENDING_LIKE_SQL_STATUSES = ['pending', 'submitted', 'flagged', 'in_progress'];

const PROJECT_TOKENS_SQL_EXPR = (col = 'ma_ct') =>
  `string_to_array(REGEXP_REPLACE(UPPER(TRIM(COALESCE(${col}, ''))), '[[:space:]]*,[[:space:]]*', ',', 'g'), ',')`;

export function buildInspectionsWhereClause(
  filters: any = {},
  options: { includeProject?: boolean; includeDateBounds?: boolean } = {}
): { whereSql: string; params: any[] } {
  const { includeProject = true, includeDateBounds = true } = options;
  const clauses: string[] = ['deleted_at IS NULL'];
  const params: any[] = [];
  let idx = 1;

  if (filters.search && String(filters.search).trim()) {
    const term = `%${String(filters.search).trim()}%`;
    clauses.push(`(
      id ILIKE $${idx} OR
      po_number ILIKE $${idx} OR
      ma_ct ILIKE $${idx} OR
      ten_ct ILIKE $${idx} OR
      ten_hang_muc ILIKE $${idx} OR
      workshop ILIKE $${idx} OR
      created_by ILIKE $${idx} OR
      headcode ILIKE $${idx}
    )`);
    params.push(term);
    idx++;
  }

  const types = parseFilterArrayParam(filters.type).map((t) => t.toUpperCase());
  if (types.length > 0) {
    const expandedTypes = new Set<string>(types);
    if (expandedTypes.has('SQC_MAT')) expandedTypes.add('SQC_VT');
    if (expandedTypes.has('SQC_VT')) expandedTypes.add('SQC_MAT');
    clauses.push(`UPPER(TRIM(COALESCE(type, ''))) = ANY($${idx++})`);
    params.push(Array.from(expandedTypes));
  }

  const statuses = parseFilterArrayParam(filters.status);
  if (statuses.length > 0) {
    clauses.push(`LOWER(TRIM(COALESCE(status, ''))) = ANY($${idx++})`);
    params.push(statuses.map((s) => s.toLowerCase()));
  } else {
    clauses.push(`COALESCE(UPPER(status), '') <> 'DELETED'`);
  }

  const approvalStage = String(filters.approvalStage || filters.approval_stage || '').trim().toUpperCase();
  if (approvalStage === 'WAIT_L1') {
    clauses.push(
      `(UPPER(TRIM(COALESCE(type, ''))) <> ALL($${idx++}) AND LOWER(TRIM(COALESCE(status, ''))) = ANY($${idx++}))`
    );
    params.push(ONE_TIER_SQL_TYPES, PENDING_LIKE_SQL_STATUSES);
  } else if (approvalStage === 'WAIT_L2') {
    clauses.push(
      `(LOWER(TRIM(COALESCE(status, ''))) = 'verified' OR (UPPER(TRIM(COALESCE(type, ''))) = ANY($${idx++}) AND LOWER(TRIM(COALESCE(status, ''))) = ANY($${idx++})))`
    );
    params.push(ONE_TIER_SQL_TYPES, PENDING_LIKE_SQL_STATUSES);
  } else if (approvalStage === 'WAIT_MINE') {
    const scope: ApprovalMineScope | undefined = filters.__approvalMineScope;
    const orParts: string[] = [];
    if (scope && Array.isArray(scope.sign1TwoTierTypes) && scope.sign1TwoTierTypes.length > 0) {
      orParts.push(
        `(LOWER(TRIM(COALESCE(status, ''))) = ANY($${idx++}) AND UPPER(TRIM(COALESCE(type, ''))) = ANY($${idx++}))`
      );
      params.push(PENDING_LIKE_SQL_STATUSES, scope.sign1TwoTierTypes);
    }
    if (scope && Array.isArray(scope.sign2OneTierTypes) && scope.sign2OneTierTypes.length > 0) {
      orParts.push(
        `(LOWER(TRIM(COALESCE(status, ''))) = ANY($${idx++}) AND UPPER(TRIM(COALESCE(type, ''))) = ANY($${idx++}))`
      );
      params.push(PENDING_LIKE_SQL_STATUSES, scope.sign2OneTierTypes);
    }
    if (scope && Array.isArray(scope.sign2TwoTierTypes) && scope.sign2TwoTierTypes.length > 0) {
      orParts.push(
        `(LOWER(TRIM(COALESCE(status, ''))) = 'verified' AND UPPER(TRIM(COALESCE(type, ''))) = ANY($${idx++}))`
      );
      params.push(scope.sign2TwoTierTypes);
    }
    if (orParts.length > 0) {
      clauses.push(`(${orParts.join(' OR ')})`);
    } else {
      clauses.push('1 = 0');
    }
  }

  const qcs = parseFilterArrayParam(filters.qc).map((q) => q.toLowerCase());
  if (qcs.length > 0) {
    clauses.push(`LOWER(TRIM(COALESCE(created_by, ''))) = ANY($${idx++})`);
    params.push(qcs);
  }

  const workshops = parseFilterArrayParam(filters.workshop).map((w) => w.toLowerCase());
  if (workshops.length > 0) {
    clauses.push(`LOWER(TRIM(COALESCE(workshop, ''))) = ANY($${idx++})`);
    params.push(workshops);
  }

  const stages = parseFilterArrayParam(filters.stage).map((s) => s.toLowerCase());
  if (stages.length > 0) {
    clauses.push(`LOWER(TRIM(COALESCE(stage, ''))) = ANY($${idx++})`);
    params.push(stages);
  }

  if (includeProject && filters.project !== undefined && filters.project !== null && String(filters.project).trim() !== '') {
    const projRaw = String(filters.project).trim();
    if (projRaw === '__NONE__') {
      clauses.push('1 = 0');
    } else if (projRaw === '__UNASSIGNED__') {
      clauses.push(`(ma_ct IS NULL OR TRIM(ma_ct) = '')`);
    } else if (projRaw !== 'ALL') {
      const projList = parseFilterArrayParam(projRaw);
      if (projList.length > 0) {
        const hasUnassigned = projList.includes('__UNASSIGNED__');
        const named = projList.filter((p) => p !== '__UNASSIGNED__').map((p) => p.toUpperCase());
        if (hasUnassigned && named.length > 0) {
          const pIdx = idx++;
          clauses.push(
            `((ma_ct IS NULL OR TRIM(ma_ct) = '') OR UPPER(TRIM(COALESCE(ma_ct, ''))) = ANY($${pIdx}) OR ${PROJECT_TOKENS_SQL_EXPR('ma_ct')} && $${pIdx}::text[])`
          );
          params.push(named);
        } else if (hasUnassigned) {
          clauses.push(`(ma_ct IS NULL OR TRIM(ma_ct) = '')`);
        } else {
          const pIdx = idx++;
          clauses.push(
            `(UPPER(TRIM(COALESCE(ma_ct, ''))) = ANY($${pIdx}) OR ${PROJECT_TOKENS_SQL_EXPR('ma_ct')} && $${pIdx}::text[])`
          );
          params.push(named);
        }
      }
    }
  }

  if (includeDateBounds) {
    const startTs = parseBoundTimestamp(filters.unixStart ?? filters.startDate, false);
    const endTs = parseBoundTimestamp(filters.unixEnd ?? filters.endDate, true);
    if (startTs !== null) {
      clauses.push(`${EFFECTIVE_INSPECTION_TS_SEC_EXPR} >= $${idx++}`);
      params.push(startTs);
    }
    if (endTs !== null) {
      clauses.push(`${EFFECTIVE_INSPECTION_TS_SEC_EXPR} <= $${idx++}`);
      params.push(endTs);
    }
  }

  return { whereSql: `WHERE ${clauses.join(' AND ')}`, params };
}

export async function getInspectionsDates(filters: any = {}): Promise<{ date: string; count: number }[]> {
  const { whereSql, params } = buildInspectionsWhereClause(filters, {
    includeProject: true,
    includeDateBounds: true,
  });

  const sql = `
    SELECT
      TO_CHAR((TO_TIMESTAMP(${EFFECTIVE_INSPECTION_TS_EXPR}) AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'YYYY-MM-DD') AS date,
      COUNT(*)::int AS count
    FROM ${SCHEMA}.inspections
    ${whereSql}
      AND ${EFFECTIVE_INSPECTION_TS_EXPR} IS NOT NULL
      AND ${EFFECTIVE_INSPECTION_TS_EXPR} > 0
    GROUP BY 1
    ORDER BY 1 DESC
  `;

  const res = await query(sql, params);
  return res.rows.map((r: any) => ({
    date: r.date,
    count: Number(r.count || 0),
  }));
}

export async function getInspectionsProjects(filters: any = {}): Promise<{ ma_ct: string; ten_ct: string; count: number }[]> {
  const { whereSql, params } = buildInspectionsWhereClause(filters, {
    includeProject: false,
    includeDateBounds: true,
  });

  const sql = `
    SELECT
      COALESCE(NULLIF(TRIM(ma_ct), ''), '') AS ma_ct,
      COALESCE(MAX(NULLIF(TRIM(ten_ct), '')), '') AS ten_ct,
      COUNT(*)::int AS count
    FROM ${SCHEMA}.inspections
    ${whereSql}
    GROUP BY COALESCE(NULLIF(TRIM(ma_ct), ''), '')
    ORDER BY ten_ct ASC NULLS LAST, ma_ct ASC
  `;

  const [res, projectsMasterRes] = await Promise.all([
    query(sql, params),
    query(
      `SELECT ma_ct, name FROM ${SCHEMA}.projects WHERE deleted_at IS NULL AND ma_ct IS NOT NULL AND TRIM(ma_ct) <> ''`
    ).catch(() => ({ rows: [] })),
  ]);

  const canonicalNames = new Map<string, string>();
  for (const pr of projectsMasterRes.rows) {
    const codeKey = String(pr.ma_ct || '').trim().toUpperCase();
    const nameVal = String(pr.name || '').trim();
    if (codeKey && nameVal && !canonicalNames.has(codeKey)) {
      canonicalNames.set(codeKey, nameVal);
    }
  }

  const singleRowNames = new Map<string, string>();
  for (const r of res.rows) {
    const rawCode = String(r.ma_ct || '').trim();
    const rawName = String(r.ten_ct || '').trim();
    if (rawCode && !rawCode.includes(',') && rawName) {
      const k = rawCode.toUpperCase();
      if (!singleRowNames.has(k)) singleRowNames.set(k, rawName);
    }
  }

  const aggregated = new Map<string, { ma_ct: string; ten_ct: string; count: number }>();

  for (const r of res.rows) {
    const rawCode = String(r.ma_ct || '').trim();
    const rawName = String(r.ten_ct || '').trim();
    const rowCount = Number(r.count || 0);

    if (!rawCode) {
      const existing = aggregated.get('');
      if (existing) {
        existing.count += rowCount;
        if (!existing.ten_ct && rawName) existing.ten_ct = rawName;
      } else {
        aggregated.set('', { ma_ct: '', ten_ct: rawName, count: rowCount });
      }
      continue;
    }

    const rawTokens = rawCode.split(',').map((t) => t.trim()).filter(Boolean);
    const seenTokenKeys = new Set<string>();
    const uniqueTokens: string[] = [];
    for (const tok of rawTokens) {
      const upper = tok.toUpperCase();
      if (!seenTokenKeys.has(upper)) {
        seenTokenKeys.add(upper);
        uniqueTokens.push(tok);
      }
    }

    const nameParts = rawName.includes(',')
      ? rawName.split(',').map((p) => p.trim()).filter(Boolean)
      : [];
    const canUsePositionalName = uniqueTokens.length > 1 && nameParts.length === uniqueTokens.length;

    uniqueTokens.forEach((tok, idxPos) => {
      const key = tok.toUpperCase();
      let resolvedName = '';
      if (uniqueTokens.length === 1) {
        resolvedName = rawName || canonicalNames.get(key) || '';
      } else {
        resolvedName =
          singleRowNames.get(key) ||
          (canUsePositionalName ? nameParts[idxPos] : '') ||
          canonicalNames.get(key) ||
          rawName;
      }

      const existing = aggregated.get(key);
      if (existing) {
        existing.count += rowCount;
        if (!existing.ten_ct && resolvedName) existing.ten_ct = resolvedName;
      } else {
        aggregated.set(key, {
          ma_ct: tok,
          ten_ct: resolvedName,
          count: rowCount,
        });
      }
    });
  }

  return Array.from(aggregated.values()).sort((a, b) => {
    const nameA = a.ten_ct || '';
    const nameB = b.ten_ct || '';
    if (!nameA && nameB) return 1;
    if (nameA && !nameB) return -1;
    const cmpName = nameA.localeCompare(nameB, 'vi');
    if (cmpName !== 0) return cmpName;
    return a.ma_ct.localeCompare(b.ma_ct, 'vi');
  });
}

let cachedInspectionFilterOptions: {
  expiresAt: number;
  data: {
    stages: string[];
    workshops: { value: string; label: string; count: number }[];
    inspectors: { value: string; count: number }[];
    projects: { ma_ct: string; ten_ct: string; count: number }[];
    types: string[];
    statuses: string[];
  };
} | null = null;

export async function getInspectionsFilterOptions(forceRefresh = false): Promise<{
  stages: string[];
  workshops: { value: string; label: string; count: number }[];
  inspectors: { value: string; count: number }[];
  projects: { ma_ct: string; ten_ct: string; count: number }[];
  types: string[];
  statuses: string[];
}> {
  const now = Date.now();
  if (!forceRefresh && cachedInspectionFilterOptions && cachedInspectionFilterOptions.expiresAt > now) {
    return cachedInspectionFilterOptions.data;
  }

  const baseWhere = `deleted_at IS NULL AND COALESCE(UPPER(status), '') <> 'DELETED'`;

  const [stagesRes, workshopsRes, inspectorsRes, projectsList, typesRes, statusesRes, masterWorkshopsRes] =
    await Promise.all([
      query(
        `SELECT TRIM(stage) AS val, COUNT(*)::int AS c
         FROM ${SCHEMA}.inspections
         WHERE ${baseWhere} AND stage IS NOT NULL AND TRIM(stage) <> ''
         GROUP BY TRIM(stage)
         ORDER BY c DESC`
      ),
      query(
        `SELECT TRIM(workshop) AS val, COUNT(*)::int AS c
         FROM ${SCHEMA}.inspections
         WHERE ${baseWhere} AND workshop IS NOT NULL AND TRIM(workshop) <> ''
         GROUP BY TRIM(workshop)
         ORDER BY c DESC`
      ),
      query(
        `SELECT TRIM(created_by) AS val, COUNT(*)::int AS c
         FROM ${SCHEMA}.inspections
         WHERE ${baseWhere} AND created_by IS NOT NULL AND TRIM(created_by) <> ''
         GROUP BY TRIM(created_by)
         ORDER BY c DESC`
      ),
      getInspectionsProjects({}),
      query(
        `SELECT DISTINCT UPPER(TRIM(type)) AS val
         FROM ${SCHEMA}.inspections
         WHERE ${baseWhere} AND type IS NOT NULL AND TRIM(type) <> ''`
      ),
      query(
        `SELECT DISTINCT UPPER(TRIM(status)) AS val
         FROM ${SCHEMA}.inspections
         WHERE ${baseWhere} AND status IS NOT NULL AND TRIM(status) <> ''`
      ),
      query(
        `SELECT code, name FROM ${SCHEMA}.workshops WHERE deleted_at IS NULL`
      ).catch(() => ({ rows: [] })),
    ]);

  // Dedupe case-insensitively while preserving highest-count canonical label
  const stageMap = new Map<string, string>();
  for (const r of stagesRes.rows) {
    const val = String(r.val || '').trim();
    if (!val) continue;
    const key = val.toLowerCase();
    if (!stageMap.has(key)) stageMap.set(key, val);
  }
  const stages = Array.from(stageMap.values()).sort((a, b) => a.localeCompare(b, 'vi', { numeric: true }));

  const masterWsNameMap = new Map<string, string>();
  for (const w of masterWorkshopsRes.rows) {
    const code = String(w.code || '').trim();
    const name = String(w.name || '').trim();
    if (code) masterWsNameMap.set(code.toLowerCase(), name || code);
  }
  masterWsNameMap.set('vật tư', 'Vật Tư (IQC)');
  masterWsNameMap.set('gcn', 'GCN (Gia Công Ngoài)');
  masterWsNameMap.set('lắp đặt', 'Lắp Đặt (SITE)');
  masterWsNameMap.set('sqc_tp', 'SQC - Thành Phẩm');

  const wsMap = new Map<string, { value: string; label: string; count: number }>();
  for (const r of workshopsRes.rows) {
    const val = String(r.val || '').trim();
    if (!val) continue;
    const key = val.toLowerCase();
    const count = Number(r.c || 0);
    const knownName = masterWsNameMap.get(key);
    const label = knownName && knownName.toLowerCase() !== key ? `${knownName} (${val})` : val;
    const existing = wsMap.get(key);
    if (existing) {
      existing.count += count;
    } else {
      wsMap.set(key, { value: val, label, count });
    }
  }
  for (const w of masterWorkshopsRes.rows) {
    const code = String(w.code || '').trim();
    const name = String(w.name || '').trim();
    if (!code) continue;
    const key = code.toLowerCase();
    if (!wsMap.has(key)) {
      wsMap.set(key, { value: code, label: name ? `${name} (${code})` : code, count: 0 });
    }
  }
  const workshops = Array.from(wsMap.values()).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'vi'));

  const inspMap = new Map<string, { value: string; count: number }>();
  for (const r of inspectorsRes.rows) {
    const val = String(r.val || '').trim();
    if (!val) continue;
    const key = val.toLowerCase();
    const count = Number(r.c || 0);
    const existing = inspMap.get(key);
    if (existing) {
      existing.count += count;
    } else {
      inspMap.set(key, { value: val, count });
    }
  }
  const inspectors = Array.from(inspMap.values()).sort((a, b) => a.value.localeCompare(b.value, 'vi'));

  const projects = (projectsList || []).filter((p) => p.ma_ct && p.ma_ct.trim() !== '');
  const types = Array.from(new Set<string>(typesRes.rows.map((r: any) => String(r.val || '').trim()).filter(Boolean))).sort();
  const statuses = Array.from(new Set<string>(statusesRes.rows.map((r: any) => String(r.val || '').trim()).filter(Boolean))).sort();

  const data = { stages, workshops, inspectors, projects, types, statuses };
  cachedInspectionFilterOptions = { expiresAt: now + 60_000, data };
  return data;
}

export async function getInspectionsList(filters: any = {}, page: number = 1, limit: number = 200): Promise<{ items: Inspection[], total: number }> {
  const { whereSql, params } = buildInspectionsWhereClause(filters, {
    includeProject: true,
    includeDateBounds: true,
  });

  const countSql = `SELECT COUNT(*)::int AS total FROM ${SCHEMA}.inspections ${whereSql}`;
  const countRes = await query(countSql, params);
  const total = Number(countRes.rows[0]?.total || 0);

  const safeLimit = Math.max(1, Math.min(Number(limit) || 200, 50000));
  const safePage = Math.max(1, Number(page) || 1);
  const offset = (safePage - 1) * safeLimit;

  const listParams = [...params, safeLimit, offset];
  const limitIdx = params.length + 1;
  const offsetIdx = params.length + 2;

  const sql = `
    SELECT
      id, type, po_number, ma_ct, ten_ct, ma_nha_may, ten_hang_muc,
      workshop, created_by, status, date, score, headcode, stage, sub_stage,
      inspected_qty, passed_qty, failed_qty, so_luong_ipo, priority,
      date_qc, date_manager, created_at, updated_at,
      inspection_location_type, aatn_workshop
    FROM ${SCHEMA}.inspections
    ${whereSql}
    ORDER BY ${EFFECTIVE_INSPECTION_TS_EXPR} DESC NULLS LAST, created_at DESC NULLS LAST
    LIMIT $${limitIdx} OFFSET $${offsetIdx}
  `;

  const res = await query(sql, listParams);
  const items = res.rows.map((row: any): Inspection => {
    const createdTs = row.created_at ? Number(row.created_at) : (row.date ? Number(row.date) : undefined);
    const updatedTs = row.updated_at ? Number(row.updated_at) : undefined;
    return {
      id: row.id,
      type: row.type || 'SQC_BTP',
      po_number: row.po_number || undefined,
      poNumber: row.po_number || undefined,
      ma_ct: row.ma_ct || '',
      ten_ct: row.ten_ct || '',
      ma_nha_may: row.ma_nha_may || '',
      ten_hang_muc: row.ten_hang_muc || '',
      supplier: row.ma_nha_may || row.workshop || row.ten_ct || '',
      workshop: row.workshop || '',
      location: row.workshop || '',
      inspectorName: row.created_by || '',
      created_by: row.created_by || '',
      status: row.status || 'pending',
      date: formatDisplayDateValue(row.date, createdTs),
      score: row.score !== null && row.score !== undefined ? Number(row.score) : undefined,
      headcode: row.headcode || '',
      stage: row.stage || '',
      subStage: row.sub_stage || '',
      inspectedQuantity: row.inspected_qty !== null && row.inspected_qty !== undefined ? Number(row.inspected_qty) : undefined,
      passedQuantity: row.passed_qty !== null && row.passed_qty !== undefined ? Number(row.passed_qty) : undefined,
      failedQuantity: row.failed_qty !== null && row.failed_qty !== undefined ? Number(row.failed_qty) : undefined,
      so_luong_ipo: row.so_luong_ipo !== null && row.so_luong_ipo !== undefined ? Number(row.so_luong_ipo) : undefined,
      priority: row.priority || undefined,
      date_qc: row.date_qc ? Number(row.date_qc) : undefined,
      date_manager: row.date_manager ? Number(row.date_manager) : undefined,
      inspectionLocationType: row.inspection_location_type || undefined,
      aatnWorkshop: row.aatn_workshop || undefined,
      created_at: createdTs,
      createdAt: createdTs,
      updatedAt: updatedTs,
    };
  });

  return { items, total };
}

function resolveExportFormTable(type?: string): string {
  const t = String(type || 'PQC').trim().toUpperCase();
  if (t === 'IQC') return 'forms_iqc';
  if (t === 'SQC_VT') return 'forms_sqc_vt';
  if (t === 'SQC_MAT' || t === 'SQC') return 'forms_sqc_mat';
  if (t === 'SQC_BTP') return 'forms_sqc_btp';
  if (t === 'SQC_TP') return 'forms_sqc_tp';
  if (t === 'FSR') return 'forms_fsr';
  if (t === 'STEP') return 'forms_step';
  if (t === 'FQC') return 'forms_fqc';
  if (t === 'SPR') return 'forms_spr';
  if (t === 'SITE') return 'forms_site';
  return 'forms_pqc';
}

const firstNonEmptyStr = (...vals: any[]): string => {
  for (const v of vals) {
    if (v === null || v === undefined) continue;
    const s = String(v).trim();
    if (s) return s;
  }
  return '';
};

export function computeInspectionExportFields(
  source: Record<string, any> = {},
  materialsArg?: any[],
  checkItemsArg?: any[]
): { stageMain: string; subStage: string; exportStage: string; exportSummary: string; exportUnit: string } {
  const materials = Array.isArray(materialsArg)
    ? materialsArg
    : Array.isArray(source.materials)
    ? source.materials
    : [];
  const checkItems = Array.isArray(checkItemsArg)
    ? checkItemsArg
    : Array.isArray(source.items)
    ? source.items
    : [];

  const stageMain = firstNonEmptyStr(source.stage, source.inspectionStage);
  const subStage = firstNonEmptyStr(source.subStage, source.sub_stage);
  const exportStage =
    stageMain && subStage && !stageMain.toLowerCase().includes(subStage.toLowerCase())
      ? `${stageMain} (${subStage})`
      : stageMain || subStage || '';

  let exportSummary = firstNonEmptyStr(
    source.summary,
    source.conclusion,
    source.notes,
    source.remarks,
    source.comment_production,
    source.productionComment,
    source.pmComment
  );

  if (!exportSummary) {
    const detailNotes: string[] = [];
    const seenNotes = new Set<string>();
    for (const m of materials) {
      const note = firstNonEmptyStr(m?.notes, m?.note, m?.ncr?.issueDescription, m?.ncr?.description);
      if (note && !seenNotes.has(note)) {
        seenNotes.add(note);
        detailNotes.push(note);
        if (detailNotes.length >= 3) break;
      }
    }
    if (detailNotes.length < 3) {
      for (const ci of checkItems) {
        const note = firstNonEmptyStr(ci?.notes, ci?.ncr?.issueDescription, ci?.ncr?.description);
        if (note && !seenNotes.has(note)) {
          seenNotes.add(note);
          detailNotes.push(note);
          if (detailNotes.length >= 3) break;
        }
      }
    }
    exportSummary = detailNotes.join('; ');
  }

  let exportUnit = firstNonEmptyStr(source.dvt, source.unit, source.uom);
  if (!exportUnit && materials.length > 0) {
    const units = Array.from(
      new Set(
        materials
          .map((m: any) => firstNonEmptyStr(m?.unit, m?.dvt, m?.uom))
          .filter(Boolean)
      )
    );
    exportUnit = units.join(', ');
  }

  return { stageMain, subStage, exportStage, exportSummary, exportUnit };
}

let cachedHasInspExportCols: boolean | null = null;
async function hasInspectionExportCacheColumns(): Promise<boolean> {
  if (cachedHasInspExportCols !== null) return cachedHasInspExportCols;
  try {
    const res = await query(
      `SELECT COUNT(*)::int AS cnt
       FROM information_schema.columns
       WHERE table_schema = $1
         AND table_name = 'inspections'
         AND column_name IN ('export_summary', 'export_unit')`,
      [SCHEMA.replace(/"/g, '')]
    );
    cachedHasInspExportCols = Number(res.rows[0]?.cnt || 0) >= 2;
    return cachedHasInspExportCols;
  } catch {
    return false;
  }
}

export function resetInspectionExportCacheFlag() {
  cachedHasInspExportCols = null;
}

function buildSqlFormsExportExtractQuery(tableName: string, useSafeFn: boolean): string {
  const parseExpr = (col: string) =>
    useSafeFn ? `${SCHEMA}.try_parse_jsonb(${col})` : `${col}::jsonb`;

  return `
    WITH target AS (
      SELECT id,
        NULLIF(BTRIM(stage), '') AS stage_c,
        NULLIF(BTRIM(sub_stage), '') AS sub_stage_c,
        NULLIF(BTRIM(dvt), '') AS dvt_c,
        COALESCE(NULLIF(BTRIM(summary), ''), NULLIF(BTRIM(comment_production), '')) AS sum_c,
        so_luong_ipo,
        CASE WHEN (NULLIF(BTRIM(stage), '') IS NULL OR NULLIF(BTRIM(dvt), '') IS NULL OR COALESCE(NULLIF(BTRIM(summary), ''), NULLIF(BTRIM(comment_production), '')) IS NULL)
             AND LEFT(LTRIM(COALESCE(data, '')), 1) = '{'
          THEN ${parseExpr('data')} ELSE NULL END AS dj,
        CASE WHEN (NULLIF(BTRIM(dvt), '') IS NULL OR COALESCE(NULLIF(BTRIM(summary), ''), NULLIF(BTRIM(comment_production), '')) IS NULL)
             AND LEFT(LTRIM(COALESCE(materials_json, '')), 1) = '['
          THEN ${parseExpr('materials_json')} ELSE NULL END AS mj,
        CASE WHEN COALESCE(NULLIF(BTRIM(summary), ''), NULLIF(BTRIM(comment_production), '')) IS NULL
             AND LEFT(LTRIM(COALESCE(items_json, '')), 1) = '['
          THEN ${parseExpr('items_json')} ELSE NULL END AS ij
      FROM ${SCHEMA}."${tableName}"
      WHERE id = ANY($1::text[]) AND deleted_at IS NULL
    )
    SELECT id,
      COALESCE(stage_c, NULLIF(BTRIM(dj->>'stage'), ''), NULLIF(BTRIM(dj->>'inspectionStage'), ''), '') AS stage_out,
      COALESCE(sub_stage_c, NULLIF(BTRIM(dj->>'subStage'), ''), NULLIF(BTRIM(dj->>'sub_stage'), ''), '') AS sub_stage_out,
      COALESCE(
        dvt_c,
        NULLIF(BTRIM(dj->>'dvt'), ''),
        NULLIF(BTRIM(dj->>'unit'), ''),
        NULLIF(BTRIM(dj->>'uom'), ''),
        (SELECT string_agg(u, ', ') FROM (
          SELECT DISTINCT COALESCE(
            NULLIF(BTRIM(elem->>'unit'), ''),
            NULLIF(BTRIM(elem->>'dvt'), ''),
            NULLIF(BTRIM(elem->>'uom'), '')
          ) AS u
          FROM jsonb_array_elements(
            COALESCE(
              CASE WHEN jsonb_typeof(dj->'materials') = 'array' THEN dj->'materials' ELSE NULL END,
              CASE WHEN jsonb_typeof(mj) = 'array' THEN mj ELSE '[]'::jsonb END
            )
          ) elem
        ) u_list WHERE u IS NOT NULL),
        ''
      ) AS dvt_out,
      COALESCE(
        sum_c,
        NULLIF(BTRIM(dj->>'summary'), ''),
        NULLIF(BTRIM(dj->>'conclusion'), ''),
        NULLIF(BTRIM(dj->>'notes'), ''),
        NULLIF(BTRIM(dj->>'remarks'), ''),
        NULLIF(BTRIM(dj->>'productionComment'), ''),
        NULLIF(BTRIM(dj->>'pmComment'), ''),
        NULLIF(BTRIM((
          SELECT string_agg(note_val, '; ') FROM (
            SELECT note_val FROM (
              SELECT COALESCE(
                NULLIF(BTRIM(m->>'notes'), ''),
                NULLIF(BTRIM(m->>'note'), ''),
                NULLIF(BTRIM(m#>>'{ncr,issueDescription}'), ''),
                NULLIF(BTRIM(m#>>'{ncr,description}'), '')
              ) AS note_val
              FROM jsonb_array_elements(
                COALESCE(
                  CASE WHEN jsonb_typeof(dj->'materials') = 'array' THEN dj->'materials' ELSE NULL END,
                  CASE WHEN jsonb_typeof(mj) = 'array' THEN mj ELSE '[]'::jsonb END
                )
              ) m
            ) m_notes
            WHERE note_val IS NOT NULL
            GROUP BY note_val
            LIMIT 3
          ) m_lim
        )), ''),
        NULLIF(BTRIM((
          SELECT string_agg(note_val, '; ') FROM (
            SELECT note_val FROM (
              SELECT COALESCE(
                NULLIF(BTRIM(ci->>'notes'), ''),
                NULLIF(BTRIM(ci#>>'{ncr,issueDescription}'), ''),
                NULLIF(BTRIM(ci#>>'{ncr,description}'), '')
              ) AS note_val
              FROM jsonb_array_elements(
                COALESCE(
                  CASE WHEN jsonb_typeof(dj->'items') = 'array' THEN dj->'items' ELSE NULL END,
                  CASE WHEN jsonb_typeof(ij) = 'array' THEN ij ELSE '[]'::jsonb END
                )
              ) ci
            ) ci_notes
            WHERE note_val IS NOT NULL
            GROUP BY note_val
            LIMIT 3
          ) ci_lim
        )), ''),
        ''
      ) AS summary_out,
      so_luong_ipo
    FROM target
  `;
}

async function fetchFormExportMetadataSql(groupedIds: Map<string, string[]>): Promise<Map<string, any>> {
  const formRowById = new Map<string, any>();
  if (groupedIds.size === 0) return formRowById;

  await Promise.all(
    Array.from(groupedIds.entries()).map(async ([tableName, ids]) => {
      try {
        let res;
        try {
          res = await query(buildSqlFormsExportExtractQuery(tableName, true), [ids]);
        } catch {
          res = await query(buildSqlFormsExportExtractQuery(tableName, false), [ids]);
        }
        for (const r of res.rows) {
          formRowById.set(String(r.id), r);
        }
      } catch (err) {
        console.warn(`fetchFormExportMetadataSql warning (${tableName}):`, err);
      }
    })
  );
  return formRowById;
}

export async function getInspectionsExportRows(filters: any = {}, limit: number = 20000): Promise<any[]> {
  const { whereSql, params } = buildInspectionsWhereClause(filters, {
    includeProject: true,
    includeDateBounds: true,
  });

  const safeLimit = Math.max(1, Math.min(Number(limit) || 20000, 100000));
  const hasCacheCols = await hasInspectionExportCacheColumns();
  const cacheSelect = hasCacheCols ? ', export_summary, export_unit' : '';

  const sql = `
    SELECT
      id, type, po_number, ma_ct, ten_ct, ma_nha_may, ten_hang_muc,
      workshop, created_by, status, headcode, stage, sub_stage,
      inspected_qty, passed_qty, failed_qty, so_luong_ipo,
      CASE
        WHEN ${EFFECTIVE_INSPECTION_TS_EXPR} IS NOT NULL AND ${EFFECTIVE_INSPECTION_TS_EXPR} > 0
        THEN TO_CHAR((TO_TIMESTAMP(${EFFECTIVE_INSPECTION_TS_EXPR}) AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'DD/MM/YYYY')
        ELSE ''
      END AS date_str${cacheSelect}
    FROM ${SCHEMA}.inspections
    ${whereSql}
    ORDER BY ${EFFECTIVE_INSPECTION_TS_EXPR} DESC NULLS LAST, created_at DESC NULLS LAST
    LIMIT $${params.length + 1}
  `;

  const res = await query(sql, [...params, safeLimit]);
  const rows = res.rows;
  if (!rows || rows.length === 0) return [];

  // Only query forms_* tables for rows whose export_summary/export_unit are not yet cached (NULL)
  const groupedUnbackfilledIds = new Map<string, string[]>();
  for (const row of rows) {
    const needsFallback =
      !hasCacheCols ||
      row.export_summary === null ||
      row.export_summary === undefined ||
      row.export_unit === null ||
      row.export_unit === undefined;
    if (needsFallback) {
      const tbl = resolveExportFormTable(row.type);
      const list = groupedUnbackfilledIds.get(tbl) || [];
      list.push(row.id);
      groupedUnbackfilledIds.set(tbl, list);
    }
  }

  const formMetaById = await fetchFormExportMetadataSql(groupedUnbackfilledIds);

  // Persist resolved cache asynchronously for unbackfilled rows so subsequent exports are 100% single-table
  if (hasCacheCols && groupedUnbackfilledIds.size > 0) {
    const idsToPersist: string[] = [];
    const sumToPersist: string[] = [];
    const unitToPersist: string[] = [];
    const stageToPersist: string[] = [];
    for (const row of rows) {
      const needsFallback =
        row.export_summary === null ||
        row.export_summary === undefined ||
        row.export_unit === null ||
        row.export_unit === undefined;
      if (!needsFallback) continue;
      const meta = formMetaById.get(String(row.id));
      idsToPersist.push(String(row.id));
      sumToPersist.push(meta?.summary_out ?? '');
      unitToPersist.push(meta?.dvt_out ?? '');
      stageToPersist.push(firstNonEmptyStr(row.stage, meta?.stage_out));
    }
    if (idsToPersist.length > 0 && idsToPersist.length <= 5000) {
      query(
        `UPDATE ${SCHEMA}.inspections i
         SET export_summary = COALESCE(i.export_summary, v.es),
             export_unit = COALESCE(i.export_unit, v.eu),
             stage = COALESCE(NULLIF(BTRIM(i.stage), ''), NULLIF(v.st, ''), i.stage)
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS v(id, es, eu, st)
         WHERE i.id = v.id`,
        [idsToPersist, sumToPersist, unitToPersist, stageToPersist]
      ).catch((err) => console.warn('Async export cache persist warning:', err?.message || err));
    }
  }

  return rows.map((row: any) => {
    const meta = formMetaById.get(String(row.id));

    const stageMain = firstNonEmptyStr(row.stage, meta?.stage_out);
    const subStage = firstNonEmptyStr(row.sub_stage, meta?.sub_stage_out);
    const exportStage =
      stageMain && subStage && !stageMain.toLowerCase().includes(subStage.toLowerCase())
        ? `${stageMain} (${subStage})`
        : stageMain || subStage || '';

    const exportSummary = hasCacheCols && row.export_summary !== null && row.export_summary !== undefined
      ? String(row.export_summary)
      : String(meta?.summary_out ?? '');

    const exportUnit = hasCacheCols && row.export_unit !== null && row.export_unit !== undefined
      ? String(row.export_unit)
      : String(meta?.dvt_out ?? '');

    const resolvedIpo =
      row.so_luong_ipo !== null && row.so_luong_ipo !== undefined
        ? Number(row.so_luong_ipo)
        : meta?.so_luong_ipo !== null && meta?.so_luong_ipo !== undefined
        ? Number(meta.so_luong_ipo)
        : undefined;

    return {
      id: row.id,
      type: row.type || 'SQC_BTP',
      po_number: row.po_number || undefined,
      poNumber: row.po_number || undefined,
      ma_ct: row.ma_ct || '',
      ten_ct: row.ten_ct || '',
      ma_nha_may: row.ma_nha_may || '',
      ten_hang_muc: row.ten_hang_muc || '',
      workshop: row.workshop || '',
      inspectorName: row.created_by || '',
      created_by: row.created_by || '',
      status: row.status || 'pending',
      date: row.date_str || '',
      headcode: row.headcode || '',
      stage: stageMain,
      subStage,
      inspectedQuantity: row.inspected_qty !== null && row.inspected_qty !== undefined ? Number(row.inspected_qty) : undefined,
      passedQuantity: row.passed_qty !== null && row.passed_qty !== undefined ? Number(row.passed_qty) : undefined,
      failedQuantity: row.failed_qty !== null && row.failed_qty !== undefined ? Number(row.failed_qty) : undefined,
      so_luong_ipo: resolvedIpo,
      exportStage,
      exportSummary,
      exportUnit,
    };
  });
}

let exportBackfillRunning = false;
export async function backfillInspectionExportColumns(batchSize: number = 1000, maxBatches: number = 200): Promise<{ updated: number }> {
  if (exportBackfillRunning) return { updated: 0 };
  const hasCacheCols = await hasInspectionExportCacheColumns();
  if (!hasCacheCols) return { updated: 0 };

  exportBackfillRunning = true;
  let totalUpdated = 0;
  try {
    for (let batch = 0; batch < maxBatches; batch++) {
      const pendingRes = await query(
        `SELECT id, type, stage, sub_stage, so_luong_ipo
         FROM ${SCHEMA}.inspections
         WHERE COALESCE(UPPER(status), '') <> 'DELETED'
           AND (export_summary IS NULL OR export_unit IS NULL)
         ORDER BY ${EFFECTIVE_INSPECTION_TS_EXPR} DESC NULLS LAST, created_at DESC NULLS LAST
         LIMIT $1`,
        [batchSize]
      );
      if (!pendingRes.rows || pendingRes.rows.length === 0) break;

      const groupedIds = new Map<string, string[]>();
      for (const r of pendingRes.rows) {
        const tbl = resolveExportFormTable(r.type);
        const list = groupedIds.get(tbl) || [];
        list.push(r.id);
        groupedIds.set(tbl, list);
      }

      const metaById = await fetchFormExportMetadataSql(groupedIds);
      const ids: string[] = [];
      const summaries: string[] = [];
      const units: string[] = [];
      const stages: string[] = [];
      const subStages: string[] = [];
      const ipos: (number | null)[] = [];

      for (const r of pendingRes.rows) {
        const meta = metaById.get(String(r.id));
        ids.push(String(r.id));
        summaries.push(meta?.summary_out ?? '');
        units.push(meta?.dvt_out ?? '');
        stages.push(firstNonEmptyStr(r.stage, meta?.stage_out));
        subStages.push(firstNonEmptyStr(r.sub_stage, meta?.sub_stage_out));
        const ipoVal =
          r.so_luong_ipo !== null && r.so_luong_ipo !== undefined
            ? Number(r.so_luong_ipo)
            : meta?.so_luong_ipo !== null && meta?.so_luong_ipo !== undefined
            ? Number(meta.so_luong_ipo)
            : null;
        ipos.push(ipoVal !== null && Number.isFinite(ipoVal) ? ipoVal : null);
      }

      await query(
        `UPDATE ${SCHEMA}.inspections i
         SET export_summary = COALESCE(i.export_summary, v.es),
             export_unit = COALESCE(i.export_unit, v.eu),
             stage = COALESCE(NULLIF(BTRIM(i.stage), ''), NULLIF(v.st, ''), i.stage),
             sub_stage = COALESCE(NULLIF(BTRIM(i.sub_stage), ''), NULLIF(v.sst, ''), i.sub_stage),
             so_luong_ipo = COALESCE(i.so_luong_ipo, v.ipo)
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::numeric[]) AS v(id, es, eu, st, sst, ipo)
         WHERE i.id = v.id`,
        [ids, summaries, units, stages, subStages, ipos]
      );
      totalUpdated += ids.length;
      if (pendingRes.rows.length < batchSize) break;
    }
  } catch (err: any) {
    console.warn('backfillInspectionExportColumns warning:', err?.message || err);
  } finally {
    exportBackfillRunning = false;
  }
  return { updated: totalUpdated };
}

export async function syncMissingInspectionsFromForms(): Promise<{ inserted: number; updated: number }> {
  let inserted = 0;
  let updated = 0;
  const hasCacheCols = await hasInspectionExportCacheColumns();
  const hasInspVersion = await query(
    `SELECT COUNT(*)::int AS cnt
     FROM information_schema.columns
     WHERE table_schema = $1
       AND table_name = 'inspections'
       AND column_name = 'version'`,
    [SCHEMA.replace(/"/g, '')]
  )
    .then((r) => Number(r.rows[0]?.cnt || 0) >= 1)
    .catch(() => false);

  for (const table of ALL_FORM_TABLES) {
    try {
      const missingRes = await query(`
        SELECT f.*
        FROM ${SCHEMA}."${table}" f
        LEFT JOIN ${SCHEMA}.inspections i ON f.id = i.id
        WHERE f.deleted_at IS NULL AND i.id IS NULL
      `);

      for (const row of missingRes.rows) {
        const extraData = safeJsonParse<Record<string, any>>(row.data, {});
        const defaultType = table.replace('forms_', '').toUpperCase();
        const type = row.type || extraData.type || defaultType;
        const rawDateTs = parseUnixSeconds(row.date) ?? parseUnixSeconds(extraData.date) ?? parseUnixSeconds(row.created_at);
        const createdTs = parseUnixSeconds(row.created_at) ?? parseUnixSeconds(extraData.created_at) ?? rawDateTs ?? Math.floor(Date.now() / 1000);
        const updatedTs = parseUnixSeconds(row.updated_at) ?? parseUnixSeconds(extraData.updated_at) ?? createdTs;
        const poNum = row.po_number || extraData.po_number || extraData.poNumber || null;

        const materials = Array.isArray(extraData.materials)
          ? extraData.materials
          : safeJsonParse<any[]>(row.materials_json, []);
        const checkItems = Array.isArray(extraData.items)
          ? extraData.items
          : safeJsonParse<any[]>(row.items_json, []);
        const exportFields = computeInspectionExportFields(
          {
            ...extraData,
            stage: row.stage || extraData.stage,
            subStage: row.sub_stage || extraData.subStage,
            summary: row.summary || extraData.summary,
            comment_production: row.comment_production || extraData.productionComment,
            dvt: row.dvt || extraData.dvt,
          },
          materials,
          checkItems
        );

        const resolvedFormVer =
          row.version !== undefined && row.version !== null && Number.isFinite(Number(row.version))
            ? Number(row.version)
            : extraData.version !== undefined && extraData.version !== null && Number.isFinite(Number(extraData.version))
            ? Number(extraData.version)
            : 1;

        const cols = [
          'id', 'created_at', 'updated_at', 'created_by', 'ma_ct', 'ten_ct', 'ma_nha_may', 'ten_hang_muc',
          'workshop', 'status', 'type', 'score', 'headcode', 'stage', 'sub_stage',
          'inspected_qty', 'passed_qty', 'failed_qty', 'so_luong_ipo', 'priority', 'date', 'po_number',
          ...(hasInspVersion ? ['version'] : []),
          ...(hasCacheCols ? ['export_summary', 'export_unit'] : []),
        ];
        const vals: any[] = [
          row.id,
          createdTs,
          updatedTs,
          row.inspector_name || row.inspector || row.created_by || extraData.inspectorName || '',
          row.ma_ct || extraData.ma_ct || '',
          row.ten_ct || extraData.ten_ct || '',
          row.ma_nha_may || row.supplier || extraData.ma_nha_may || '',
          row.ten_hang_muc || extraData.ten_hang_muc || '',
          row.workshop || extraData.workshop || '',
          row.status || extraData.status || 'pending',
          type,
          row.score !== null && row.score !== undefined ? Number(row.score) : (extraData.score ?? null),
          row.headcode || extraData.headcode || '',
          exportFields.stageMain || '',
          exportFields.subStage || '',
          row.inspected_qty ?? row.qty_total ?? extraData.inspectedQuantity ?? null,
          row.passed_qty ?? row.qty_pass ?? extraData.passedQuantity ?? null,
          row.failed_qty ?? row.qty_fail ?? extraData.failedQuantity ?? null,
          row.so_luong_ipo ?? row.sl_ipo ?? extraData.so_luong_ipo ?? null,
          row.priority || extraData.priority || null,
          rawDateTs ?? createdTs,
          poNum,
          ...(hasInspVersion ? [resolvedFormVer] : []),
          ...(hasCacheCols ? [exportFields.exportSummary, exportFields.exportUnit] : []),
        ];
        const placeholders = vals.map((_, i) => `$${i + 1}`).join(', ');
        await query(
          `INSERT INTO ${SCHEMA}.inspections (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT (id) DO NOTHING`,
          vals
        );
        inserted++;
      }

      // Sync missing po_number for SQC tables if inspections.po_number is null
      if ((SQC_FORM_TABLES as readonly string[]).includes(table)) {
        const updRes = await query(`
          UPDATE ${SCHEMA}.inspections i
          SET po_number = f.po_number
          FROM ${SCHEMA}."${table}" f
          WHERE i.id = f.id
            AND f.deleted_at IS NULL
            AND (i.po_number IS NULL OR TRIM(i.po_number) = '')
            AND f.po_number IS NOT NULL
            AND TRIM(f.po_number) <> ''
        `);
        updated += updRes.rowCount || 0;
      }

      // Sync missing stage/sub_stage/so_luong_ipo from forms_* when summary column is empty
      if (['forms_pqc', 'forms_step', 'forms_fsr', 'forms_fqc', 'forms_spr', 'forms_site'].includes(table)) {
        const stUpdRes = await query(`
          UPDATE ${SCHEMA}.inspections i
          SET stage = COALESCE(NULLIF(BTRIM(i.stage), ''), NULLIF(BTRIM(f.stage), ''), i.stage),
              sub_stage = COALESCE(NULLIF(BTRIM(i.sub_stage), ''), NULLIF(BTRIM(f.sub_stage), ''), i.sub_stage),
              so_luong_ipo = COALESCE(i.so_luong_ipo, f.so_luong_ipo)
          FROM ${SCHEMA}."${table}" f
          WHERE i.id = f.id
            AND f.deleted_at IS NULL
            AND (i.stage IS NULL OR BTRIM(i.stage) = '')
            AND f.stage IS NOT NULL
            AND BTRIM(f.stage) <> ''
        `).catch(() => ({ rowCount: 0 }));
        updated += stUpdRes.rowCount || 0;
      }
    } catch (err) {
      console.warn(`syncMissingInspectionsFromForms warning (${table}):`, err);
    }
  }

  return { inserted, updated };
}

const ALL_FORM_TABLES = [
  'forms_sqc_vt',
  'forms_sqc_btp',
  'forms_sqc_tp',
  'forms_sqc_mat',
  'forms_iqc',
  'forms_pqc',
  'forms_fsr',
  'forms_step',
  'forms_fqc',
  'forms_spr',
  'forms_site'
] as const;

const SQC_FORM_TABLES = ['forms_sqc_vt', 'forms_sqc_btp', 'forms_sqc_tp', 'forms_sqc_mat'] as const;

function parseUnixSeconds(val: any): number | undefined {
  if (val === null || val === undefined || val === '') return undefined;
  if (val instanceof Date) {
    const ms = val.getTime();
    return isNaN(ms) ? undefined : Math.floor(ms / 1000);
  }
  if (typeof val === 'number') {
    if (isNaN(val)) return undefined;
    return val > 1e12 ? Math.floor(val / 1000) : Math.floor(val);
  }
  const str = String(val).trim();
  if (/^\d+$/.test(str)) {
    const num = Number(str);
    return num > 1e12 ? Math.floor(num / 1000) : num;
  }
  const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (dmyMatch) {
    const dd = dmyMatch[1].padStart(2, '0');
    const mm = dmyMatch[2].padStart(2, '0');
    const yyyy = dmyMatch[3];
    const parsedDmy = Date.parse(`${yyyy}-${mm}-${dd}T00:00:00+07:00`);
    return isNaN(parsedDmy) ? undefined : Math.floor(parsedDmy / 1000);
  }
  const ymdMatch = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (ymdMatch) {
    const yyyy = ymdMatch[1];
    const mm = ymdMatch[2].padStart(2, '0');
    const dd = ymdMatch[3].padStart(2, '0');
    const parsedYmd = Date.parse(`${yyyy}-${mm}-${dd}T00:00:00+07:00`);
    return isNaN(parsedYmd) ? undefined : Math.floor(parsedYmd / 1000);
  }
  const parsed = Date.parse(str);
  return isNaN(parsed) ? undefined : Math.floor(parsed / 1000);
}

function toGmt7Ymd(val: any): string {
  if (val === null || val === undefined || val === '') return '';
  if (typeof val === 'string') {
    const s = val.trim();
    if (!s) return '';
    const dmy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (dmy) {
      return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
    }
    const dmyDash = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
    if (dmyDash) {
      return `${dmyDash[3]}-${dmyDash[2].padStart(2, '0')}-${dmyDash[1].padStart(2, '0')}`;
    }
    const ymdOnly = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (ymdOnly) {
      return `${ymdOnly[1]}-${ymdOnly[2].padStart(2, '0')}-${ymdOnly[3].padStart(2, '0')}`;
    }
  }
  const ts = parseUnixSeconds(val);
  if (ts && ts > 0) {
    const dGmt7 = new Date((ts + 7 * 3600) * 1000);
    if (!isNaN(dGmt7.getTime())) {
      const y = dGmt7.getUTCFullYear();
      const m = String(dGmt7.getUTCMonth() + 1).padStart(2, '0');
      const d = String(dGmt7.getUTCDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
  }
  return '';
}

function formatDisplayDateValue(rawDate: any, fallbackTs?: any): string {
  const candidates = [rawDate, fallbackTs];
  for (const cand of candidates) {
    const ymd = toGmt7Ymd(cand);
    if (ymd) {
      const [y, m, d] = ymd.split('-');
      return `${d}/${m}/${y}`;
    }
  }
  return '';
}

function normalizeCodeToken(val: any): string {
  if (!val) return '';
  return String(val)
    .trim()
    .toLowerCase()
    .replace(/^(po|pr|fo|ipo)[\s:#_-]*/i, '')
    .trim();
}

function normalizeSqcTypeKey(val?: string | null): 'SQC_VT' | 'SQC_BTP' | 'SQC_TP' | '' {
  const up = String(val || '').trim().toUpperCase().replace(/-/g, '_');
  if (!up) return '';
  if (up === 'SQC_VT' || up === 'SQC_MAT' || up === 'SQC_MATERIAL') return 'SQC_VT';
  if (up === 'SQC_BTP') return 'SQC_BTP';
  if (up === 'SQC_TP') return 'SQC_TP';
  return up.startsWith('SQC') ? (up as any) : '';
}

// Supplier normalization helpers live in ../src/utils/poTokens.js (shared across backend & SQC forms)

function isReportExplicitlyLinkedToAnotherBooking(
  report: { bookingId?: string; bookingCode?: string },
  booking: { id: string; bookingCode: string }
): boolean {
  const rBookingId = String(report.bookingId || '').trim();
  const rBookingCode = String(report.bookingCode || '').trim().toLowerCase();
  if (!rBookingId && !rBookingCode) return false;
  const bkCodeLower = String(booking.bookingCode || '').trim().toLowerCase();
  const matchesId = Boolean(rBookingId && rBookingId === booking.id);
  const matchesCode = Boolean(rBookingCode && bkCodeLower && rBookingCode === bkCodeLower);
  return !(matchesId || matchesCode);
}

function inferFormTablesForId(id: string): string[] {
  const upper = id.toUpperCase();
  if (upper.startsWith('SQC-VT')) return ['forms_sqc_vt', 'forms_sqc_mat', 'forms_sqc_btp', 'forms_sqc_tp'];
  if (upper.startsWith('SQC-BTP')) return ['forms_sqc_btp', 'forms_sqc_vt', 'forms_sqc_tp', 'forms_sqc_mat'];
  if (upper.startsWith('SQC-TP')) return ['forms_sqc_tp', 'forms_sqc_btp', 'forms_sqc_vt', 'forms_sqc_mat'];
  if (upper.startsWith('SQC-MAT')) return ['forms_sqc_mat', 'forms_sqc_vt', 'forms_sqc_btp', 'forms_sqc_tp'];
  if (upper.startsWith('IQC')) return ['forms_iqc', ...ALL_FORM_TABLES.filter(t => t !== 'forms_iqc')];
  if (upper.startsWith('PQC')) return ['forms_pqc', ...ALL_FORM_TABLES.filter(t => t !== 'forms_pqc')];
  if (upper.startsWith('FSR')) return ['forms_fsr', ...ALL_FORM_TABLES.filter(t => t !== 'forms_fsr')];
  if (upper.startsWith('STEP')) return ['forms_step', ...ALL_FORM_TABLES.filter(t => t !== 'forms_step')];
  if (upper.startsWith('FQC')) return ['forms_fqc', ...ALL_FORM_TABLES.filter(t => t !== 'forms_fqc')];
  if (upper.startsWith('SPR')) return ['forms_spr', ...ALL_FORM_TABLES.filter(t => t !== 'forms_spr')];
  if (upper.startsWith('SITE')) return ['forms_site', ...ALL_FORM_TABLES.filter(t => t !== 'forms_site')];
  return [...ALL_FORM_TABLES];
}

function hydrateFormRowToInspection(row: any, defaultType: string = 'SQC_BTP'): Inspection {
  const extraData = safeJsonParse<Record<string, any>>(row.data, {});
  const items = safeJsonParse<any[]>(row.items_json, extraData.items || []);
  const materials = safeJsonParse<any[]>(row.materials_json, extraData.materials || []);
  const images = safeJsonParse<any[]>(row.images_json, extraData.images || []);
  const deliveryImages = safeJsonParse<any[]>(row.delivery_images_json, extraData.deliveryNoteImages || []);
  const reportImages = safeJsonParse<any[]>(row.report_images_json, extraData.reportImages || []);
  const comments = safeJsonParse<any[]>(row.comments_json, extraData.comments || []);
  const supportingDocs = safeJsonParse<any[]>(row.supporting_docs_json, extraData.supportingDocs || []);
  const referenceDocs = safeJsonParse<any[]>(row.reference_docs_json, extraData.referenceDocs || []);

  const createdTs = parseUnixSeconds(row.created_at) ?? parseUnixSeconds(extraData.created_at) ?? parseUnixSeconds(row.date);
  const updatedTs = parseUnixSeconds(row.updated_at) ?? parseUnixSeconds(extraData.updated_at);
  const formattedDate = formatDisplayDateValue(extraData.date || row.inspection_date || row.date, createdTs);

  const inspectedQty = row.inspected_qty !== null && row.inspected_qty !== undefined
    ? Number(row.inspected_qty)
    : (row.qty_total !== null && row.qty_total !== undefined ? Number(row.qty_total) : Number(extraData.inspectedQuantity || 0));
  const passedQty = row.passed_qty !== null && row.passed_qty !== undefined
    ? Number(row.passed_qty)
    : (row.qty_pass !== null && row.qty_pass !== undefined ? Number(row.qty_pass) : Number(extraData.passedQuantity || 0));
  const failedQty = row.failed_qty !== null && row.failed_qty !== undefined
    ? Number(row.failed_qty)
    : (row.qty_fail !== null && row.qty_fail !== undefined ? Number(row.qty_fail) : Number(extraData.failedQuantity || 0));
  const ipoQty = row.so_luong_ipo !== null && row.so_luong_ipo !== undefined
    ? Number(row.so_luong_ipo)
    : (row.sl_ipo !== null && row.sl_ipo !== undefined ? Number(row.sl_ipo) : Number(extraData.so_luong_ipo || 0));

  const prNum = row.pr_number || extraData.pr_number || extraData.prNumber || undefined;
  const poNum = row.po_number || extraData.po_number || extraData.poNumber || undefined;

  const resolvedVersion =
    row.version !== undefined && row.version !== null && Number.isFinite(Number(row.version))
      ? Number(row.version)
      : extraData.version !== undefined && extraData.version !== null && Number.isFinite(Number(extraData.version))
      ? Number(extraData.version)
      : 1;

  return {
    ...extraData,
    id: row.id,
    version: resolvedVersion,
    type: row.type || extraData.type || defaultType,
    ma_ct: row.ma_ct || extraData.ma_ct || poNum || '',
    ten_ct: row.ten_ct || extraData.ten_ct || '',
    ten_hang_muc: row.ten_hang_muc || extraData.ten_hang_muc || '',
    po_number: poNum,
    poNumber: poNum,
    pr_number: prNum,
    prNumber: prNum,
    ma_nha_may: row.ma_nha_may || extraData.ma_nha_may || row.supplier || '',
    supplier: row.supplier || extraData.supplier || row.ma_nha_may || '',
    supplierAddress: row.supplier_address || extraData.supplierAddress || row.location || '',
    workshop: row.workshop || extraData.workshop || '',
    location: row.location || extraData.location || row.supplier_address || '',
    inspectorName: row.inspector_name || row.inspector || extraData.inspectorName || extraData.inspector || '',
    status: row.status || extraData.status || 'pending',
    date: formattedDate || String(row.date || ''),
    score: row.score !== null && row.score !== undefined ? Number(row.score) : Number(extraData.score || 0),
    summary: row.summary || extraData.summary || '',
    items,
    materials,
    images,
    deliveryNoteImages: deliveryImages,
    reportImages,
    comments,
    supportingDocs,
    referenceDocs,
    so_luong_ipo: ipoQty,
    inspectedQuantity: inspectedQty,
    passedQuantity: passedQty,
    failedQuantity: failedQty,
    dvt: row.dvt || extraData.dvt || '',
    headcode: row.headcode || extraData.headcode || '',
    stage: row.stage || extraData.stage || '',
    subStage: row.sub_stage || extraData.subStage || '',
    floor_plan_id: row.floor_plan_id || extraData.floor_plan_id,
    coord_x: row.coord_x !== null && row.coord_x !== undefined ? Number(row.coord_x) : extraData.coord_x,
    coord_y: row.coord_y !== null && row.coord_y !== undefined ? Number(row.coord_y) : extraData.coord_y,
    responsiblePerson: row.responsible_person || extraData.responsiblePerson || '',
    signature: row.signature_qc || row.signature_ref || extraData.signature || '',
    managerSignature: row.signature_manager || row.signature_mgr || row.manager_signature_ref || extraData.managerSignature || '',
    managerName: row.name_manager || row.name_mgr || extraData.managerName || '',
    managerDate: parseUnixSeconds(row.date_manager) ?? extraData.managerDate,
    teamLeadSignature: row.signature_teamlead || extraData.teamLeadSignature || '',
    teamLeadName: row.name_teamlead || extraData.teamLeadName || '',
    teamLeadDate: row.date_teamlead || extraData.teamLeadDate,
    productionSignature: row.signature_production || row.signature_prod || row.production_signature || extraData.productionSignature || '',
    productionName: row.name_production || row.name_prod || row.production_name || extraData.productionName || '',
    productionComment: row.comment_production || row.production_comment || extraData.productionComment || '',
    pmSignature: row.pm_signature || extraData.pmSignature || '',
    pmName: row.pm_name || extraData.pmName || '',
    pmComment: row.pm_comment || extraData.pmComment || '',
    booking_id: row.booking_id || extraData.booking_id || extraData.bookingId || undefined,
    booking_code: row.booking_code || extraData.booking_code || extraData.bookingCode || undefined,
    inspectionLocationType: row.inspection_location_type || extraData.inspectionLocationType || extraData.inspection_location_type || undefined,
    aatnWorkshop: row.aatn_workshop || extraData.aatnWorkshop || extraData.aatn_workshop || undefined,
    created_at: createdTs,
    createdAt: createdTs,
    updatedAt: updatedTs,
    date_qc: parseUnixSeconds(row.date_qc),
    date_manager: parseUnixSeconds(row.date_manager),
    l2BypassReason: row.l2_bypass_reason || extraData.l2BypassReason || undefined,
  };
}

export async function attachOpenNcrsSummary(inspection: Inspection): Promise<Inspection> {
  if (!inspection?.id) return inspection;
  const openNcrs: NonNullable<Inspection['openNcrs']> = [];
  const seenNcrIds = new Set<string>();
  const seenItemIds = new Set<string>();
  const closedIds = new Set<string>();
  const closedItemIds = new Set<string>();

  try {
    const res = await query(
      `SELECT id, item_id, defect_code, severity, status, description
       FROM ${SCHEMA}.ncrs
       WHERE inspection_id = $1 AND deleted_at IS NULL`,
      [inspection.id]
    );
    for (const r of res.rows) {
      const rId = String(r.id || '').trim();
      const rItemId = String(r.item_id || '').trim();
      const st = String(r.status || 'OPEN').trim().toUpperCase();
      if (rId) seenNcrIds.add(rId);
      if (rItemId) seenItemIds.add(rItemId);
      if (st === 'CLOSED') {
        if (rId) closedIds.add(rId);
        if (rItemId) closedItemIds.add(rItemId);
        continue;
      }
      openNcrs.push({
        id: rId || rItemId,
        itemId: rItemId || undefined,
        defectCode: r.defect_code || undefined,
        severity: r.severity || 'MINOR',
        status: st,
        description: r.description || undefined,
        source: 'NCR_TABLE',
      });
    }
  } catch (err: any) {
    console.warn('attachOpenNcrsSummary warning:', err?.message);
  }

  const scanEmbedded = (entries: any[], idExtractor: (e: any) => string) => {
    for (const entry of entries) {
      const ncr = entry?.ncr;
      if (!ncr || typeof ncr !== 'object') continue;
      const hasBody = Boolean(ncr.description || ncr.issueDescription || ncr.defectCode || ncr.defect_code);
      if (!hasBody) continue;
      const st = String(ncr.status || 'OPEN').trim().toUpperCase();
      if (st === 'CLOSED') continue;
      const ncrId = String(ncr.id || '').trim();
      const itemId = String(idExtractor(entry) || '').trim();
      if ((ncrId && (seenNcrIds.has(ncrId) || closedIds.has(ncrId))) || (itemId && (seenItemIds.has(itemId) || closedItemIds.has(itemId)))) {
        continue;
      }
      if (ncrId) seenNcrIds.add(ncrId);
      if (itemId) seenItemIds.add(itemId);
      openNcrs.push({
        id: ncrId || itemId || `embedded_${openNcrs.length + 1}`,
        itemId: itemId || undefined,
        defectCode: ncr.defectCode || ncr.defect_code || undefined,
        severity: ncr.severity || 'MINOR',
        status: st,
        description: ncr.description || ncr.issueDescription || undefined,
        source: 'EMBEDDED',
      });
    }
  };

  if (Array.isArray(inspection.items)) {
    scanEmbedded(inspection.items, (it) => String(it?.id || ''));
  }
  if (Array.isArray(inspection.materials)) {
    scanEmbedded(inspection.materials, (mat) => String(mat?.id || mat?.materialCode || ''));
  }

  return {
    ...inspection,
    openNcrs,
    openNcrCount: openNcrs.length,
  };
}

export async function getInspectionById(id: string): Promise<Inspection | null> {
  if (!id || !id.trim()) return null;
  const cleanId = id.trim();
  const orderedTables = inferFormTablesForId(cleanId);

  for (const table of orderedTables) {
    try {
      const res = await query(
        `SELECT * FROM ${SCHEMA}."${table}" WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
        [cleanId]
      );
      if (res.rows.length > 0) {
        const defaultType = table.replace('forms_', '').toUpperCase();
        const hydrated = hydrateFormRowToInspection(res.rows[0], defaultType);
        return await attachOpenNcrsSummary(hydrated);
      }
    } catch (e) {
      // Table may not exist or differ; continue fallback search
    }
  }

  try {
    const res = await query(
      `SELECT * FROM ${SCHEMA}.inspections WHERE id = $1 AND UPPER(COALESCE(status, '')) <> 'DELETED' LIMIT 1`,
      [cleanId]
    );
    if (res.rows.length > 0) {
      const hydrated = hydrateFormRowToInspection(res.rows[0], res.rows[0].type || 'SQC_BTP');
      return await attachOpenNcrsSummary(hydrated);
    }
  } catch (e) {
    console.warn('getInspectionById fallback error:', e);
  }

  return null;
}

export async function getPublicInspectionShareById(id: string): Promise<Inspection | null> {
  const insp = await getInspectionById(id);
  if (!insp) return null;
  if (String(insp.status || '').toUpperCase() === 'DELETED') return null;

  let linkedNcrs: NCR[] = [];
  try {
    const res = await getNcrs({ inspectionId: insp.id }, 1, 100);
    linkedNcrs = (res.items || []).map((ncrItem) => ({
      ...ncrItem,
      comments: [],
    }));
  } catch (err: any) {
    console.warn('getPublicInspectionShareById linkedNcrs warning:', err?.message);
  }

  // Return sanitized read-only inspection view for QR public verification (strip internal discussion comments)
  return {
    ...insp,
    comments: [],
    linkedNcrs,
  };
}

interface SqcLightRow {
  id: string;
  type: string;
  poNumber?: string;
  prNumber?: string;
  maCt?: string;
  tenCt?: string;
  tenHangMuc?: string;
  supplier?: string;
  workshop?: string;
  inspectorName?: string;
  date?: string;
  dateYmd?: string;
  createdAt?: number;
  updatedAt?: number;
  status: string;
  score?: number;
  inspectedQuantity?: number;
  passedQuantity?: number;
  failedQuantity?: number;
  hasJsonFail?: boolean;
  summary?: string;
  bookingId?: string;
  bookingCode?: string;
  sourceTable: string;
  images?: string[];
  deliveryNoteImages?: string[];
  reportImages?: string[];
  drawingImages?: string[];
  allImages?: string[];
  deliveryNoteImage?: string;
  reportImage?: string;
}

interface ErpPoPrBridge {
  poToPrs: Map<string, Set<string>>;
  prToPos: Map<string, Set<string>>;
  poToMaterials: Map<string, Set<string>>;
  allPoTerms: string[];
  allPrTerms: string[];
  allMaterialTerms: string[];
}

function expandCodeTokenVariants(tokens: string[]): string[] {
  const out = new Set<string>();
  for (const raw of tokens) {
    const trimmed = String(raw || '').trim();
    if (!trimmed || trimmed.length < 3) continue;
    out.add(trimmed);
    const norm = normalizeCodeToken(trimmed);
    if (norm && norm.length >= 3) {
      out.add(norm);
      out.add(`PO ${norm}`);
      out.add(`po ${norm}`);
    }
  }
  return Array.from(out);
}

// Strictly READ-ONLY lookup on material & ipo using indexed/exact equality tokens (avoids 145k-row full wildcard scans)
async function lookupErpPoPrBridge(poTokens: string[], prTokens: string[]): Promise<ErpPoPrBridge> {
  const poToPrs = new Map<string, Set<string>>();
  const prToPos = new Map<string, Set<string>>();
  const poToMaterials = new Map<string, Set<string>>();
  const allPoSet = new Set<string>();
  const allPrSet = new Set<string>();
  const allMatSet = new Set<string>();

  for (const t of poTokens) {
    const trimmed = String(t || '').trim();
    if (trimmed.length >= 3) allPoSet.add(trimmed);
  }
  for (const t of prTokens) {
    const trimmed = String(t || '').trim();
    if (trimmed.length >= 3) allPrSet.add(trimmed);
  }

  const poVariants = expandCodeTokenVariants(poTokens);
  const prVariants = expandCodeTokenVariants(prTokens);
  const combinedLookup = Array.from(new Set([...poVariants, ...prVariants])).slice(0, 60);

  if (combinedLookup.length === 0) {
    return {
      poToPrs,
      prToPos,
      poToMaterials,
      allPoTerms: Array.from(allPoSet),
      allPrTerms: Array.from(allPrSet),
      allMaterialTerms: Array.from(allMatSet),
    };
  }

  const addLink = (poVal: any, prVal: any, matVals: any[]) => {
    const poStr = String(poVal || '').trim();
    const prStr = String(prVal || '').trim();
    const poNorm = normalizeCodeToken(poStr);
    const prNorm = normalizeCodeToken(prStr);

    if (poStr.length >= 3) allPoSet.add(poStr);
    if (prStr.length >= 3) allPrSet.add(prStr);

    if (poNorm && prNorm) {
      if (!poToPrs.has(poNorm)) poToPrs.set(poNorm, new Set());
      poToPrs.get(poNorm)!.add(prStr);
      if (!prToPos.has(prNorm)) prToPos.set(prNorm, new Set());
      prToPos.get(prNorm)!.add(poStr);
    }

    for (const m of matVals) {
      const mStr = String(m || '').trim();
      if (mStr.length >= 4) {
        allMatSet.add(mStr);
        if (poNorm) {
          if (!poToMaterials.has(poNorm)) poToMaterials.set(poNorm, new Set());
          poToMaterials.get(poNorm)!.add(mStr);
        }
      }
    }
  };

  const [matRes, ipoRes] = await Promise.all([
    query(
      `SELECT "purchaseDocument", "Factory_Order", "order", "material", "shortText"
       FROM ${SCHEMA}.material
       WHERE "purchaseDocument" = ANY($1)
          OR "Factory_Order" = ANY($1)
          OR "order" = ANY($1)
       LIMIT 200`,
      [combinedLookup]
    ).catch((err) => {
      console.warn('Read-only material bridge warning:', err);
      return { rows: [] as any[] };
    }),
    query(
      `SELECT "ID_Factory_Order", "IPO_Number", "salesOrder", "ID_Material", "Material_description"
       FROM ${SCHEMA}.ipo
       WHERE "salesOrder" = ANY($1)
          OR "ID_Factory_Order" = ANY($1)
          OR "IPO_Number" = ANY($1)
       LIMIT 150`,
      [combinedLookup]
    ).catch((err) => {
      console.warn('Read-only ipo bridge warning:', err);
      return { rows: [] as any[] };
    }),
  ]);

  const discoveredPrs = new Set<string>(prVariants);
  for (const r of matRes.rows) {
    if (r.Factory_Order) discoveredPrs.add(String(r.Factory_Order).trim());
    if (r.order) discoveredPrs.add(String(r.order).trim());
    addLink(r.purchaseDocument, r.Factory_Order || r.order, [r.material, r.shortText]);
    if (r.Factory_Order && r.order) {
      addLink(r.purchaseDocument, r.order, []);
    }
  }

  for (const r of ipoRes.rows) {
    if (r.ID_Factory_Order) discoveredPrs.add(String(r.ID_Factory_Order).trim());
    if (r.IPO_Number) discoveredPrs.add(String(r.IPO_Number).trim());
    addLink(r.salesOrder, r.ID_Factory_Order || r.IPO_Number, [r.ID_Material, r.Material_description]);
    if (r.ID_Factory_Order && r.IPO_Number) {
      addLink(r.salesOrder, r.IPO_Number, []);
    }
  }

  // Second-hop light IPO lookup only if material yielded new Factory Orders not yet scanned in IPO
  const extraPrTokens = Array.from(discoveredPrs).filter(t => t.length >= 4 && !combinedLookup.includes(t)).slice(0, 40);
  if (extraPrTokens.length > 0) {
    try {
      const ipo2 = await query(
        `SELECT "ID_Factory_Order", "IPO_Number", "salesOrder", "ID_Material", "Material_description"
         FROM ${SCHEMA}.ipo
         WHERE "ID_Factory_Order" = ANY($1) OR "IPO_Number" = ANY($1)
         LIMIT 100`,
        [extraPrTokens]
      );
      for (const r of ipo2.rows) {
        addLink(r.salesOrder, r.ID_Factory_Order || r.IPO_Number, [r.ID_Material, r.Material_description]);
      }
    } catch (err) {
      console.warn('Secondary ipo bridge warning:', err);
    }
  }

  return {
    poToPrs,
    prToPos,
    poToMaterials,
    allPoTerms: Array.from(allPoSet),
    allPrTerms: Array.from(allPrSet),
    allMaterialTerms: Array.from(allMatSet).slice(0, 40),
  };
}

const SQC_LIGHT_COLUMN_CACHE = new Map<string, Set<string>>();

async function getSqcLightTableColumns(tableName: string): Promise<Set<string>> {
  const cached = SQC_LIGHT_COLUMN_CACHE.get(tableName);
  if (cached && cached.size > 0) return cached;
  try {
    const res = await query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'appQAQC' AND table_name = $1`,
      [tableName]
    );
    const cols = new Set<string>(res.rows.map((r: any) => String(r.column_name)));
    if (cols.size > 0) SQC_LIGHT_COLUMN_CACHE.set(tableName, cols);
    return cols;
  } catch {
    return new Set<string>();
  }
}

async function fetchSingleSqcSummaryById(sqcId: string): Promise<SqcLightRow | null> {
  const cleanId = String(sqcId || '').trim();
  if (!cleanId) return null;
  const candidateFormTables = ['forms_sqc_vt', 'forms_sqc_mat', 'forms_sqc_btp', 'forms_sqc_tp'];
  const ordered = [
    ...inferFormTablesForId(cleanId).filter((t) => candidateFormTables.includes(t)),
    ...candidateFormTables,
  ];
  const seenTables = new Set<string>();

  for (const table of ordered) {
    if (seenTables.has(table)) continue;
    seenTables.add(table);
    try {
      const cols = await getSqcLightTableColumns(table);
      if (cols.size === 0) continue;
      const colOrNull = (name: string) => (cols.has(name) ? name : `NULL::text AS ${name}`);
      const hasData = cols.has('data');
      const whereParts = [
        `id = $1`,
        `UPPER(COALESCE(status, '')) <> 'DELETED'`,
        ...(cols.has('deleted_at') ? ['deleted_at IS NULL'] : []),
      ];
      const r = await query(
        `SELECT id,
                ${colOrNull('type')},
                ${colOrNull('supplier')},
                ${colOrNull('ma_nha_may')},
                ${colOrNull('booking_id')},
                ${colOrNull('booking_code')},
                ${colOrNull('status')},
                ${hasData ? `substring(data from '"booking_?[cC]ode"[[:space:]]*:[[:space:]]*"([^"]+)"')` : 'NULL::text'} AS b_code,
                ${hasData ? `substring(data from '"booking_?[iI]d"[[:space:]]*:[[:space:]]*"([^"]+)"')` : 'NULL::text'} AS b_id,
                ${hasData ? `COALESCE(NULLIF(substring(data from '"supplierName"[[:space:]]*:[[:space:]]*"([^"]+)"'), ''), NULLIF(substring(data from '"supplier"[[:space:]]*:[[:space:]]*"([^"]+)"'), ''))` : 'NULL::text'} AS supplier_json
         FROM ${SCHEMA}."${table}"
         WHERE ${whereParts.join(' AND ')}
         LIMIT 1`,
        [cleanId]
      );
      if (r.rows.length > 0) {
        const row = r.rows[0];
        return {
          id: row.id,
          type: row.type || table.replace('forms_', '').toUpperCase(),
          supplier: String(row.supplier || row.supplier_json || row.ma_nha_may || '').trim() || undefined,
          status: row.status || 'pending',
          bookingId: row.booking_id || row.b_id || undefined,
          bookingCode: row.booking_code || row.b_code || undefined,
          sourceTable: table,
        };
      }
    } catch {
      // continue to next candidate table
    }
  }

  try {
    const cols = await getSqcLightTableColumns('inspections');
    if (cols.size > 0) {
      const colOrNull = (name: string) => (cols.has(name) ? name : `NULL::text AS ${name}`);
      const hasData = cols.has('data');
      const whereParts = [
        `id = $1`,
        `UPPER(COALESCE(type, '')) LIKE 'SQC%'`,
        `UPPER(COALESCE(status, '')) <> 'DELETED'`,
        ...(cols.has('deleted_at') ? ['deleted_at IS NULL'] : []),
      ];
      const r = await query(
        `SELECT id,
                ${colOrNull('type')},
                ${colOrNull('ma_nha_may')},
                ${colOrNull('booking_id')},
                ${colOrNull('booking_code')},
                ${colOrNull('status')},
                ${hasData ? `substring(data from '"booking_?[cC]ode"[[:space:]]*:[[:space:]]*"([^"]+)"')` : 'NULL::text'} AS b_code,
                ${hasData ? `substring(data from '"booking_?[iI]d"[[:space:]]*:[[:space:]]*"([^"]+)"')` : 'NULL::text'} AS b_id,
                ${hasData ? `COALESCE(NULLIF(substring(data from '"supplierName"[[:space:]]*:[[:space:]]*"([^"]+)"'), ''), NULLIF(substring(data from '"supplier"[[:space:]]*:[[:space:]]*"([^"]+)"'), ''))` : 'NULL::text'} AS supplier_json
         FROM ${SCHEMA}.inspections
         WHERE ${whereParts.join(' AND ')}
         LIMIT 1`,
        [cleanId]
      );
      if (r.rows.length > 0) {
        const row = r.rows[0];
        return {
          id: row.id,
          type: row.type || 'SQC_BTP',
          supplier: String(row.supplier_json || row.ma_nha_may || '').trim() || undefined,
          status: row.status || 'pending',
          bookingId: row.booking_id || row.b_id || undefined,
          bookingCode: row.booking_code || row.b_code || undefined,
          sourceTable: 'inspections',
        };
      }
    }
  } catch {
    // ignore
  }

  return null;
}

// Fast parallel lightweight scan across SQC tables avoiding large image/data blobs
async function fetchAllSqcLightSummaries(): Promise<SqcLightRow[]> {
  const mapRow = (row: any, defaultType: string, sourceTable: string): SqcLightRow => {
    const createdTs = parseUnixSeconds(row.created_at) ?? parseUnixSeconds(row.date);
    const updatedTs = parseUnixSeconds(row.updated_at) ?? createdTs;
    const rawInspectionDate = row.insp_date_json || row.date_json || row.inspection_date || row.date;
    const dateYmd = toGmt7Ymd(rawInspectionDate || createdTs);
    const displayDate = formatDisplayDateValue(rawInspectionDate, createdTs);

    const inspectedQty = row.inspected_qty !== null && row.inspected_qty !== undefined
      ? Number(row.inspected_qty)
      : (row.qty_total !== null && row.qty_total !== undefined ? Number(row.qty_total) : undefined);
    const passedQty = row.passed_qty !== null && row.passed_qty !== undefined
      ? Number(row.passed_qty)
      : (row.qty_pass !== null && row.qty_pass !== undefined ? Number(row.qty_pass) : undefined);
    const failedQty = row.failed_qty !== null && row.failed_qty !== undefined
      ? Number(row.failed_qty)
      : (row.qty_fail !== null && row.qty_fail !== undefined ? Number(row.qty_fail) : undefined);

    let images: string[] = [];
    let reportImages: string[] = [];
    let deliveryNoteImages: string[] = [];
    let drawingImages: string[] = [];

    const parseArr = (raw: any): any[] => {
      if (!raw) return [];
      try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };

    const isLikelyImageEntry = (item: any): string | null => {
      if (!item) return null;
      if (typeof item === 'string') {
        const s = item.trim();
        if (!s) return null;
        if (/\.(xlsx|xls|xlsm|csv|pdf|docx|doc|pptx|ppt|zip|rar|7z|dwg|dxf)(\?|$)/i.test(s)) return null;
        return s;
      }
      if (typeof item === 'object') {
        const url = String(item.url || item.src || item.imageUrl || '').trim();
        if (!url) return null;
        const mime = String(item.mimeType || item.contentType || item.type || '').toLowerCase();
        const name = String(item.name || item.title || item.filename || '').toLowerCase();
        if (mime && !mime.startsWith('image/')) return null;
        if (/\.(xlsx|xls|xlsm|csv|pdf|docx|doc|pptx|ppt|zip|rar|7z|dwg|dxf)(\?|$)/i.test(name || url)) return null;
        return url;
      }
      return null;
    };

    const collectValidImages = (arr: any[]): string[] => {
      const out: string[] = [];
      for (const entry of arr) {
        const url = isLikelyImageEntry(entry);
        if (url) out.push(url);
      }
      return out;
    };

    let parsedData: any = null;
    if (row.data) {
      try {
        parsedData = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
      } catch {}
    }

    images.push(...collectValidImages(parseArr(row.images_json)));
    if (Array.isArray(parsedData?.images)) images.push(...collectValidImages(parsedData.images));

    reportImages.push(...collectValidImages(parseArr(row.report_images_json)));
    if (Array.isArray(parsedData?.reportImages)) reportImages.push(...collectValidImages(parsedData.reportImages));

    deliveryNoteImages.push(...collectValidImages(parseArr(row.delivery_images_json)));
    if (Array.isArray(parsedData?.deliveryNoteImages)) deliveryNoteImages.push(...collectValidImages(parsedData.deliveryNoteImages));

    if (Array.isArray(parsedData?.drawingImages)) {
      drawingImages.push(...collectValidImages(parsedData.drawingImages));
    }

    const extraNestedImages: string[] = [];
    const materialsArr = parseArr(row.materials_json);
    const dataMaterialsArr = Array.isArray(parsedData?.materials) ? parsedData.materials : [];
    for (const m of [...materialsArr, ...dataMaterialsArr]) {
      if (Array.isArray(m?.images)) {
        extraNestedImages.push(...collectValidImages(m.images));
      }
    }

    const itemsArr = parseArr(row.items_json);
    const dataItemsArr = Array.isArray(parsedData?.items) ? parsedData.items : [];
    for (const it of [...itemsArr, ...dataItemsArr]) {
      if (Array.isArray(it?.images)) {
        extraNestedImages.push(...collectValidImages(it.images));
      }
    }

    for (const doc of [...parseArr(row.supporting_docs_json), ...(Array.isArray(parsedData?.supportingDocs) ? parsedData.supportingDocs : [])]) {
      const url = isLikelyImageEntry(doc);
      if (url) extraNestedImages.push(url);
    }

    for (const doc of [...parseArr(row.reference_docs_json), ...(Array.isArray(parsedData?.referenceDocs) ? parsedData.referenceDocs : [])]) {
      const url = isLikelyImageEntry(doc);
      if (url) extraNestedImages.push(url);
    }

    for (const cmt of [...parseArr(row.comments_json), ...(Array.isArray(parsedData?.comments) ? parsedData.comments : [])]) {
      if (Array.isArray(cmt?.images)) {
        extraNestedImages.push(...collectValidImages(cmt.images));
      }
    }

    const deliveryNoteImage = isLikelyImageEntry(parsedData?.deliveryNoteImage) || undefined;
    const reportImage = isLikelyImageEntry(parsedData?.reportImage) || undefined;

    const dedupe = (arr: string[]) => Array.from(new Set(arr.filter(Boolean)));
    const uniqueImages = dedupe(images);
    const uniqueReportImages = dedupe(reportImages);
    const uniqueDeliveryImages = dedupe(deliveryNoteImages);
    const uniqueDrawingImages = dedupe(drawingImages);

    const allImages = dedupe([
      ...uniqueImages,
      ...uniqueReportImages,
      ...uniqueDeliveryImages,
      ...uniqueDrawingImages,
      ...extraNestedImages,
      ...(reportImage ? [reportImage] : []),
      ...(deliveryNoteImage ? [deliveryNoteImage] : []),
    ]);

    return {
      id: row.id,
      type: row.type || defaultType,
      poNumber: row.po_number || row.po_num_json || undefined,
      prNumber: row.pr_number || row.pr_num || undefined,
      maCt: row.ma_ct || undefined,
      tenCt: row.ten_ct || undefined,
      tenHangMuc: row.ten_hang_muc || undefined,
      supplier: String(row.supplier || row.supplier_json || row.ma_nha_may || '').trim() || undefined,
      workshop: row.workshop || undefined,
      inspectorName: row.inspector_name || row.inspector || row.insp_name_json || undefined,
      date: displayDate,
      dateYmd: dateYmd || undefined,
      createdAt: createdTs,
      updatedAt: updatedTs,
      status: row.status || 'pending',
      score: row.score !== null && row.score !== undefined ? Number(row.score) : undefined,
      inspectedQuantity: inspectedQty,
      passedQuantity: passedQty,
      failedQuantity: failedQty,
      hasJsonFail: Boolean(row.has_json_fail),
      summary: row.summary || undefined,
      bookingId: row.booking_id || row.b_id || undefined,
      bookingCode: row.booking_code || row.b_code || undefined,
      sourceTable,
      images: uniqueImages.length > 0 ? uniqueImages : undefined,
      deliveryNoteImages: uniqueDeliveryImages.length > 0 ? uniqueDeliveryImages : undefined,
      reportImages: uniqueReportImages.length > 0 ? uniqueReportImages : undefined,
      drawingImages: uniqueDrawingImages.length > 0 ? uniqueDrawingImages : undefined,
      allImages: allImages.length > 0 ? allImages : undefined,
      deliveryNoteImage,
      reportImage,
    };
  };

  const buildSafeFormQuery = async (table: string): Promise<string | null> => {
    const cols = await getSqcLightTableColumns(table);
    if (cols.size === 0) return null;
    const colOrNull = (name: string, cast = 'text') => (cols.has(name) ? name : `NULL::${cast} AS ${name}`);
    const hasData = cols.has('data');
    const whereClauses = [
      ...(cols.has('deleted_at') ? ['deleted_at IS NULL'] : []),
      `UPPER(COALESCE(status, '')) <> 'DELETED'`,
    ];
    const orderClauses: string[] = [];
    if (cols.has('updated_at')) orderClauses.push('updated_at DESC NULLS LAST');
    if (cols.has('created_at')) orderClauses.push('created_at DESC NULLS LAST');
    if (orderClauses.length === 0) orderClauses.push('id DESC');

    return `
      SELECT id,
             ${colOrNull('type')},
             ${colOrNull('po_number')},
             ${colOrNull('pr_number')},
             ${colOrNull('ma_ct')},
             ${colOrNull('ten_ct')},
             ${colOrNull('ten_hang_muc')},
             ${colOrNull('supplier')},
             ${colOrNull('workshop')},
             ${colOrNull('ma_nha_may')},
             ${colOrNull('booking_id')},
             ${colOrNull('booking_code')},
             ${colOrNull('status')},
             ${colOrNull('date')},
             ${colOrNull('inspection_date')},
             ${colOrNull('score')},
             ${colOrNull('summary')},
             ${colOrNull('created_at')},
             ${colOrNull('updated_at')},
             ${colOrNull('inspected_qty', 'numeric')},
             ${colOrNull('passed_qty', 'numeric')},
             ${colOrNull('failed_qty', 'numeric')},
             ${colOrNull('qty_total', 'numeric')},
             ${colOrNull('qty_pass', 'numeric')},
             ${colOrNull('qty_fail', 'numeric')},
             ${colOrNull('inspector')},
             ${colOrNull('inspector_name')},
             ${colOrNull('data')},
             ${colOrNull('items_json')},
             ${colOrNull('materials_json')},
             ${colOrNull('images_json')},
             ${colOrNull('delivery_images_json')},
             ${colOrNull('report_images_json')},
             ${colOrNull('supporting_docs_json')},
             ${colOrNull('reference_docs_json')},
             ${colOrNull('comments_json')},
             ${hasData ? `substring(data from '"booking_?[cC]ode"[[:space:]]*:[[:space:]]*"([^"]+)"')` : 'NULL::text'} AS b_code,
             ${hasData ? `substring(data from '"booking_?[iI]d"[[:space:]]*:[[:space:]]*"([^"]+)"')` : 'NULL::text'} AS b_id,
             ${hasData ? `COALESCE(NULLIF(substring(data from '"supplierName"[[:space:]]*:[[:space:]]*"([^"]+)"'), ''), NULLIF(substring(data from '"supplier"[[:space:]]*:[[:space:]]*"([^"]+)"'), ''))` : 'NULL::text'} AS supplier_json,
             ${hasData ? `substring(data from '"pr_?[nN]umber"[[:space:]]*:[[:space:]]*"([^"]+)"')` : 'NULL::text'} AS pr_num,
             ${hasData ? `substring(data from '"po_?[nN]umber"[[:space:]]*:[[:space:]]*"([^"]+)"')` : 'NULL::text'} AS po_num_json,
             ${hasData ? `substring(data from '"inspector[nN]ame"[[:space:]]*:[[:space:]]*"([^"]+)"')` : 'NULL::text'} AS insp_name_json,
             ${hasData ? `substring(data from '"date"[[:space:]]*:[[:space:]]*"([^"]+)"')` : 'NULL::text'} AS date_json,
             ${hasData ? `substring(data from '"inspection_?[dD]ate"[[:space:]]*:[[:space:]]*"([^"]+)"')` : 'NULL::text'} AS insp_date_json,
             ${hasData ? `(data ~* '"failQty"[[:space:]]*:[[:space:]]*[1-9]' OR data ~* '"status"[[:space:]]*:[[:space:]]*"FAIL"')` : 'FALSE'} AS has_json_fail
      FROM ${SCHEMA}."${table}"
      WHERE ${whereClauses.join(' AND ')}
      ORDER BY ${orderClauses.join(', ')}
    `;
  };

  const buildSafeInspectionsQuery = async (): Promise<string | null> => {
    const cols = await getSqcLightTableColumns('inspections');
    if (cols.size === 0) return null;
    const colOrNull = (name: string, cast = 'text') => (cols.has(name) ? name : `NULL::${cast} AS ${name}`);
    const hasData = cols.has('data');
    const whereClauses = [
      `UPPER(COALESCE(type, '')) LIKE 'SQC%'`,
      `UPPER(COALESCE(status, '')) <> 'DELETED'`,
      ...(cols.has('deleted_at') ? ['deleted_at IS NULL'] : []),
    ];
    return `
      SELECT id,
             ${colOrNull('type')},
             ${colOrNull('po_number')},
             ${colOrNull('pr_number')},
             ${colOrNull('ma_ct')},
             ${colOrNull('ten_ct')},
             ${colOrNull('ten_hang_muc')},
             ${colOrNull('supplier')},
             ${colOrNull('workshop')},
             ${colOrNull('ma_nha_may')},
             ${colOrNull('booking_id')},
             ${colOrNull('booking_code')},
             ${colOrNull('status')},
             ${colOrNull('date')},
             ${colOrNull('score')},
             ${colOrNull('created_at')},
             ${colOrNull('updated_at')},
             ${colOrNull('inspected_qty', 'numeric')},
             ${colOrNull('passed_qty', 'numeric')},
             ${colOrNull('failed_qty', 'numeric')},
             ${colOrNull('created_by')},
             ${colOrNull('data')},
             ${colOrNull('items_json')},
             ${colOrNull('materials_json')},
             ${colOrNull('images_json')},
             ${colOrNull('delivery_images_json')},
             ${colOrNull('report_images_json')},
             ${colOrNull('supporting_docs_json')},
             ${colOrNull('reference_docs_json')},
             ${colOrNull('comments_json')},
             ${hasData ? `substring(data from '"booking_?[cC]ode"[[:space:]]*:[[:space:]]*"([^"]+)"')` : 'NULL::text'} AS b_code,
             ${hasData ? `substring(data from '"booking_?[iI]d"[[:space:]]*:[[:space:]]*"([^"]+)"')` : 'NULL::text'} AS b_id,
             ${hasData ? `COALESCE(NULLIF(substring(data from '"supplierName"[[:space:]]*:[[:space:]]*"([^"]+)"'), ''), NULLIF(substring(data from '"supplier"[[:space:]]*:[[:space:]]*"([^"]+)"'), ''))` : 'NULL::text'} AS supplier_json
      FROM ${SCHEMA}.inspections
      WHERE ${whereClauses.join(' AND ')}
      ORDER BY created_at DESC NULLS LAST
      LIMIT 5000
    `;
  };

  const [vtSql, btpSql, tpSql, matSql, inspSql] = await Promise.all([
    buildSafeFormQuery('forms_sqc_vt'),
    buildSafeFormQuery('forms_sqc_btp'),
    buildSafeFormQuery('forms_sqc_tp'),
    buildSafeFormQuery('forms_sqc_mat'),
    buildSafeInspectionsQuery(),
  ]);

  const runSafe = (sqlText: string | null, label: string) =>
    sqlText
      ? query(sqlText).catch((err) => {
          console.warn(`fetchAllSqcLightSummaries(${label}) warning:`, err?.message || err);
          return { rows: [] as any[] };
        })
      : Promise.resolve({ rows: [] as any[] });

  const [vtRes, btpRes, tpRes, matRes, inspRes] = await Promise.all([
    runSafe(vtSql, 'forms_sqc_vt'),
    runSafe(btpSql, 'forms_sqc_btp'),
    runSafe(tpSql, 'forms_sqc_tp'),
    runSafe(matSql, 'forms_sqc_mat'),
    runSafe(inspSql, 'inspections'),
  ]);

  const byId = new Map<string, SqcLightRow>();
  const ingest = (rows: any[], defType: string, src: string) => {
    for (const r of rows) {
      if (r?.id && !byId.has(r.id)) {
        byId.set(r.id, mapRow(r, defType, src));
      }
    }
  };

  ingest(vtRes.rows, 'SQC_VT', 'forms_sqc_vt');
  ingest(btpRes.rows, 'SQC_BTP', 'forms_sqc_btp');
  ingest(tpRes.rows, 'SQC_TP', 'forms_sqc_tp');
  ingest(matRes.rows, 'SQC_MAT', 'forms_sqc_mat');
  ingest(
    inspRes.rows.map(r => ({ ...r, inspector: r.created_by })),
    'SQC_BTP',
    'inspections'
  );

  return Array.from(byId.values());
}

type SqcReportWithDateYmd = RelatedSqcReport & { dateYmd?: string; updatedAt?: number; hasJsonFail?: boolean };

function matchBookingAgainstSqcRows(
  booking: {
    id: string;
    bookingCode: string;
    poNumber: string;
    poNumbers?: string[];
    prNumber?: string;
    supplierId?: string;
    supplierName?: string;
    items?: any[];
  },
  sqcRows: SqcLightRow[],
  bridge: ErpPoPrBridge
): {
  poTerms: string[];
  prTerms: string[];
  materialTerms: string[];
  reports: SqcReportWithDateYmd[];
} {
  const poTermsSet = new Set<string>();
  const prTermsSet = new Set<string>();
  const matTermsSet = new Set<string>();

  for (const poTok of collectBookingAllPoTokens(booking)) {
    poTermsSet.add(poTok);
    const poNorm = normalizeCodeToken(poTok);
    if (poNorm && poNorm.length >= 3) {
      poTermsSet.add(poNorm);
      if (bridge.poToPrs.has(poNorm)) {
        for (const pr of bridge.poToPrs.get(poNorm)!) {
          prTermsSet.add(pr);
        }
      }
      if (bridge.poToMaterials.has(poNorm)) {
        for (const m of bridge.poToMaterials.get(poNorm)!) {
          matTermsSet.add(m);
        }
      }
      // If user entered a PR/FO number inside poNumber, resolve back to linked POs
      if (bridge.prToPos.has(poNorm)) {
        prTermsSet.add(poTok);
        for (const linkedPo of bridge.prToPos.get(poNorm)!) {
          poTermsSet.add(linkedPo);
          const lpNorm = normalizeCodeToken(linkedPo);
          if (lpNorm && bridge.poToMaterials.has(lpNorm)) {
            for (const m of bridge.poToMaterials.get(lpNorm)!) {
              matTermsSet.add(m);
            }
          }
        }
      }
    }
  }

  for (const prTok of collectBookingPrTokens(booking)) {
    prTermsSet.add(prTok);
    const prNorm = normalizeCodeToken(prTok);
    if (prNorm && bridge.prToPos.has(prNorm)) {
      for (const linkedPo of bridge.prToPos.get(prNorm)!) {
        poTermsSet.add(linkedPo);
      }
    }
  }

  for (const it of Array.isArray(booking.items) ? booking.items : []) {
    const nm = String(it?.itemName || '').trim();
    if (nm.length >= 5) matTermsSet.add(nm);
  }

  const poLowerSet = new Set(Array.from(poTermsSet).map(t => t.toLowerCase()));
  const poNormSet = new Set(Array.from(poTermsSet).map(t => normalizeCodeToken(t)).filter(t => t.length >= 3));
  const prLowerSet = new Set(Array.from(prTermsSet).map(t => t.toLowerCase()));
  const prNormSet = new Set(Array.from(prTermsSet).map(t => normalizeCodeToken(t)).filter(t => t.length >= 3));
  const matLowerList = Array.from(matTermsSet).map(t => t.toLowerCase()).filter(t => t.length >= 5);

  const matchesTokenSet = (val: any, exactSet: Set<string>, normSet: Set<string>): boolean => {
    if (!val) return false;
    const rawStr = String(val).trim();
    if (!rawStr) return false;
    const candidates = [rawStr, ...splitPoTokens(rawStr, { minLength: 3 })];
    for (const cand of candidates) {
      const candLower = cand.toLowerCase();
      if (exactSet.has(candLower)) return true;
      const norm = normalizeCodeToken(candLower);
      if (norm && normSet.has(norm)) return true;
      for (const term of normSet) {
        if (term.length >= 5 && (candLower.includes(term) || norm.includes(term))) return true;
      }
    }
    return false;
  };

  const reports: SqcReportWithDateYmd[] = [];

  for (const row of sqcRows) {
    const reasons = new Set<RelatedSqcMatchReason>();

    if (
      (row.bookingId && row.bookingId === booking.id) ||
      (row.bookingCode && row.bookingCode.toLowerCase() === booking.bookingCode.toLowerCase())
    ) {
      reasons.add('BOOKING');
    }

    // Never link a report that explicitly belongs to a different Book QC
    if (!reasons.has('BOOKING') && isReportExplicitlyLinkedToAnotherBooking(row, booking)) {
      continue;
    }

    if (
      matchesTokenSet(row.poNumber, poLowerSet, poNormSet) ||
      matchesTokenSet(row.maCt, poLowerSet, poNormSet)
    ) {
      reasons.add('PO');
    }

    if (
      matchesTokenSet(row.prNumber, prLowerSet, prNormSet) ||
      matchesTokenSet(row.prNumber, poLowerSet, poNormSet) ||
      matchesTokenSet(row.poNumber, prLowerSet, prNormSet) ||
      matchesTokenSet(row.maCt, prLowerSet, prNormSet)
    ) {
      reasons.add('PR');
    }

    if (row.tenHangMuc && matLowerList.length > 0) {
      const hm = row.tenHangMuc.toLowerCase();
      if (matLowerList.some(m => hm.includes(m) || (hm.length >= 6 && m.includes(hm)))) {
        reasons.add('MATERIAL');
      }
    }

    if (reasons.size === 0) continue;

    // Isolate cross-supplier shared PR/PO clutter: without explicit Book QC link, require compatible non-empty supplier
    if (!reasons.has('BOOKING') && (booking.supplierName || booking.supplierId)) {
      if (!row.supplier || !areBookingAndSqcSuppliersCompatible(booking.supplierName, booking.supplierId, row.supplier)) {
        continue;
      }
    }

    reports.push({
      id: row.id,
      type: row.type,
      poNumber: row.poNumber,
      prNumber: row.prNumber,
      maCt: row.maCt,
      tenCt: row.tenCt,
      supplier: row.supplier,
      workshop: row.workshop,
      inspectorName: row.inspectorName,
      date: row.date,
      dateYmd: row.dateYmd,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      status: row.status,
      score: row.score,
      inspectedQuantity: row.inspectedQuantity,
      passedQuantity: row.passedQuantity,
      failedQuantity: row.failedQuantity,
      hasJsonFail: row.hasJsonFail,
      summary: row.summary,
      bookingId: row.bookingId,
      bookingCode: row.bookingCode,
      matchReasons: Array.from(reasons),
      sourceTable: row.sourceTable,
      images: row.images,
      deliveryNoteImages: row.deliveryNoteImages,
      reportImages: row.reportImages,
      drawingImages: row.drawingImages,
      allImages: row.allImages,
      deliveryNoteImage: row.deliveryNoteImage,
      reportImage: row.reportImage,
    });
  }

  reports.sort((a, b) => {
    const aBk = a.matchReasons.includes('BOOKING') ? 1 : 0;
    const bBk = b.matchReasons.includes('BOOKING') ? 1 : 0;
    if (aBk !== bBk) return bBk - aBk;
    const ta = a.updatedAt || a.createdAt || parseUnixSeconds(a.date) || 0;
    const tb = b.updatedAt || b.createdAt || parseUnixSeconds(b.date) || 0;
    return tb - ta;
  });

  return {
    poTerms: Array.from(poTermsSet),
    prTerms: Array.from(prTermsSet),
    materialTerms: Array.from(matTermsSet).slice(0, 30),
    reports,
  };
}

function filterStrictReportsForBooking(
  booking: {
    id: string;
    bookingCode: string;
    requestedDate?: number;
    supplierId?: string;
    supplierName?: string;
    sqcType?: string;
  },
  reports: SqcReportWithDateYmd[]
): SqcReportWithDateYmd[] {
  const bookingCodeLower = String(booking.bookingCode || '').trim().toLowerCase();
  const bookingDateYmd = toGmt7Ymd(booking.requestedDate);
  const bookingSqcTypeNorm = normalizeSqcTypeKey(booking.sqcType);

  return reports.filter((r) => {
    const rBookingId = String(r.bookingId || '').trim();
    const rBookingCode = String(r.bookingCode || '').trim().toLowerCase();
    const hasExplicitBooking = Boolean(rBookingId || rBookingCode);

    if (hasExplicitBooking) {
      return (
        (rBookingId && rBookingId === booking.id) ||
        (rBookingCode && bookingCodeLower && rBookingCode === bookingCodeLower)
      );
    }

    // Strict 4-factor reconciliation for unlinked SQC reports:
    // 1) Must match PO or PR (direct or via ERP bridge)
    const hasPoOrPr = r.matchReasons.includes('PO') || r.matchReasons.includes('PR');
    if (!hasPoOrPr) return false;

    // 2) Book QC inspection date (requestedDate, GMT+7) === SQC inspection date (GMT+7)
    const sqcDateYmd = r.dateYmd || toGmt7Ymd(r.date || r.createdAt);
    if (!bookingDateYmd || !sqcDateYmd || bookingDateYmd !== sqcDateYmd) return false;

    // 3) Normalized Supplier MUST match (never auto-sync across different or missing suppliers)
    if (!areBookingAndSqcSuppliersCompatible(booking.supplierName, booking.supplierId, r.supplier)) {
      return false;
    }

    // 4) SQC type MUST match (SQC_VT ≡ SQC_MAT, SQC_BTP, SQC_TP)
    const reportTypeNorm = normalizeSqcTypeKey(r.type);
    if (!bookingSqcTypeNorm || !reportTypeNorm || bookingSqcTypeNorm !== reportTypeNorm) {
      return false;
    }

    return true;
  });
}

function buildRelatedSqcSummaryForBooking(
  booking: {
    id: string;
    bookingCode: string;
    poNumber: string;
    prNumber?: string;
    supplierId?: string;
    supplierName?: string;
    sqcType?: string;
    requestedDate?: number;
    items?: any[];
  },
  sqcRows: SqcLightRow[],
  bridge: ErpPoPrBridge
): RelatedSqcSummary {
  const { reports } = matchBookingAgainstSqcRows(booking, sqcRows, bridge);
  const ownReports = filterStrictReportsForBooking(booking, reports);

  let approvedCount = 0;
  let pendingCount = 0;
  let rejectedCount = 0;

  for (const r of ownReports) {
    const st = String(r.status || '').toUpperCase();
    const failQty = Number(r.failedQuantity || 0);
    if (['REJECTED', 'FLAGGED', 'FAILED', 'REJECT'].includes(st) || failQty > 0 || Boolean(r.hasJsonFail)) {
      rejectedCount++;
    } else if (['PENDING', 'SUBMITTED', 'APPROVED', 'COMPLETED', 'VERIFIED', 'PASSED', 'PASS', 'CLOSED', 'LOCKED'].includes(st)) {
      approvedCount++;
    } else {
      pendingCount++;
    }
  }

  let latestResult: 'PASS' | 'FAIL' | 'PENDING' | undefined;
  if (ownReports.length > 0) {
    const latest = ownReports[0];
    const lst = String(latest.status || '').toUpperCase();
    const lfail = Number(latest.failedQuantity || 0);
    if (['REJECTED', 'FLAGGED', 'FAILED', 'REJECT'].includes(lst) || lfail > 0 || Boolean(latest.hasJsonFail)) {
      latestResult = 'FAIL';
    } else if (['PENDING', 'SUBMITTED', 'APPROVED', 'COMPLETED', 'VERIFIED', 'PASSED', 'PASS', 'CLOSED', 'LOCKED'].includes(lst)) {
      latestResult = 'PASS';
    } else {
      latestResult = 'PENDING';
    }
  }

  return {
    totalCount: ownReports.length,
    approvedCount,
    pendingCount,
    rejectedCount,
    latestReportId: ownReports[0]?.id,
    latestStatus: ownReports[0]?.status,
    latestResult,
    reportsPreview: ownReports.slice(0, 5).map(r => ({
      id: r.id,
      type: r.type,
      status: r.status,
      date: r.date,
      matchReasons: r.matchReasons,
    })),
  };
}

export async function getRelatedSqcInspectionsForBooking(bookingIdOrCode: string): Promise<RelatedSqcResponse> {
  const booking = await getSubcontractorBookingById(bookingIdOrCode);
  if (!booking) {
    return {
      bookingId: bookingIdOrCode,
      bookingCode: bookingIdOrCode,
      poNumber: '',
      searchContext: { poTerms: [], prTerms: [], materialTerms: [] },
      reports: []
    };
  }

  const poRaw = (booking.poNumber || '').trim();
  const [bridge, lightSqcRows] = await Promise.all([
    lookupErpPoPrBridge(collectBookingAllPoTokens(booking), collectBookingPrTokens(booking)),
    fetchAllSqcLightSummaries(),
  ]);

  const { poTerms, prTerms, materialTerms, reports } = matchBookingAgainstSqcRows(
    booking,
    lightSqcRows,
    bridge
  );

  return {
    bookingId: booking.id,
    bookingCode: booking.bookingCode,
    poNumber: poRaw,
    searchContext: {
      poTerms,
      prTerms,
      materialTerms
    },
    reports
  };
}

export async function getRelatedBookingsForInspection(inspectionId: string): Promise<RelatedBookingsResponse> {
  const insp = await getInspectionById(inspectionId);
  if (!insp) {
    return { inspectionId, bookings: [] };
  }

  const rawPoTokens = splitPoTokens([
    insp.po_number,
    insp.poNumber,
    insp.ma_ct,
    ...(Array.isArray(insp.materials) ? insp.materials.flatMap((m: any) => [m?.projectCode, m?.po_number, m?.poNumber]) : [])
  ], { minLength: 3 });

  const rawPrTokens = splitPoTokens([
    insp.pr_number,
    insp.prNumber,
    ...(Array.isArray(insp.materials) ? insp.materials.flatMap((m: any) => [m?.pr_number, m?.prNumber]) : [])
  ], { minLength: 3 });

  const [bridge, bookingsRes] = await Promise.all([
    lookupErpPoPrBridge(rawPoTokens, rawPrTokens),
    query(`
      WITH batch_ranks AS (
        SELECT
          id,
          ROW_NUMBER() OVER (
            PARTITION BY LOWER(TRIM(po_number)), LOWER(TRIM(COALESCE(NULLIF(supplier_id, ''), supplier_name, '')))
            ORDER BY created_at ASC, id ASC
          )::INT AS batch_number,
          COUNT(*) OVER (
            PARTITION BY LOWER(TRIM(po_number)), LOWER(TRIM(COALESCE(NULLIF(supplier_id, ''), supplier_name, '')))
          )::INT AS total_batches_for_po
        FROM ${SCHEMA}.subcontractor_bookings
        WHERE deleted_at IS NULL
          AND UPPER(COALESCE(status, '')) <> 'CANCELLED'
          AND TRIM(COALESCE(po_number, '')) <> ''
      )
      SELECT sb.id, sb.booking_code, sb.po_number, sb.supplier_id, sb.supplier_name, sb.requested_date,
             sb.assigned_qc_name, sb.status, sb.sqc_type, sb.items_json, sb.data,
             br.batch_number, br.total_batches_for_po
      FROM ${SCHEMA}.subcontractor_bookings sb
      LEFT JOIN batch_ranks br ON br.id = sb.id
      WHERE sb.deleted_at IS NULL
      ORDER BY sb.created_at DESC
    `),
  ]);

  const poLowerSet = new Set([...rawPoTokens, ...bridge.allPoTerms].map(t => t.toLowerCase()));
  const poNormSet = new Set([...rawPoTokens, ...bridge.allPoTerms].map(t => normalizeCodeToken(t)).filter(t => t.length >= 3));
  const prNormSet = new Set([...rawPrTokens, ...bridge.allPrTerms].map(t => normalizeCodeToken(t)).filter(t => t.length >= 3));

  // Any PR bridged back to a PO adds that PO to the candidate PO set
  for (const prNorm of prNormSet) {
    const linkedPos = bridge.prToPos.get(prNorm);
    if (linkedPos) {
      for (const po of linkedPos) {
        poLowerSet.add(po.toLowerCase());
        const pn = normalizeCodeToken(po);
        if (pn.length >= 3) poNormSet.add(pn);
      }
    }
  }

  const inspMatStrings = [
    insp.ten_hang_muc,
    ...(Array.isArray(insp.materials) ? insp.materials.flatMap((m: any) => [m?.name, m?.material_name, m?.code]) : []),
    ...(Array.isArray(insp.items) ? insp.items.flatMap((it: any) => [it?.name, it?.itemName]) : [])
  ].map(x => String(x || '').trim().toLowerCase()).filter(x => x.length >= 5);

  const inspSupplier = String(insp.supplierName || insp.supplier || insp.ma_nha_may || '').trim();
  const hasExplicitBooking = Boolean(insp.booking_id || insp.booking_code);
  const matchedBookings: RelatedBookingSummary[] = [];

  for (const row of bookingsRes.rows) {
    const reasons = new Set<RelatedSqcMatchReason>();
    const items = safeJsonParse<any[]>(row.items_json, []);
    const rowExtra = safeJsonParse<Record<string, any>>(row.data, {});
    const bkAllTokens = collectBookingAllPoTokens({
      poNumber: row.po_number,
      poNumbers: Array.isArray(rowExtra?.poNumbers) ? rowExtra.poNumbers : undefined,
      items,
    });

    if (
      (insp.booking_id && insp.booking_id === row.id) ||
      (insp.booking_code && insp.booking_code.toLowerCase() === String(row.booking_code || '').toLowerCase())
    ) {
      reasons.add('BOOKING');
    }

    for (const bkTok of bkAllTokens) {
      const bkTokLower = bkTok.toLowerCase();
      const bkTokNorm = normalizeCodeToken(bkTokLower);
      if (poLowerSet.has(bkTokLower) || (bkTokNorm.length >= 3 && poNormSet.has(bkTokNorm))) {
        reasons.add('PO');
      }
      if (bkTokNorm.length >= 3 && prNormSet.has(bkTokNorm)) {
        reasons.add('PR');
      }
      if (bkTokNorm && bridge.poToPrs.has(bkTokNorm)) {
        for (const pr of bridge.poToPrs.get(bkTokNorm)!) {
          const prNorm = normalizeCodeToken(pr);
          if (prNormSet.has(prNorm) || poNormSet.has(prNorm)) {
            reasons.add('PR');
            break;
          }
        }
      }
    }

    if (reasons.size === 0 && inspMatStrings.length > 0 && items.length > 0) {
      const bkItemNames = items.map(it => String(it?.itemName || '').trim().toLowerCase()).filter(n => n.length >= 6);
      if (bkItemNames.some(bn => inspMatStrings.some(im => im.includes(bn) || bn.includes(im)))) {
        reasons.add('MATERIAL');
      }
    }

    if (reasons.size === 0) continue;

    // Show ONLY bookings matching explicit Book QC or compatible non-empty Supplier (exclude cross-supplier PR matches)
    const isExplicitBookingMatch = reasons.has('BOOKING');
    if (!isExplicitBookingMatch) {
      if (!inspSupplier || !areBookingAndSqcSuppliersCompatible(row.supplier_name, row.supplier_id, inspSupplier)) {
        continue;
      }
    }

    matchedBookings.push({
      id: row.id,
      bookingCode: row.booking_code,
      poNumber: row.po_number || '',
      supplierName: row.supplier_name || '',
      requestedDate: parseInt(row.requested_date || '0', 10),
      assignedQcName: row.assigned_qc_name || undefined,
      status: row.status,
      sqcType: row.sqc_type || 'SQC_BTP',
      batchNumber: row.batch_number ? Number(row.batch_number) : undefined,
      totalBatchesForPo: row.total_batches_for_po ? Number(row.total_batches_for_po) : undefined,
      matchReasons: Array.from(reasons),
    });
  }

  matchedBookings.sort((a, b) => {
    const aBk = a.matchReasons.includes('BOOKING') ? 1 : 0;
    const bBk = b.matchReasons.includes('BOOKING') ? 1 : 0;
    if (aBk !== bBk) return bBk - aBk;
    return (b.requestedDate || 0) - (a.requestedDate || 0);
  });

  return {
    inspectionId: insp.id,
    poNumber: insp.po_number || insp.poNumber,
    prNumber: insp.pr_number || insp.prNumber,
    bookings: matchedBookings,
  };
}

export async function resolveTraceability(options: {
  inspectionId?: string;
  ipo?: string;
  po?: string;
  pr?: string;
  q?: string;
  isPublic?: boolean;
}): Promise<TraceabilityBundle | null> {
  const isPublic = Boolean(options.isPublic);
  let baseInsp: Inspection | null = null;

  if (options.inspectionId) {
    baseInsp = await getInspectionById(options.inspectionId);
    if (!baseInsp || String(baseInsp.status || '').toUpperCase() === 'DELETED') {
      return null;
    }
  } else if (options.q && !options.ipo && !options.po && !options.pr) {
    const cleanQ = String(options.q).trim();
    if (cleanQ.length >= 5) {
      const maybeInsp = await getInspectionById(cleanQ).catch(() => null);
      if (maybeInsp && String(maybeInsp.status || '').toUpperCase() !== 'DELETED') {
        baseInsp = maybeInsp;
      }
    }
  }

  // Extract ONLY strict Mã NM (IPO) and Số PO / PR keys from base inspection & query params
  const baseKeys = baseInsp ? extractStrictTraceKeys(baseInsp) : [];
  const seedIpoRaw: any[] = [
    ...baseKeys.filter((k) => k.codeType === 'IPO').map((k) => k.codeValue),
    options.ipo,
    options.q,
  ];
  const seedPoRaw: any[] = [
    ...baseKeys.filter((k) => k.codeType === 'PO').map((k) => k.codeValue),
    options.po,
    options.q,
  ];
  const seedPrRaw: any[] = [
    ...baseKeys.filter((k) => k.codeType === 'PR').map((k) => k.codeValue),
    options.pr,
    options.q,
  ];

  // Include linked booking's PO/PR numbers if base inspection originated from a Subcontractor Booking
  if (baseInsp?.booking_id || baseInsp?.booking_code) {
    try {
      const bkRes = await query(
        `SELECT po_number, items_json, data FROM ${SCHEMA}.subcontractor_bookings
         WHERE deleted_at IS NULL AND (id = $1 OR LOWER(booking_code) = LOWER($2))
         LIMIT 1`,
        [baseInsp.booking_id || '', baseInsp.booking_code || '']
      );
      if (bkRes.rows[0]) {
        const bkRow = bkRes.rows[0];
        const bkExtra = safeJsonParse<Record<string, any>>(bkRow.data, {});
        const bkItems = safeJsonParse<any[]>(bkRow.items_json, []);
        const allBkTokens = collectBookingAllPoTokens({
          poNumber: bkRow.po_number,
          poNumbers: Array.isArray(bkExtra?.poNumbers) ? bkExtra.poNumbers : undefined,
          items: bkItems,
        });
        if (allBkTokens.length > 0) {
          seedPoRaw.push(...allBkTokens);
        } else if (bkRow.po_number) {
          seedPoRaw.push(bkRow.po_number);
        }
      }
    } catch {
      // Ignore lookup warning
    }
  }

  const directIpo = splitAndNormalizeTraceCodes(seedIpoRaw);
  const directPo = splitAndNormalizeTraceCodes(seedPoRaw);
  const directPr = splitAndNormalizeTraceCodes(seedPrRaw);

  // Deduplicate display context terms (excluding raw free-text `q` if it came solely from `options.q`)
  const contextIpoTerms = baseInsp
    ? baseKeys.filter((k) => k.codeType === 'IPO').map((k) => k.codeValue)
    : splitAndNormalizeTraceCodes([options.ipo, options.q]).rawTokens;
  const contextPoTerms = baseInsp
    ? Array.from(
        new Set([
          ...baseKeys.filter((k) => k.codeType === 'PO').map((k) => k.codeValue),
          ...(seedPoRaw.length > baseKeys.filter((k) => k.codeType === 'PO').length + 2
            ? splitAndNormalizeTraceCodes([seedPoRaw[seedPoRaw.length - 1]]).rawTokens
            : []),
        ])
      )
    : splitAndNormalizeTraceCodes([options.po, options.q]).rawTokens;
  const contextPrTerms = baseInsp
    ? baseKeys.filter((k) => k.codeType === 'PR').map((k) => k.codeValue)
    : splitAndNormalizeTraceCodes([options.pr, options.q]).rawTokens;

  // Merge strict search norms (all normalized alphanumeric keys >= 3 chars)
  const allSearchNorms = Array.from(
    new Set([
      ...Array.from(directIpo.normSet),
      ...Array.from(directPo.normSet),
      ...Array.from(directPr.normSet),
    ])
  ).filter((t) => t.length >= 3);

  // Ensure base inspection is present in index table if it has keys (zero-overhead fast path)
  if (baseInsp && baseKeys.length > 0) {
    try {
      const checkRes = await query(
        `SELECT 1 FROM ${SCHEMA}.inspection_traceability_index WHERE inspection_id = $1 AND deleted_at IS NULL LIMIT 1`,
        [baseInsp.id]
      );
      if (checkRes.rows.length === 0) {
        await syncInspectionTraceabilityIndex(baseInsp);
      }
    } catch {
      // Ignore pre-sync failure
    }
  }

  type GroupedInsp = {
    item: TraceabilityInspectionItem;
    reasons: Set<TraceabilityMatchReason>;
    bookingId?: string;
    bookingCode?: string;
  };
  const groupedById = new Map<string, GroupedInsp>();

  if (baseInsp) {
    const baseReasons = new Set<TraceabilityMatchReason>(['CURRENT']);
    for (const k of baseKeys) {
      baseReasons.add(k.codeType);
    }
    const firstIpoKey = baseKeys.find((k) => k.codeType === 'IPO')?.codeValue;
    const cleanHeadcode = String(baseInsp.headcode || '').trim() || firstIpoKey || undefined;
    const cleanMaNhaMay = firstIpoKey || undefined;
    groupedById.set(baseInsp.id, {
      item: {
        id: baseInsp.id,
        type: baseInsp.type,
        status: baseInsp.status,
        maCt: baseInsp.ma_ct || undefined,
        tenCt: baseInsp.ten_ct || undefined,
        maNhaMay: cleanMaNhaMay,
        headcode: cleanHeadcode,
        poNumber: baseInsp.po_number || baseInsp.poNumber || undefined,
        prNumber: baseInsp.pr_number || baseInsp.prNumber || undefined,
        tenHangMuc: baseInsp.ten_hang_muc || undefined,
        workshop: baseInsp.workshop || undefined,
        supplier: baseInsp.supplier || undefined,
        inspectorName: baseInsp.inspectorName || baseInsp.created_by || undefined,
        date: baseInsp.date || undefined,
        createdAt: parseUnixSeconds(baseInsp.created_at ?? baseInsp.createdAt ?? baseInsp.date),
        score: baseInsp.score,
        stage: baseInsp.stage || (baseInsp as any).inspectionStage || undefined,
        subStage: baseInsp.subStage || (baseInsp as any).sub_stage || undefined,
        inspectedQuantity: baseInsp.inspectedQuantity,
        passedQuantity: baseInsp.passedQuantity,
        failedQuantity: baseInsp.failedQuantity,
        ipoQuantity:
          baseInsp.so_luong_ipo !== null && baseInsp.so_luong_ipo !== undefined
            ? Number(baseInsp.so_luong_ipo)
            : undefined,
        unit: (baseInsp as any).dvt || undefined,
        summary: baseInsp.summary || undefined,
        matchReasons: Array.from(baseReasons),
        isCurrent: true,
      },
      reasons: baseReasons,
      bookingId: baseInsp.booking_id || undefined,
      bookingCode: baseInsp.booking_code || undefined,
    });
  }

  // O(log N) B-Tree indexed lookup in inspection_traceability_index
  if (allSearchNorms.length > 0) {
    try {
      const idxRes = await query(
        `SELECT *
         FROM ${SCHEMA}.inspection_traceability_index
         WHERE deleted_at IS NULL
           AND UPPER(COALESCE(status, '')) <> 'DELETED'
           AND code_norm = ANY($1)
         ORDER BY created_at DESC NULLS LAST, updated_at DESC NULLS LAST
         LIMIT 600`,
        [allSearchNorms]
      );

      for (const r of idxRes.rows) {
        const inspId = String(r.inspection_id || '').trim();
        if (!inspId) continue;

        let entry = groupedById.get(inspId);
        if (!entry) {
          entry = {
            item: {
              id: inspId,
              type: r.inspection_type || 'PQC',
              status: r.status || 'DRAFT',
              maCt: r.ma_ct || undefined,
              tenCt: r.ten_ct || undefined,
              maNhaMay: r.ma_nha_may || undefined,
              headcode: r.headcode || undefined,
              poNumber: r.po_number || undefined,
              prNumber: r.pr_number || undefined,
              tenHangMuc: r.ten_hang_muc || undefined,
              workshop: r.workshop || undefined,
              supplier: r.supplier || undefined,
              inspectorName: r.inspector_name || undefined,
              date: formatDisplayDateValue(r.inspection_date, r.created_at) || undefined,
              createdAt: parseUnixSeconds(r.created_at),
              score: r.score !== null && r.score !== undefined ? Number(r.score) : undefined,
              inspectedQuantity: r.inspected_qty !== null && r.inspected_qty !== undefined ? Number(r.inspected_qty) : undefined,
              passedQuantity: r.passed_qty !== null && r.passed_qty !== undefined ? Number(r.passed_qty) : undefined,
              failedQuantity: r.failed_qty !== null && r.failed_qty !== undefined ? Number(r.failed_qty) : undefined,
              summary: r.summary || undefined,
              matchReasons: [],
              isCurrent: Boolean(baseInsp && inspId === baseInsp.id),
            },
            reasons: new Set<TraceabilityMatchReason>(),
            bookingId: r.booking_id || undefined,
            bookingCode: r.booking_code || undefined,
          };
          if (baseInsp && inspId === baseInsp.id) {
            entry.reasons.add('CURRENT');
          }
          groupedById.set(inspId, entry);
        }

        const cType = String(r.code_type || '').toUpperCase();
        const cNorm = String(r.code_norm || '');
        if (cType === 'IPO' && (directIpo.normSet.has(cNorm) || !baseInsp)) {
          entry.reasons.add('IPO');
        } else if (cType === 'PO' && (directPo.normSet.has(cNorm) || !baseInsp)) {
          entry.reasons.add('PO');
        } else if (cType === 'PR' && (directPr.normSet.has(cNorm) || !baseInsp)) {
          entry.reasons.add('PR');
        } else if (cType === 'IPO' || cType === 'PO' || cType === 'PR') {
          entry.reasons.add(cType as TraceabilityMatchReason);
        }

        if (
          baseInsp &&
          ((baseInsp.booking_id && r.booking_id && baseInsp.booking_id === r.booking_id) ||
            (baseInsp.booking_code &&
              r.booking_code &&
              baseInsp.booking_code.toLowerCase() === String(r.booking_code).toLowerCase()))
        ) {
          entry.reasons.add('BOOKING');
        }
      }
    } catch (err: any) {
      console.warn('[Traceability] Index lookup warning:', err?.message);
    }
  }

  const matchedInspections: TraceabilityInspectionItem[] = [];
  const inspectionReasonMap = new Map<string, TraceabilityMatchReason[]>();

  for (const entry of groupedById.values()) {
    const reasonList = Array.from(entry.reasons);
    if (reasonList.length === 0) continue;
    entry.item.matchReasons = reasonList;
    inspectionReasonMap.set(entry.item.id, reasonList);
    matchedInspections.push(entry.item);
  }

  const matchedInspectionIds = matchedInspections.map((i) => i.id);

  // Enrich stage/subStage/quantities from live inspections table & Read-Only IPO master table
  const ipoLookupNorms = Array.from(
    new Set([
      ...Array.from(directIpo.normSet),
      ...matchedInspections.flatMap((it) => [
        normalizeTraceCode(it.maNhaMay),
        normalizeTraceCode(it.headcode),
      ]),
    ])
  ).filter((t) => t.length >= 3);

  const hasCacheCols = await hasInspectionExportCacheColumns();
  const cacheUnitCol = hasCacheCols ? ', export_unit' : '';

  const [inspEnrichRes, ipoMasterRes] = await Promise.all([
    matchedInspectionIds.length > 0
      ? query(
          `SELECT id, type, stage, sub_stage, so_luong_ipo,
                  inspected_qty, passed_qty, failed_qty${cacheUnitCol}
           FROM ${SCHEMA}.inspections
           WHERE deleted_at IS NULL AND id = ANY($1)`,
          [matchedInspectionIds]
        ).catch((err) => {
          console.warn('[Traceability] Inspections enrichment warning:', err?.message || err);
          return { rows: [] as any[] };
        })
      : Promise.resolve({ rows: [] as any[] }),
    ipoLookupNorms.length > 0
      ? query(
          `SELECT "ID_Factory_Order", "IPO_Number", "Quantity_IPO", "Base_Unit"
           FROM ${SCHEMA}.ipo
           WHERE UPPER(REGEXP_REPLACE(TRIM(COALESCE("ID_Factory_Order", '')), '[^a-zA-Z0-9]', '', 'g')) = ANY($1)
              OR UPPER(REGEXP_REPLACE(TRIM(COALESCE("IPO_Number", '')), '[^a-zA-Z0-9]', '', 'g')) = ANY($1)
           LIMIT 200`,
          [ipoLookupNorms]
        ).catch(() => ({ rows: [] as any[] }))
      : Promise.resolve({ rows: [] as any[] }),
  ]);

  const enrichByInspId = new Map<string, any>();
  for (const row of inspEnrichRes.rows) {
    if (row?.id) enrichByInspId.set(String(row.id), row);
  }

  // First pass from summary `inspections` table, collect items still needing `forms_*` fallback
  const groupedMissingFormIds = new Map<string, string[]>();
  for (const item of matchedInspections) {
    const er = enrichByInspId.get(item.id);
    if (er) {
      const resolvedStage = firstNonEmptyStr(item.stage, er.stage);
      const resolvedSub = firstNonEmptyStr(item.subStage, er.sub_stage);
      item.stage = resolvedStage || undefined;
      item.subStage = resolvedSub || undefined;

      if (er.inspected_qty !== null && er.inspected_qty !== undefined && (item.inspectedQuantity === undefined || item.inspectedQuantity === null)) {
        item.inspectedQuantity = Number(er.inspected_qty);
      }
      if (er.passed_qty !== null && er.passed_qty !== undefined && (item.passedQuantity === undefined || item.passedQuantity === null)) {
        item.passedQuantity = Number(er.passed_qty);
      }
      if (er.failed_qty !== null && er.failed_qty !== undefined && (item.failedQuantity === undefined || item.failedQuantity === null)) {
        item.failedQuantity = Number(er.failed_qty);
      }

      const dbIpoQty = Math.max(0, parseQty(er.so_luong_ipo ?? item.ipoQuantity ?? 0));
      if (dbIpoQty > 0 && !(item.ipoQuantity && item.ipoQuantity > 0)) {
        item.ipoQuantity = dbIpoQty;
      }
      const dbUnit = firstNonEmptyStr(item.unit, er.export_unit);
      if (dbUnit) item.unit = dbUnit;
    }

    const needsStageFallback = !item.stage || !String(item.stage).trim();
    const needsUnitFallback = !item.unit || !String(item.unit).trim();
    const needsIpoFallback = !(item.ipoQuantity && item.ipoQuantity > 0);
    if ((needsStageFallback || needsUnitFallback || needsIpoFallback) && !item.isCurrent) {
      const tbl = resolveExportFormTable(er?.type || item.type);
      const arr = groupedMissingFormIds.get(tbl) || [];
      arr.push(item.id);
      groupedMissingFormIds.set(tbl, arr);
    }
  }

  // Second pass: read fallback from authoritative forms_* tables & asynchronously heal summary table
  if (groupedMissingFormIds.size > 0) {
    const formFallbackById = await fetchFormExportMetadataSql(groupedMissingFormIds);
    const idsToHeal: string[] = [];
    const stagesToHeal: string[] = [];
    const subStagesToHeal: string[] = [];
    const unitsToHeal: string[] = [];
    const iposToHeal: (number | null)[] = [];

    for (const item of matchedInspections) {
      const meta = formFallbackById.get(item.id);
      if (!meta) continue;
      const er = enrichByInspId.get(item.id);
      const healedStage = firstNonEmptyStr(item.stage, meta.stage_out);
      const healedSub = firstNonEmptyStr(item.subStage, meta.sub_stage_out);
      const healedUnit = firstNonEmptyStr(item.unit, meta.dvt_out);
      const formIpoQty = Math.max(0, parseQty(meta.so_luong_ipo ?? 0));

      const changedSummary =
        (healedStage && !firstNonEmptyStr(er?.stage)) ||
        (healedSub && !firstNonEmptyStr(er?.sub_stage)) ||
        (healedUnit && !firstNonEmptyStr(er?.export_unit)) ||
        (formIpoQty > 0 && !(parseQty(er?.so_luong_ipo ?? 0) > 0));

      if (healedStage) item.stage = healedStage;
      if (healedSub) item.subStage = healedSub;
      if (healedUnit) item.unit = healedUnit;
      if (formIpoQty > 0 && !(item.ipoQuantity && item.ipoQuantity > 0)) {
        item.ipoQuantity = formIpoQty;
      }

      if (changedSummary) {
        idsToHeal.push(item.id);
        stagesToHeal.push(healedStage || '');
        subStagesToHeal.push(healedSub || '');
        unitsToHeal.push(healedUnit || '');
        iposToHeal.push(formIpoQty > 0 ? formIpoQty : null);
      }
    }

    if (idsToHeal.length > 0 && idsToHeal.length <= 600) {
      const unitSetClause = hasCacheCols
        ? `, export_unit = COALESCE(NULLIF(BTRIM(i.export_unit), ''), NULLIF(v.eu, ''), i.export_unit)`
        : '';
      query(
        `UPDATE ${SCHEMA}.inspections i
         SET stage = COALESCE(NULLIF(BTRIM(i.stage), ''), NULLIF(v.st, ''), i.stage),
             sub_stage = COALESCE(NULLIF(BTRIM(i.sub_stage), ''), NULLIF(v.sst, ''), i.sub_stage),
             so_luong_ipo = COALESCE(i.so_luong_ipo, v.ipo)${unitSetClause}
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::numeric[]) AS v(id, st, sst, eu, ipo)
         WHERE i.id = v.id`,
        [idsToHeal, stagesToHeal, subStagesToHeal, unitsToHeal, iposToHeal]
      ).catch((err) => console.warn('[Traceability] Async stage backfill warning:', err?.message || err));
    }
  }

  const ipoCatalogByNorm = new Map<string, { factoryOrderNorm: string; quantity: number; unit?: string }>();
  for (const r of ipoMasterRes.rows) {
    const qtyVal = Math.max(0, parseQty(r.Quantity_IPO));
    const unitVal = String(r.Base_Unit || '').trim() || undefined;
    const foNorm = normalizeTraceCode(r.ID_Factory_Order);
    const ipoNumNorm = normalizeTraceCode(r.IPO_Number);
    const primaryNorm = foNorm || ipoNumNorm;
    if (!primaryNorm) continue;
    for (const keyNorm of [foNorm, ipoNumNorm].filter((k) => k.length >= 3)) {
      const existing = ipoCatalogByNorm.get(keyNorm);
      if (!existing || qtyVal > existing.quantity) {
        ipoCatalogByNorm.set(keyNorm, {
          factoryOrderNorm: primaryNorm,
          quantity: qtyVal,
          unit: unitVal || existing?.unit,
        });
      }
    }
  }

  // Resolve primary IPO quantity & unit across matched context
  const distinctCatalogIpos = new Map<string, { quantity: number; unit?: string }>();
  for (const norm of directIpo.normSet) {
    const cat = ipoCatalogByNorm.get(norm);
    if (cat && cat.quantity > 0) {
      distinctCatalogIpos.set(cat.factoryOrderNorm, { quantity: cat.quantity, unit: cat.unit });
    }
  }

  for (const item of matchedInspections) {
    const foNorm = normalizeTraceCode(item.maNhaMay) || normalizeTraceCode(item.headcode);
    const catMatch = foNorm ? ipoCatalogByNorm.get(foNorm) : undefined;
    if (catMatch) {
      if (catMatch.quantity > 0) {
        item.ipoQuantity = catMatch.quantity;
        distinctCatalogIpos.set(catMatch.factoryOrderNorm, {
          quantity: catMatch.quantity,
          unit: catMatch.unit || item.unit,
        });
      }
      if (catMatch.unit) {
        item.unit = item.unit || catMatch.unit;
      }
    }

    const stageInfo = resolveTraceStageInfo(item.type, item.stage, item.subStage);
    item.stageCode = stageInfo.stageCode;
    item.stageKey = stageInfo.stageKey;
    item.stageLabel = stageInfo.stageLabel;
    item.stageOrder = stageInfo.stageOrder;
  }

  let bundleMainIpoQty = 0;
  let bundleMainUnit: string | undefined;
  if (distinctCatalogIpos.size > 0) {
    bundleMainIpoQty = roundQty(
      sumQty(Array.from(distinctCatalogIpos.values()).map((v) => v.quantity))
    );
    bundleMainUnit = Array.from(distinctCatalogIpos.values()).find((v) => v.unit)?.unit;
  } else {
    const maxItemIpo = matchedInspections.reduce(
      (max, it) => Math.max(max, Math.max(0, parseQty(it.ipoQuantity))),
      0
    );
    bundleMainIpoQty = roundQty(maxItemIpo);
    bundleMainUnit = matchedInspections.find((it) => it.unit)?.unit;
  }

  for (const item of matchedInspections) {
    if (!(item.ipoQuantity && item.ipoQuantity > 0) && bundleMainIpoQty > 0) {
      item.ipoQuantity = bundleMainIpoQty;
    }
    if (!item.unit && bundleMainUnit) {
      item.unit = bundleMainUnit;
    }
  }

  // Sort strictly ascending along production workflow: IQC/SQC -> P01..P22 -> FQC/SPR -> FSR/SITE, then by inspection date
  matchedInspections.sort((a, b) => {
    const oa = a.stageOrder ?? 9000;
    const ob = b.stageOrder ?? 9000;
    if (oa !== ob) return oa - ob;
    const da = resolveTraceDayInfo(a.date, a.createdAt)?.sortTs ?? a.createdAt ?? parseUnixSeconds(a.date) ?? 0;
    const db = resolveTraceDayInfo(b.date, b.createdAt)?.sortTs ?? b.createdAt ?? parseUnixSeconds(b.date) ?? 0;
    if (da !== db) return da - db;
    return String(a.id).localeCompare(String(b.id));
  });
  const baseBookingIds = Array.from(
    new Set(
      Array.from(groupedById.values())
        .map((e) => (e.bookingId || '').trim())
        .filter(Boolean)
    )
  );
  const baseBookingCodesLower = Array.from(
    new Set(
      Array.from(groupedById.values())
        .map((e) => (e.bookingCode || '').trim().toLowerCase())
        .filter(Boolean)
    )
  );
  const bookingSearchPoNorms = Array.from(
    new Set([...Array.from(directPo.normSet), ...Array.from(directPr.normSet), ...Array.from(directIpo.normSet)])
  ).filter((t) => t.length >= 3);

  // Parallel indexed lookups for NCRs and Subcontractor Bookings linked to the matched inspections / codes
  const [ncrsRes, bookingsRes] = await Promise.all([
    matchedInspectionIds.length > 0
      ? query(
          `SELECT n.*,
                  i.ma_ct AS ins_ma_ct,
                  i.ten_ct AS ins_ten_ct,
                  i.ten_hang_muc AS ins_ten_hang_muc,
                  i.workshop AS ins_workshop,
                  i.created_by AS ins_created_by,
                  i.po_number AS ins_po_number,
                  i.ma_nha_may AS ins_ma_nha_may
           FROM ${SCHEMA}.ncrs n
           LEFT JOIN ${SCHEMA}.inspections i ON n.inspection_id = i.id
           WHERE n.deleted_at IS NULL
             AND n.inspection_id = ANY($1)
           ORDER BY n.created_at DESC NULLS LAST
           LIMIT 150`,
          [matchedInspectionIds]
        ).catch(() => ({ rows: [] as any[] }))
      : Promise.resolve({ rows: [] as any[] }),
    baseBookingIds.length > 0 || baseBookingCodesLower.length > 0 || bookingSearchPoNorms.length > 0
      ? query(
          `SELECT id, booking_code, po_number, supplier_name, requested_date, assigned_qc_name, status, sqc_type, items_json, data
           FROM ${SCHEMA}.subcontractor_bookings
           WHERE deleted_at IS NULL
             AND (
               id = ANY($1)
               OR LOWER(booking_code) = ANY($2)
               OR EXISTS (
                 SELECT 1
                 FROM unnest(regexp_split_to_array(COALESCE(po_number, ''), E'[,;\\n/|]+')) AS tok
                 WHERE UPPER(REGEXP_REPLACE(TRIM(tok), '[^a-zA-Z0-9]', '', 'g')) = ANY($3)
               )
             )
           ORDER BY created_at DESC NULLS LAST
           LIMIT 150`,
          [
            baseBookingIds.length > 0 ? baseBookingIds : ['__NONE__'],
            baseBookingCodesLower.length > 0 ? baseBookingCodesLower : ['__none__'],
            bookingSearchPoNorms.length > 0 ? bookingSearchPoNorms : ['__NONE__'],
          ]
        ).catch(() => ({ rows: [] as any[] }))
      : Promise.resolve({ rows: [] as any[] }),
  ]);

  const matchedNcrs: TraceabilityNcrItem[] = [];
  const seenNcrIds = new Set<string>();
  for (const row of ncrsRes.rows) {
    if (!row?.id || seenNcrIds.has(row.id)) continue;
    seenNcrIds.add(row.id);
    const mapped = mapNcrRow(row);
    const inspReasons = mapped.inspection_id ? inspectionReasonMap.get(mapped.inspection_id) : undefined;
    const reasons = new Set<TraceabilityMatchReason>(inspReasons || ['IPO']);

    matchedNcrs.push({
      id: mapped.id,
      ncrNumber: mapped.ncr_number || mapped.id,
      inspectionId: mapped.inspection_id || undefined,
      defectCode: mapped.defect_code || undefined,
      severity: mapped.severity || 'MINOR',
      status: mapped.status || 'OPEN',
      title: mapped.title || undefined,
      description: mapped.description || mapped.issueDescription || undefined,
      rootCause: mapped.root_cause || mapped.rootCause || undefined,
      correctiveAction: mapped.corrective_action || mapped.solution || undefined,
      preventiveAction: mapped.preventive_action || undefined,
      responsiblePerson: isPublic ? undefined : (mapped.responsible_person || mapped.responsiblePerson || undefined),
      deadline: mapped.deadline || undefined,
      createdDate: mapped.createdDate || undefined,
      createdAt: mapped.created_at,
      maCt: mapped.ma_ct || undefined,
      tenCt: mapped.ten_ct || undefined,
      maNhaMay: row.ins_ma_nha_may || (mapped as any).ma_nha_may || undefined,
      poNumber: mapped.po_number || undefined,
      imagesBefore: Array.isArray(mapped.imagesBefore) ? mapped.imagesBefore : [],
      imagesAfter: Array.isArray(mapped.imagesAfter) ? mapped.imagesAfter : [],
      matchReasons: Array.from(reasons),
    });
  }

  const bookingIdSet = new Set(baseBookingIds);
  const bookingCodeSet = new Set(baseBookingCodesLower);
  const matchedBookings: TraceabilityBookingItem[] = [];

  for (const row of bookingsRes.rows) {
    const reasons = new Set<TraceabilityMatchReason>();
    if (
      bookingIdSet.has(row.id) ||
      (row.booking_code && bookingCodeSet.has(String(row.booking_code).trim().toLowerCase()))
    ) {
      reasons.add('BOOKING');
    }
    const rowExtra = safeJsonParse<Record<string, any>>(row.data, {});
    const rowItems = safeJsonParse<any[]>(row.items_json, []);
    const bkTokens = collectBookingAllPoTokens({
      poNumber: row.po_number,
      poNumbers: Array.isArray(rowExtra?.poNumbers) ? rowExtra.poNumbers : undefined,
      items: rowItems,
    });
    for (const tok of bkTokens) {
      const bkPoNorm = normalizeTraceCode(tok);
      if (bkPoNorm.length >= 3) {
        if (directPo.normSet.has(bkPoNorm)) reasons.add('PO');
        else if (directPr.normSet.has(bkPoNorm)) reasons.add('PR');
        else if (directIpo.normSet.has(bkPoNorm)) reasons.add('IPO');
      }
    }
    if (reasons.size === 0) continue;

    matchedBookings.push({
      id: row.id,
      bookingCode: row.booking_code,
      poNumber: row.po_number || '',
      supplierName: row.supplier_name || '',
      requestedDate: parseInt(row.requested_date || '0', 10),
      assignedQcName: isPublic ? undefined : (row.assigned_qc_name || undefined),
      status: row.status,
      sqcType: row.sqc_type || 'SQC_BTP',
      matchReasons: Array.from(reasons),
    });
  }

  // Compute per-stage IPO-capped progress (sum valid statuses [PENDING..LOCKED], exclude DRAFT/REJECTED/FAILED)
  type StageBucket = {
    stageKey: string;
    stageCode?: string;
    pNumber?: number;
    stageLabel: string;
    stageOrder: number;
    isFactoryPStage: boolean;
    items: TraceabilityInspectionItem[];
  };
  const stageBuckets = new Map<string, StageBucket>();
  for (const insp of matchedInspections) {
    const sInfo = resolveTraceStageInfo(insp.type, insp.stage, insp.subStage);
    const key = insp.stageKey || sInfo.stageKey;
    const candidateLabel =
      sInfo.pNumber !== undefined && insp.stage
        ? String(insp.stage).trim()
        : insp.stageLabel || sInfo.stageLabel;
    let bucket = stageBuckets.get(key);
    if (!bucket) {
      bucket = {
        stageKey: key,
        stageCode: insp.stageCode || sInfo.stageCode,
        pNumber: sInfo.pNumber,
        stageLabel: candidateLabel,
        stageOrder: insp.stageOrder ?? sInfo.stageOrder,
        isFactoryPStage: sInfo.isFactoryPStage,
        items: [],
      };
      stageBuckets.set(key, bucket);
    } else if (
      sInfo.pNumber !== undefined &&
      String(insp.type || '').toUpperCase() === 'PQC' &&
      !String(insp.subStage || '').trim()
    ) {
      // Prefer clean PQC stage heading (without STEP sub-stage suffix like "(Lót 1)")
      bucket.stageLabel = String(insp.stage || candidateLabel).trim();
    } else if (!bucket.stageLabel && candidateLabel) {
      bucket.stageLabel = candidateLabel;
    }
    bucket.items.push(insp);
  }

  const stageProgress: TraceabilityStageProgress[] = [];
  for (const bucket of stageBuckets.values()) {
    const statusValidItems = bucket.items.filter((it) => isTraceabilityQtyValidStatus(it.status));
    // Tại công đoạn P trong nhà máy, chỉ cộng sản lượng từ phiếu PQC (FSR/STEP vẫn giữ để tham chiếu)
    const qtyEligibleValidItems = statusValidItems.filter((it) =>
      isTraceabilityPStageQtyEligible(it.type, bucket.isFactoryPStage)
    );
    const auxiliaryValidItems = statusValidItems.filter(
      (it) => !isTraceabilityPStageQtyEligible(it.type, bucket.isFactoryPStage)
    );

    const totalCount = bucket.items.length;
    const validCount = qtyEligibleValidItems.length;
    const auxiliaryCount = auxiliaryValidItems.length;
    const fsrCount = auxiliaryValidItems.filter(
      (it) => String(it.type || '').toUpperCase() === 'FSR'
    ).length;
    const stepCount = auxiliaryValidItems.filter(
      (it) => String(it.type || '').toUpperCase() === 'STEP'
    ).length;
    const excludedCount = bucket.items.filter((it) => !isTraceabilityQtyValidStatus(it.status)).length;

    // Group eligible valid items by IPO key inside this stage so multi-IPO chains cap per IPO
    const byIpo = new Map<string, TraceabilityInspectionItem[]>();
    for (const it of qtyEligibleValidItems) {
      const ipoKey =
        normalizeTraceCode(it.maNhaMay) || normalizeTraceCode(it.headcode) || '__DEFAULT_IPO__';
      const arr = byIpo.get(ipoKey);
      if (arr) arr.push(it);
      else byIpo.set(ipoKey, [it]);
    }

    let rawCheckedSum = 0;
    let rawPassedSum = 0;
    let cappedCheckedSum = 0;
    let cappedPassedSum = 0;
    let stageIpoSum = 0;

    if (byIpo.size > 0) {
      for (const subItems of byIpo.values()) {
        const subRawChecked = sumQty(subItems.map((x) => Math.max(0, parseQty(x.inspectedQuantity))));
        const subRawPassed = sumQty(subItems.map((x) => Math.max(0, parseQty(x.passedQuantity))));
        const subIpo = Math.max(
          0,
          parseQty(subItems.find((x) => (x.ipoQuantity ?? 0) > 0)?.ipoQuantity ?? bundleMainIpoQty)
        );
        const subCappedChecked = subIpo > 0 ? Math.min(subRawChecked, subIpo) : subRawChecked;
        const subCappedPassed =
          subIpo > 0
            ? Math.min(subRawPassed, subIpo, subCappedChecked)
            : Math.min(subRawPassed, subCappedChecked);

        rawCheckedSum = roundQty(rawCheckedSum + subRawChecked);
        rawPassedSum = roundQty(rawPassedSum + subRawPassed);
        cappedCheckedSum = roundQty(cappedCheckedSum + subCappedChecked);
        cappedPassedSum = roundQty(cappedPassedSum + subCappedPassed);
        stageIpoSum = roundQty(stageIpoSum + subIpo);
      }
    } else {
      stageIpoSum = bundleMainIpoQty;
    }

    const stageUnit =
      bucket.items.find((it) => it.unit)?.unit || bundleMainUnit || undefined;
    const isCapped =
      (stageIpoSum > 0 &&
        (isQtyGreater(rawCheckedSum, stageIpoSum) || isQtyGreater(rawPassedSum, stageIpoSum))) ||
      isQtyGreater(rawPassedSum, cappedCheckedSum);

    // Date range from valid (non-DRAFT / non-REJECTED) tickets in this stage
    let firstDayKey: string | undefined;
    let lastDayKey: string | undefined;
    let firstDate: string | undefined;
    let lastDate: string | undefined;
    for (const it of statusValidItems) {
      const dInfo = resolveTraceDayInfo(it.date, it.createdAt);
      if (!dInfo) continue;
      if (!firstDayKey || dInfo.dayKey < firstDayKey) {
        firstDayKey = dInfo.dayKey;
        firstDate = dInfo.displayDate;
      }
      if (!lastDayKey || dInfo.dayKey > lastDayKey) {
        lastDayKey = dInfo.dayKey;
        lastDate = dInfo.displayDate;
      }
    }

    stageProgress.push({
      stageKey: bucket.stageKey,
      stageCode: bucket.stageCode,
      pNumber: bucket.pNumber,
      stageLabel: bucket.stageLabel,
      stageOrder: bucket.stageOrder,
      isFactoryPStage: bucket.isFactoryPStage,
      totalCount,
      validCount,
      excludedCount,
      auxiliaryCount,
      fsrCount,
      stepCount,
      ipoQuantity: stageIpoSum,
      unit: stageUnit,
      rawCheckedQuantity: rawCheckedSum,
      rawPassedQuantity: rawPassedSum,
      checkedQuantity: cappedCheckedSum,
      passedQuantity: cappedPassedSum,
      isCapped,
      firstDate,
      lastDate,
      firstDayKey,
      lastDayKey,
    });
  }

  stageProgress.sort((a, b) => {
    if (a.stageOrder !== b.stageOrder) return a.stageOrder - b.stageOrder;
    return a.stageLabel.localeCompare(b.stageLabel, 'vi');
  });

  const stageSequenceWarnings: TraceabilityStageSequenceWarning[] =
    detectStageSequenceWarnings(stageProgress);
  if (stageSequenceWarnings.length > 0) {
    const flaggedKeys = new Set<string>();
    for (const w of stageSequenceWarnings) {
      flaggedKeys.add(w.prevStageKey);
      flaggedKeys.add(w.nextStageKey);
    }
    for (const sp of stageProgress) {
      if (flaggedKeys.has(sp.stageKey)) {
        sp.hasSequenceWarning = true;
      }
    }
  }

  // Select representative factory-end stage for overall summary: P22 first, else highest Pxx with PQC validCount > 0, else highest valid non-P stage
  const validStageProgress = stageProgress.filter((s) => s.validCount > 0);
  const p22Stage = validStageProgress.find((s) => s.stageCode === 'P22' || s.pNumber === 22);
  const highestPStage = validStageProgress
    .filter((s) => s.isFactoryPStage && typeof s.pNumber === 'number')
    .sort((a, b) => (b.pNumber || 0) - (a.pNumber || 0))[0];
  const repStage =
    p22Stage || highestPStage || validStageProgress[validStageProgress.length - 1];

  const summaryIpoQty = repStage?.ipoQuantity || bundleMainIpoQty || 0;
  const summaryUnit = repStage?.unit || bundleMainUnit || undefined;

  // Compute summary metrics
  let passedInspections = 0;
  let failedInspections = 0;
  let pendingInspections = 0;
  for (const insp of matchedInspections) {
    const st = String(insp.status || '').toUpperCase();
    if (['APPROVED', 'COMPLETED', 'VERIFIED', 'PASSED', 'PASS', 'LOCKED'].includes(st)) {
      passedInspections++;
    } else if (['REJECTED', 'FLAGGED', 'FAILED', 'REJECT'].includes(st)) {
      failedInspections++;
    } else {
      pendingInspections++;
    }
  }

  let openNcrs = 0;
  let closedNcrs = 0;
  for (const n of matchedNcrs) {
    const st = String(n.status || '').toUpperCase();
    if (st === 'CLOSED' || st === 'VERIFIED') closedNcrs++;
    else openNcrs++;
  }

  return {
    queryContext: {
      inspectionId: baseInsp?.id,
      ipoTerms: contextIpoTerms,
      poTerms: contextPoTerms,
      prTerms: contextPrTerms,
      erpLinkedIpoTerms: [],
      erpLinkedPoTerms: [],
      erpLinkedPrTerms: [],
    },
    summary: {
      totalInspections: matchedInspections.length,
      passedInspections,
      failedInspections,
      pendingInspections,
      totalNcrs: matchedNcrs.length,
      openNcrs,
      closedNcrs,
      totalBookings: matchedBookings.length,
      ipoQuantity: summaryIpoQty,
      unit: summaryUnit,
      totalCheckedQuantity: repStage ? repStage.checkedQuantity : 0,
      totalPassedQuantity: repStage ? repStage.passedQuantity : 0,
      rawTotalCheckedQuantity: repStage ? repStage.rawCheckedQuantity : 0,
      rawTotalPassedQuantity: repStage ? repStage.rawPassedQuantity : 0,
      isSummaryCapped: Boolean(repStage?.isCapped),
      summaryStageKey: repStage?.stageKey,
      summaryStageLabel: repStage?.stageLabel,
    },
    stageProgress,
    stageSequenceWarnings,
    inspections: matchedInspections,
    ncrs: matchedNcrs,
    bookings: matchedBookings,
    isPublic,
  };
}

export async function getSubcontractorInspections(): Promise<{ inspections: SubcontractorInspection[] }> {
  const res = await query(`
    SELECT id, booking_id, booking_code, inspection_result, defect_summary, created_at
    FROM ${SCHEMA}.subcontractor_inspections
    ORDER BY created_at DESC
  `);
  const inspections = res.rows.map((r: any): SubcontractorInspection => ({
    id: r.id,
    bookingId: r.booking_id,
    bookingCode: r.booking_code,
    inspectionResult: r.inspection_result,
    notes: r.defect_summary || '',
    createdAt: parseInt(r.created_at || '0')
  }));
  return { inspections };
}

export async function getSubcontractorReinspectionCosts(): Promise<{ costs: SubcontractorReinspectionCost[] }> {
  const res = await query(`
    SELECT id, booking_id, subcontractor_name, total_penalty_cost, reason_code, status, created_at
    FROM ${SCHEMA}.subcontractor_reinspection_costs
    ORDER BY created_at DESC
  `).catch(async () =>
    query(`
      SELECT id, booking_id, subcontractor_name, total_penalty_cost, status, created_at
      FROM ${SCHEMA}.subcontractor_reinspection_costs
      ORDER BY created_at DESC
    `)
  );
  const costs = res.rows.map((r: any): SubcontractorReinspectionCost => ({
    id: r.id,
    bookingId: r.booking_id,
    supplierName: r.subcontractor_name,
    amount: parseFloat(r.total_penalty_cost || '0'),
    reason: r.reason_code || '',
    status: r.status,
    createdAt: parseInt(r.created_at || '0')
  }));
  return { costs };
}

// --- SUPPLIER MANAGEMENT (bảng suppliers) ---
const SUPPLIER_NORM_NAME_SQL = `LOWER(TRIM(REGEXP_REPLACE(COALESCE("name", ''), '[[:space:]]+', ' ', 'g')))`;

export function normalizeSupplierName(name?: string | null): string {
  return String(name ?? '').trim().replace(/\s+/g, ' ');
}

export function normalizeSupplierKey(name?: string | null): string {
  return normalizeSupplierName(name).toLowerCase();
}

function mapSupplierRow(row: any): Supplier {
  return {
    id: row.id,
    code: row.code || '',
    name: row.name || '',
    address: row.address || '',
    contact_person: row.contact_person || '',
    phone: row.phone || '',
    email: row.email || '',
    category: row.category || 'Gia công ngoài',
    status: row.status || 'ACTIVE',
    version: row.version !== undefined && row.version !== null ? Number(row.version) : 1,
    updated_at: row.updated_at ? parseInt(row.updated_at, 10) : undefined
  };
}

export async function findSupplierByNameOrCode(nameOrCode: string): Promise<Supplier | null> {
  const clean = normalizeSupplierName(nameOrCode);
  if (!clean) return null;
  const cleanKey = clean.toLowerCase();
  const searchPattern = `%${clean}%`;

  const res = await query(`
    SELECT id, code, name, address, contact_person, phone, email, category, status, version, updated_at
    FROM ${SCHEMA}.suppliers
    WHERE deleted_at IS NULL
      AND (
        ${SUPPLIER_NORM_NAME_SQL} = $1
        OR LOWER(TRIM(COALESCE(code, ''))) = $1
        OR REGEXP_REPLACE(COALESCE(name, ''), '[[:space:]]+', ' ', 'g') ILIKE $2
      )
    ORDER BY
      CASE
        WHEN ${SUPPLIER_NORM_NAME_SQL} = $1 THEN 1
        WHEN LOWER(TRIM(COALESCE(code, ''))) = $1 THEN 2
        ELSE 3
      END,
      updated_at DESC NULLS LAST
    LIMIT 1
  `, [cleanKey, searchPattern]);

  if (res.rows.length === 0) return null;
  return mapSupplierRow(res.rows[0]);
}

export async function getSuppliers(
  search: string = '',
  limit: number = 200,
  page: number = 1,
  sortBy: string = 'name'
): Promise<{ items: Supplier[], total: number }> {
  const safeLimit = Math.min(Math.max(Number(limit) || 200, 1), 10000);
  const safePage = Math.max(Number(page) || 1, 1);
  const offset = (safePage - 1) * safeLimit;

  const whereParts: string[] = ['deleted_at IS NULL'];
  const params: any[] = [];
  let idx = 1;

  if (search && search.trim()) {
    const cleanSearch = normalizeSupplierName(search);
    whereParts.push(`(REGEXP_REPLACE(COALESCE(name, ''), '[[:space:]]+', ' ', 'g') ILIKE $${idx} OR code ILIKE $${idx} OR contact_person ILIKE $${idx} OR phone ILIKE $${idx} OR category ILIKE $${idx})`);
    params.push(`%${cleanSearch}%`);
    idx++;
  }

  const whereSql = whereParts.join(' AND ');
  const countRes = await query(
    `SELECT COUNT(*)::int AS total FROM ${SCHEMA}.suppliers WHERE ${whereSql}`,
    params
  );
  const total = Number(countRes.rows[0]?.total || 0);

  const orderSql =
    sortBy === 'updated_at'
      ? 'ORDER BY updated_at DESC NULLS LAST, name ASC'
      : 'ORDER BY name ASC';

  const listSql = `
    SELECT id, code, name, address, contact_person, phone, email, category, status, version, updated_at
    FROM ${SCHEMA}.suppliers
    WHERE ${whereSql}
    ${orderSql}
    LIMIT $${idx++} OFFSET $${idx++}
  `;

  const res = await query(listSql, [...params, safeLimit, offset]);
  const items = res.rows.map(mapSupplierRow);

  return { items, total };
}

export interface UpsertSupplierOptions {
  preferExistingIfNewer?: boolean;
  sourceUpdatedAt?: number;
}

export async function upsertSupplier(
  data: {
    id?: string;
    code?: string;
    name: string;
    address?: string;
    contact_person?: string;
    phone?: string;
    email?: string;
    category?: string;
    status?: string;
    version?: number;
  },
  actorId?: string | null,
  options?: UpsertSupplierOptions
): Promise<Supplier> {
  const cleanName = normalizeSupplierName(data.name);
  if (!cleanName) {
    throw new Error('Tên nhà cung cấp không được để trống');
  }
  const normKey = cleanName.toLowerCase();

  data = stripTransientMediaUrlParams(data);

  const pool = await getPool();
  const client = await pool.connect();
  let committed = false;
  let auditEntry: {
    action: 'CREATE_SUPPLIER' | 'UPDATE_SUPPLIER';
    entityId: string;
    oldValue?: any;
    newValue: any;
  } | null = null;
  let resultSupplier: Supplier;

  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`supplier:${normKey}`]);

    const byNameRes = await client.query(
      `SELECT id, code, name, address, contact_person, phone, email, category, status, version, updated_at
       FROM ${SCHEMA}.suppliers
       WHERE deleted_at IS NULL
         AND ${SUPPLIER_NORM_NAME_SQL} = $1
       ORDER BY COALESCE(updated_at, 0) DESC, id DESC
       LIMIT 1`,
      [normKey]
    );
    const existingByName = byNameRes.rows[0] || null;

    const cleanId = String(data.id || '').trim();
    let existingById: any = null;
    if (cleanId) {
      const byIdRes = await client.query(
        `SELECT id, code, name, address, contact_person, phone, email, category, status, version, updated_at
         FROM ${SCHEMA}.suppliers
         WHERE deleted_at IS NULL
           AND id = $1
         LIMIT 1`,
        [cleanId]
      );
      existingById = byIdRes.rows[0] || null;
    }

    if (existingById && existingByName && existingById.id !== existingByName.id) {
      throw Object.assign(
        new Error(`Tên nhà cung cấp "${cleanName}" đã tồn tại ở hồ sơ #${existingByName.code || existingByName.id}.`),
        { statusCode: 409 }
      );
    }

    const existing = existingById || existingByName || null;
    const isExplicitIdEdit = Boolean(existingById);

    assertNoNewBase64DataUri(data, existing, 'Nhà cung cấp');

    const nowTs = Math.floor(Date.now() / 1000);

    if (existing) {
      if (
        isExplicitIdEdit &&
        data.version !== undefined &&
        existing.version !== undefined &&
        Number(data.version) !== Number(existing.version)
      ) {
        throw Object.assign(
          new Error('Thông tin nhà cung cấp đã được người khác cập nhật trước đó. Vui lòng tải lại.'),
          { statusCode: 409 }
        );
      }

      const existingUpdatedAt = Number(existing.updated_at || 0);
      const sourceUpdatedAt = Number(options?.sourceUpdatedAt || 0);
      const canOverwriteNonEmpty = !options?.preferExistingIfNewer || sourceUpdatedAt > existingUpdatedAt;

      const mergeField = (incoming: any, current: any, fallback = ''): string => {
        const curStr = String(current ?? '').trim();
        if (incoming === undefined || incoming === null) {
          return curStr || fallback;
        }
        const incStr = String(incoming).trim();
        if (isExplicitIdEdit) {
          return incStr || (fallback && !curStr ? fallback : '');
        }
        if (!incStr) {
          return curStr || fallback;
        }
        if (!curStr) {
          return incStr;
        }
        return canOverwriteNonEmpty ? incStr : curStr;
      };

      const existingCleanName = normalizeSupplierName(existing.name);
      const nextName = isExplicitIdEdit
        ? cleanName
        : existingCleanName || cleanName;
      const incomingCode = String(data.code ?? '').trim().toUpperCase();
      const existingCode = String(existing.code ?? '').trim();
      const nextCode = isExplicitIdEdit && incomingCode
        ? incomingCode
        : existingCode || incomingCode;

      const nextAddress = mergeField(data.address, existing.address, '');
      const nextContact = mergeField(data.contact_person, existing.contact_person, '');
      const nextPhone = mergeField(data.phone, existing.phone, '');
      const nextEmail = mergeField(data.email, existing.email, '');
      const nextCategory = mergeField(data.category, existing.category, 'Gia công ngoài') || 'Gia công ngoài';
      const nextStatus = mergeField(data.status, existing.status, 'ACTIVE') || 'ACTIVE';

      const hasChanges =
        nextName !== String(existing.name ?? '') ||
        nextCode !== String(existing.code ?? '') ||
        nextAddress !== String(existing.address ?? '') ||
        nextContact !== String(existing.contact_person ?? '') ||
        nextPhone !== String(existing.phone ?? '') ||
        nextEmail !== String(existing.email ?? '') ||
        nextCategory !== String(existing.category ?? '') ||
        nextStatus !== String(existing.status ?? '');

      if (!hasChanges) {
        await client.query('COMMIT');
        committed = true;
        return mapSupplierRow(existing);
      }

      const updateRes = await client.query(
        `UPDATE ${SCHEMA}.suppliers
         SET
           code = $1,
           name = $2,
           address = $3,
           contact_person = $4,
           phone = $5,
           email = $6,
           category = $7,
           status = $8,
           version = COALESCE(version, 1) + 1,
           updated_at = $9
         WHERE id = $10
         RETURNING *`,
        [
          nextCode,
          nextName,
          nextAddress,
          nextContact,
          nextPhone,
          nextEmail,
          nextCategory,
          nextStatus,
          nowTs,
          existing.id,
        ]
      );

      const updatedRow = updateRes.rows[0];
      await client.query('COMMIT');
      committed = true;
      resultSupplier = mapSupplierRow(updatedRow);
      auditEntry = {
        action: 'UPDATE_SUPPLIER',
        entityId: existing.id,
        oldValue: existing,
        newValue: updatedRow,
      };
    } else {
      const newId = cleanId || crypto.randomUUID();
      const rawCode = String(data.code ?? '').trim().toUpperCase();
      const autoCode = () => `NCC-${Date.now().toString().slice(-4)}${Math.floor(10 + Math.random() * 89)}`;
      let newCode = rawCode || autoCode();

      let insertedRow: any = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const insertRes = await client.query(
            `INSERT INTO ${SCHEMA}.suppliers (
               id, code, name, address, contact_person, phone, email, category, status, updated_at, version
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1)
             RETURNING *`,
            [
              newId,
              newCode,
              cleanName,
              String(data.address ?? '').trim(),
              String(data.contact_person ?? '').trim(),
              String(data.phone ?? '').trim(),
              String(data.email ?? '').trim(),
              String(data.category ?? '').trim() || 'Gia công ngoài',
              String(data.status ?? '').trim() || 'ACTIVE',
              nowTs,
            ]
          );
          insertedRow = insertRes.rows[0];
          break;
        } catch (insertErr: any) {
          if (insertErr?.code === '23505') {
            const constraintName = String(insertErr?.constraint || '');
            if (!rawCode && constraintName.includes('code') && attempt === 0) {
              newCode = autoCode();
              continue;
            }
            if (constraintName.includes('code')) {
              throw Object.assign(
                new Error(`Mã nhà cung cấp "${newCode}" đã tồn tại trong hệ thống.`),
                { statusCode: 409 }
              );
            }
            throw Object.assign(
              new Error(`Nhà cung cấp "${cleanName}" đã tồn tại trong hệ thống.`),
              { statusCode: 409 }
            );
          }
          throw insertErr;
        }
      }

      await client.query('COMMIT');
      committed = true;
      resultSupplier = mapSupplierRow(insertedRow);
      auditEntry = {
        action: 'CREATE_SUPPLIER',
        entityId: insertedRow.id,
        newValue: insertedRow,
      };
    }
  } catch (err) {
    if (!committed) {
      await client.query('ROLLBACK').catch(() => {});
    }
    throw err;
  } finally {
    client.release();
  }

  if (auditEntry) {
    await writeAuditLog({
      userId: actorId || null,
      action: auditEntry.action,
      entityType: 'supplier',
      entityId: auditEntry.entityId,
      oldValue: auditEntry.oldValue,
      newValue: auditEntry.newValue,
    });
  }

  return resultSupplier;
}

// --- PO / PR & MATERIAL AUTO-LOOKUP (Read-only tables: material & ipo) ---

export async function lookupPoMaterials(
  queryStr: string,
  options?: { exact?: boolean }
) {
  if (!queryStr || queryStr.trim().length === 0) {
    return { items: [] };
  }
  const rawSegments = queryStr
    .split(/[,;\n|]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const clean = rawSegments.length > 1 ? rawSegments[rawSegments.length - 1] : queryStr.trim();
  if (!clean) return { items: [] };

  const cleanLower = clean.toLowerCase();
  const searchPattern = `%${clean}%`;
  const prefixPattern = `${clean}%`;
  const isExactOnly = Boolean(options?.exact);

  const resolveMatchedCode = (
    candidates: Array<[string, any]>
  ): { poNumber: string; matchedBy: string } => {
    const normalized = candidates
      .map(([k, v]) => [k, String(v ?? '').trim()] as [string, string])
      .filter(([, v]) => v.length > 0);
    const exactMatch = normalized.find(([, v]) => v.toLowerCase() === cleanLower);
    if (exactMatch) return { poNumber: exactMatch[1], matchedBy: exactMatch[0] };
    const partialMatch = normalized.find(([, v]) => v.toLowerCase().includes(cleanLower));
    if (partialMatch) return { poNumber: partialMatch[1], matchedBy: partialMatch[0] };
    if (normalized.length > 0) return { poNumber: normalized[0][1], matchedBy: normalized[0][0] };
    return { poNumber: '', matchedBy: '' };
  };

  let matItems: any[] = [];
  try {
    const matSql = isExactOnly
      ? `
        SELECT
          m."purchaseDocument",
          m."order",
          m."supplierName",
          m."material",
          m."shortText",
          m."orderQuantity",
          m."orderUnit",
          m."projectName",
          m."projectDefine",
          m."Factory_Order",
          m."Ma_Tender",
          m."item",
          m."materialGroupDesc",
          COALESCE(NULLIF(TRIM(s."address"), ''), NULLIF(TRIM(m."street"), ''), '') as "supplierAddress",
          COALESCE(s."contact_person", '') as "supplierContactPerson",
          COALESCE(s."phone", '') as "supplierPhone"
        FROM ${SCHEMA}.material m
        LEFT JOIN ${SCHEMA}.suppliers s
          ON LOWER(TRIM(REGEXP_REPLACE(COALESCE(m."supplierName", ''), '[[:space:]]+', ' ', 'g'))) = ${SUPPLIER_NORM_NAME_SQL.replace('"name"', 's."name"')}
          AND s.deleted_at IS NULL
        WHERE LOWER(TRIM(COALESCE(m."purchaseDocument"::text, ''))) = $1
           OR LOWER(TRIM(COALESCE(m."order"::text, ''))) = $1
           OR LOWER(TRIM(COALESCE(m."Factory_Order"::text, ''))) = $1
           OR LOWER(TRIM(COALESCE(m."Ma_Tender"::text, ''))) = $1
           OR LOWER(TRIM(COALESCE(m."projectDefine"::text, ''))) = $1
           OR LOWER(TRIM(COALESCE(m."material"::text, ''))) = $1
        ORDER BY
          CASE
            WHEN LOWER(TRIM(COALESCE(m."purchaseDocument"::text, ''))) = $1 THEN 0
            WHEN LOWER(TRIM(COALESCE(m."order"::text, ''))) = $1 THEN 1
            WHEN LOWER(TRIM(COALESCE(m."Factory_Order"::text, ''))) = $1 THEN 2
            WHEN LOWER(TRIM(COALESCE(m."Ma_Tender"::text, ''))) = $1 THEN 3
            WHEN LOWER(TRIM(COALESCE(m."projectDefine"::text, ''))) = $1 THEN 4
            ELSE 5
          END ASC,
          m."item" ASC NULLS LAST,
          m."createdAt" DESC NULLS LAST
        LIMIT 100
      `
      : `
        SELECT
          m."purchaseDocument",
          m."order",
          m."supplierName",
          m."material",
          m."shortText",
          m."orderQuantity",
          m."orderUnit",
          m."projectName",
          m."projectDefine",
          m."Factory_Order",
          m."Ma_Tender",
          m."item",
          m."materialGroupDesc",
          COALESCE(NULLIF(TRIM(s."address"), ''), NULLIF(TRIM(m."street"), ''), '') as "supplierAddress",
          COALESCE(s."contact_person", '') as "supplierContactPerson",
          COALESCE(s."phone", '') as "supplierPhone"
        FROM ${SCHEMA}.material m
        LEFT JOIN ${SCHEMA}.suppliers s
          ON LOWER(TRIM(REGEXP_REPLACE(COALESCE(m."supplierName", ''), '[[:space:]]+', ' ', 'g'))) = ${SUPPLIER_NORM_NAME_SQL.replace('"name"', 's."name"')}
          AND s.deleted_at IS NULL
        WHERE COALESCE(m."purchaseDocument"::text, '') ILIKE $1
           OR COALESCE(m."order"::text, '') ILIKE $1
           OR COALESCE(m."material"::text, '') ILIKE $1
           OR COALESCE(m."shortText"::text, '') ILIKE $1
           OR COALESCE(m."supplierName"::text, '') ILIKE $1
           OR COALESCE(m."projectName"::text, '') ILIKE $1
           OR COALESCE(m."projectDefine"::text, '') ILIKE $1
           OR COALESCE(m."Factory_Order"::text, '') ILIKE $1
           OR COALESCE(m."Ma_Tender"::text, '') ILIKE $1
        ORDER BY
          CASE
            WHEN LOWER(TRIM(COALESCE(m."purchaseDocument"::text, ''))) = $2 THEN 0
            WHEN LOWER(TRIM(COALESCE(m."order"::text, ''))) = $2 THEN 1
            WHEN LOWER(TRIM(COALESCE(m."Factory_Order"::text, ''))) = $2 THEN 2
            WHEN LOWER(TRIM(COALESCE(m."Ma_Tender"::text, ''))) = $2 THEN 3
            WHEN LOWER(TRIM(COALESCE(m."projectDefine"::text, ''))) = $2 THEN 4
            WHEN COALESCE(m."purchaseDocument"::text, '') ILIKE $3 THEN 5
            WHEN COALESCE(m."order"::text, '') ILIKE $3 THEN 6
            WHEN COALESCE(m."Factory_Order"::text, '') ILIKE $3 THEN 7
            ELSE 8
          END ASC,
          m."item" ASC NULLS LAST,
          m."createdAt" DESC NULLS LAST
        LIMIT 50
      `;

    const matParams = isExactOnly ? [cleanLower] : [searchPattern, cleanLower, prefixPattern];
    const matRes = await query(matSql, matParams);

    matItems = matRes.rows.map((r: any) => {
      const resolved = resolveMatchedCode([
        ['purchaseDocument', r.purchaseDocument],
        ['order', r.order],
        ['Factory_Order', r.Factory_Order],
        ['Ma_Tender', r.Ma_Tender],
        ['projectDefine', r.projectDefine],
        ['material', r.material],
      ]);
      const parsedQty = parseFloat(r.orderQuantity);
      const quantity = Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1;
      const itemCode = String(r.material || '').trim();
      const shortText = String(r.shortText || '').trim();
      return {
        poNumber: resolved.poNumber,
        matchedBy: resolved.matchedBy,
        purchaseDocument: String(r.purchaseDocument || '').trim(),
        orderNumber: String(r.order || '').trim(),
        lineItemNo: String(r.item || '').trim(),
        supplierName: String(r.supplierName || '').trim(),
        projectName: String(r.projectName || r.projectDefine || '').trim(),
        itemCode,
        itemName: shortText || itemCode,
        quantity,
        unit: String(r.orderUnit || '').trim() || 'Bộ',
        specifications: shortText || String(r.materialGroupDesc || '').trim(),
        supplierAddress: String(r.supplierAddress || '').trim(),
        supplierContactPerson: String(r.supplierContactPerson || '').trim(),
        supplierPhone: String(r.supplierPhone || '').trim(),
        source: 'material'
      };
    });
  } catch (e) {
    console.warn("lookupPoMaterials material query warning:", e);
  }

  let ipoItems: any[] = [];
  try {
    const ipoSql = isExactOnly
      ? `
        SELECT
          "ID_Factory_Order",
          "IPO_Number",
          "salesOrder",
          "Ma_Tender",
          "ID_Material",
          "ID_Project",
          "pmOrderID",
          "Project_name",
          "Material_description",
          "Quantity_IPO",
          "Quantity",
          "Base_Unit",
          "IPO_Line",
          "lineNumber"
        FROM ${SCHEMA}.ipo
        WHERE LOWER(TRIM(COALESCE("IPO_Number"::text, ''))) = $1
           OR LOWER(TRIM(COALESCE("ID_Factory_Order"::text, ''))) = $1
           OR LOWER(TRIM(COALESCE("salesOrder"::text, ''))) = $1
           OR LOWER(TRIM(COALESCE("Ma_Tender"::text, ''))) = $1
           OR LOWER(TRIM(COALESCE("ID_Project"::text, ''))) = $1
           OR LOWER(TRIM(COALESCE("pmOrderID"::text, ''))) = $1
           OR LOWER(TRIM(COALESCE("ID_Material"::text, ''))) = $1
        ORDER BY
          CASE
            WHEN LOWER(TRIM(COALESCE("IPO_Number"::text, ''))) = $1 THEN 0
            WHEN LOWER(TRIM(COALESCE("ID_Factory_Order"::text, ''))) = $1 THEN 1
            WHEN LOWER(TRIM(COALESCE("salesOrder"::text, ''))) = $1 THEN 2
            WHEN LOWER(TRIM(COALESCE("Ma_Tender"::text, ''))) = $1 THEN 3
            WHEN LOWER(TRIM(COALESCE("ID_Project"::text, ''))) = $1 THEN 4
            ELSE 5
          END ASC,
          "IPO_Line" ASC NULLS LAST,
          "lineNumber" ASC NULLS LAST
        LIMIT 100
      `
      : `
        SELECT
          "ID_Factory_Order",
          "IPO_Number",
          "salesOrder",
          "Ma_Tender",
          "ID_Material",
          "ID_Project",
          "pmOrderID",
          "Project_name",
          "Material_description",
          "Quantity_IPO",
          "Quantity",
          "Base_Unit",
          "IPO_Line",
          "lineNumber"
        FROM ${SCHEMA}.ipo
        WHERE COALESCE("IPO_Number"::text, '') ILIKE $1
           OR COALESCE("ID_Factory_Order"::text, '') ILIKE $1
           OR COALESCE("salesOrder"::text, '') ILIKE $1
           OR COALESCE("Ma_Tender"::text, '') ILIKE $1
           OR COALESCE("ID_Material"::text, '') ILIKE $1
           OR COALESCE("ID_Project"::text, '') ILIKE $1
           OR COALESCE("pmOrderID"::text, '') ILIKE $1
           OR COALESCE("Project_name"::text, '') ILIKE $1
           OR COALESCE("Material_description"::text, '') ILIKE $1
        ORDER BY
          CASE
            WHEN LOWER(TRIM(COALESCE("IPO_Number"::text, ''))) = $2 THEN 0
            WHEN LOWER(TRIM(COALESCE("ID_Factory_Order"::text, ''))) = $2 THEN 1
            WHEN LOWER(TRIM(COALESCE("salesOrder"::text, ''))) = $2 THEN 2
            WHEN LOWER(TRIM(COALESCE("Ma_Tender"::text, ''))) = $2 THEN 3
            WHEN COALESCE("IPO_Number"::text, '') ILIKE $3 THEN 4
            WHEN COALESCE("ID_Factory_Order"::text, '') ILIKE $3 THEN 5
            ELSE 6
          END ASC,
          "IPO_Line" ASC NULLS LAST,
          "lineNumber" ASC NULLS LAST
        LIMIT 30
      `;

    const ipoParams = isExactOnly ? [cleanLower] : [searchPattern, cleanLower, prefixPattern];
    const ipoRes = await query(ipoSql, ipoParams);

    const seenIpo = new Set<string>();
    for (const r of ipoRes.rows) {
      const resolved = resolveMatchedCode([
        ['IPO_Number', r.IPO_Number],
        ['ID_Factory_Order', r.ID_Factory_Order],
        ['salesOrder', r.salesOrder],
        ['Ma_Tender', r.Ma_Tender],
        ['ID_Project', r.ID_Project],
        ['pmOrderID', r.pmOrderID],
        ['ID_Material', r.ID_Material],
      ]);
      const qIpo = parseFloat(r.Quantity_IPO);
      const qAlt = parseFloat(r.Quantity);
      const quantity = Number.isFinite(qIpo) && qIpo > 0
        ? qIpo
        : (Number.isFinite(qAlt) && qAlt > 0 ? qAlt : 1);
      const itemCode = String(r.ID_Material || r.Ma_Tender || '').trim();
      const itemName = String(r.Material_description || itemCode || r.Project_name || '').trim();
      const unit = String(r.Base_Unit || '').trim() || 'Bộ';
      const dedupKey = `${resolved.poNumber.toLowerCase()}|${itemCode.toLowerCase()}|${itemName.toLowerCase()}|${unit.toLowerCase()}|${quantity}`;
      if (seenIpo.has(dedupKey)) continue;
      seenIpo.add(dedupKey);

      ipoItems.push({
        poNumber: resolved.poNumber,
        matchedBy: resolved.matchedBy,
        ipoNumber: String(r.IPO_Number || '').trim(),
        factoryOrder: String(r.ID_Factory_Order || '').trim(),
        lineItemNo: String(r.IPO_Line || r.lineNumber || '').trim(),
        supplierName: '',
        projectName: String(r.Project_name || r.ID_Project || '').trim(),
        itemCode,
        itemName,
        quantity,
        unit,
        specifications: String(r.Material_description || '').trim(),
        supplierAddress: '',
        supplierContactPerson: '',
        supplierPhone: '',
        source: 'ipo'
      });
    }
  } catch (e) {
    console.warn("lookupPoMaterials ipo query warning:", e);
  }

  return { items: [...matItems, ...ipoItems] };
}

// --- CREATE & DELETE SUBCONTRACTOR BOOKING ---

export async function createSubcontractorBooking(data: any, actorId?: string | null): Promise<SubcontractorBooking> {
  data = stripTransientMediaUrlParams(data);
  assertNoNewBase64DataUri(data, null, 'Lịch nghiệm thu GCN');
  const nowTs = Math.floor(Date.now() / 1000);
  const id = data.id || crypto.randomUUID();

  const now = new Date();
  const dateStr = now.toISOString().slice(2, 10).replace(/-/g, '');
  const randCode = Math.floor(1000 + Math.random() * 9000);
  const bookingCode = data.bookingCode || `BK-${dateStr}-${randCode}`;

  const { sanitizedItems, poTokens, normalizedPoNumber } = sanitizeBookingItemsAndPo(
    data.items,
    data.poNumber,
    data.poNumbers
  );
  const sanitizedWarnings = sanitizeSupplierMismatchWarnings(data.supplierMismatchWarnings);
  const itemsJson = JSON.stringify(sanitizedItems);
  const documentsJson = typeof data.documents === 'string' ? data.documents : JSON.stringify(data.documents || {});
  const extraData = JSON.stringify({
    requesterName: data.requesterName || 'Chuyên viên Mua hàng',
    sqcType: data.sqcType || 'SQC_BTP',
    commodityLine: data.commodityLine || '',
    isUrgent: !!data.isUrgent,
    poNumbers: poTokens,
    ...(sanitizedWarnings ? { supplierMismatchWarnings: sanitizedWarnings } : {}),
  });

  const reqDate = typeof data.requestedDate === 'number' 
    ? data.requestedDate 
    : data.requestedDate 
      ? Math.floor(new Date(data.requestedDate).getTime() / 1000) 
      : nowTs;

  const insertSql = `
    INSERT INTO ${SCHEMA}.subcontractor_bookings (
      id, booking_code, po_id, po_number, supplier_id, supplier_name,
      requester_id, requester_name, location_address, contact_person, contact_phone,
      requested_date, assigned_qc_id, assigned_qc_name, status, notes,
      items_json, documents_json, sqc_type, data, created_at, updated_at, version
    ) VALUES (
      $1, $2, $3, $4, $5, $6,
      $7, $8, $9, $10, $11,
      $12, $13, $14, $15, $16,
      $17, $18, $19, $20::jsonb, $21, $22, 1
    ) RETURNING *
  `;

  const params = [
    id,
    bookingCode,
    data.poId || null,
    normalizedPoNumber,
    data.supplierId || null,
    data.supplierName || '',
    data.requesterId || null,
    data.requesterName || 'Chuyên viên Mua hàng',
    data.locationAddress || '',
    data.contactPerson || '',
    data.contactPhone || '',
    reqDate,
    data.assignedQcId || null,
    data.assignedQcName || null,
    data.status || 'PENDING',
    data.notes || '',
    itemsJson,
    documentsJson,
    data.sqcType || 'SQC_BTP',
    extraData,
    nowTs,
    nowTs
  ];

  const res = await query(insertSql, params);
  const row = res.rows[0];
  const createdItems = safeJsonParse<SubcontractorBookingItem[]>(row.items_json, []);
  const createdBooking: SubcontractorBooking = {
    id: row.id,
    bookingCode: row.booking_code,
    poId: row.po_id,
    poNumber: row.po_number || poTokens.join(', '),
    poNumbers: poTokens,
    ...(sanitizedWarnings ? { supplierMismatchWarnings: sanitizedWarnings } : {}),
    supplierId: row.supplier_id,
    supplierName: row.supplier_name,
    requesterId: row.requester_id,
    requesterName: row.requester_name,
    locationAddress: row.location_address,
    contactPerson: row.contact_person,
    contactPhone: row.contact_phone,
    requestedDate: parseInt(row.requested_date || '0'),
    assignedQcId: row.assigned_qc_id,
    assignedQcName: row.assigned_qc_name,
    status: row.status,
    notes: row.notes,
    sqcType: row.sqc_type || 'SQC_BTP',
    items: createdItems,
    documents: safeJsonParse(row.documents_json, {}),
    createdAt: parseInt(row.created_at || '0'),
    updatedAt: parseInt(row.updated_at || '0'),
    version: row.version || 1
  };

  await writeAuditLog({
    userId: actorId || data.requesterId || null,
    action: 'CREATE_SUBCONTRACTOR_BOOKING',
    entityType: 'subcontractor_booking',
    entityId: id,
    newValue: createdBooking,
  });

  return createdBooking;
}

export async function deleteSubcontractorBooking(id: string, actorId?: string | null): Promise<boolean> {
  const existing = await getSubcontractorBookingById(id);
  if (!existing) return false;
  const nowTs = Math.floor(Date.now() / 1000);
  const res = await query(
    `UPDATE ${SCHEMA}.subcontractor_bookings
     SET deleted_at = $1, updated_at = $1, version = COALESCE(version, 1) + 1
     WHERE id = $2 AND deleted_at IS NULL`,
    [nowTs, existing.id]
  );
  await writeAuditLog({
    userId: actorId || null,
    action: 'SOFT_DELETE_SUBCONTRACTOR_BOOKING',
    entityType: 'subcontractor_booking',
    entityId: existing.id,
    oldValue: existing,
    newValue: { deleted_at: nowTs },
  });
  return (res.rowCount || 0) > 0;
}

export async function getDashboardStats(filters: any = {}) {
  try {
    const { whereSql, params } = buildInspectionsWhereClause(filters, {
      includeProject: true,
      includeDateBounds: true,
    });
    const tsNormalizedExpr = EFFECTIVE_INSPECTION_TS_SEC_EXPR;

    const statsRes = await query(`
      SELECT 
        COUNT(*)::int as total,
        COUNT(CASE WHEN UPPER(COALESCE(status, '')) = 'DRAFT' THEN 1 END)::int as drafts,
        COUNT(CASE WHEN UPPER(COALESCE(status, '')) IN ('FLAGGED', 'HIGH', 'CRITICAL', 'REJECTED') THEN 1 END)::int as high_priority,
        COUNT(CASE WHEN UPPER(COALESCE(status, '')) NOT IN ('DRAFT') THEN 1 END)::int as non_draft_count,
        COALESCE(SUM(COALESCE(inspected_qty, 0)), 0)::float8 as total_inspected,
        COALESCE(SUM(COALESCE(passed_qty, 0)), 0)::float8 as total_passed,
        COALESCE(SUM(COALESCE(failed_qty, 0)), 0)::float8 as total_failed,
        AVG(CASE WHEN score IS NOT NULL AND score > 0 THEN score END)::float8 as avg_score
      FROM ${SCHEMA}.inspections
      ${whereSql}
    `, params);

    const row = statsRes.rows[0] || {};
    const total = parseInt(row.total || '0', 10) || 0;
    const drafts = parseInt(row.drafts || '0', 10) || 0;
    const highPriority = parseInt(row.high_priority || '0', 10) || 0;
    const nonDraftCount = parseInt(row.non_draft_count || '0', 10) || 0;
    const totalInspected = Number(row.total_inspected) || 0;
    const totalPassed = Number(row.total_passed) || 0;
    const totalFailed = Number(row.total_failed) || 0;
    const rawAvgScore = row.avg_score !== null && row.avg_score !== undefined ? Number(row.avg_score) : NaN;

    let avgSuccessRate = 0;
    let avgErrorRate = 0;
    if (total > 0) {
      if (totalInspected > 0) {
        avgSuccessRate = Math.min(100, Math.max(0, Number(((totalPassed / totalInspected) * 100).toFixed(1))));
        avgErrorRate = Math.min(100, Math.max(0, Number(((totalFailed / totalInspected) * 100).toFixed(1))));
      } else if (Number.isFinite(rawAvgScore) && rawAvgScore > 0) {
        avgSuccessRate = Math.min(100, Math.max(0, Number(rawAvgScore.toFixed(1))));
        avgErrorRate = Math.min(100, Math.max(0, Number((100 - avgSuccessRate).toFixed(1))));
      }
    }

    const monthlyRes = await query(`
      SELECT 
        TO_CHAR(TO_TIMESTAMP(${tsNormalizedExpr}) AT TIME ZONE 'Asia/Ho_Chi_Minh', 'TMMonth') as month_name,
        TO_CHAR(TO_TIMESTAMP(${tsNormalizedExpr}) AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM') as month_key,
        COUNT(*)::int as count,
        COALESCE(SUM(COALESCE(inspected_qty, 0)), 0)::float8 as inspected,
        COALESCE(SUM(COALESCE(passed_qty, 0)), 0)::float8 as passed,
        COALESCE(SUM(COALESCE(failed_qty, 0)), 0)::float8 as failed,
        COALESCE(SUM(CASE WHEN score IS NOT NULL AND score > 0 THEN score ELSE 0 END), 0)::float8 as fallback_score
      FROM ${SCHEMA}.inspections
      ${whereSql}
        AND ${EFFECTIVE_INSPECTION_TS_EXPR} IS NOT NULL
        AND ${EFFECTIVE_INSPECTION_TS_EXPR} > 0
      GROUP BY month_key, month_name
      ORDER BY month_key DESC
      LIMIT 12
    `, params).catch(() => ({ rows: [] }));

    const monthlyData = monthlyRes.rows.map((r: any) => {
      const cnt = parseInt(r.count || '0', 10) || 0;
      const fb = Number(r.fallback_score);
      return {
        month: r.month_name || r.month_key || '—',
        inspected: Number(r.inspected) || 0,
        passed: Number(r.passed) || 0,
        failed: Number(r.failed) || 0,
        count: cnt,
        fallbackScore: Number.isFinite(fb) ? fb : 0,
      };
    }).reverse();

    const workshopRes = await query(`
      SELECT 
        COALESCE(NULLIF(TRIM(workshop), ''), 'XƯỞNG MẶC ĐỊNH') as code,
        COUNT(*)::int as count,
        COALESCE(SUM(COALESCE(inspected_qty, 0)), 0)::float8 as inspected,
        COALESCE(SUM(COALESCE(passed_qty, 0)), 0)::float8 as passed,
        COALESCE(SUM(COALESCE(failed_qty, 0)), 0)::float8 as failed,
        COALESCE(SUM(CASE WHEN score IS NOT NULL AND score > 0 THEN score ELSE 0 END), 0)::float8 as fallback_score
      FROM ${SCHEMA}.inspections
      ${whereSql}
      GROUP BY COALESCE(NULLIF(TRIM(workshop), ''), 'XƯỞNG MẶC ĐỊNH')
      ORDER BY count DESC
      LIMIT 15
    `, params).catch(() => ({ rows: [] }));

    const workshopData = workshopRes.rows.map((r: any) => {
      const cnt = parseInt(r.count || '0', 10) || 0;
      const fb = Number(r.fallback_score);
      return {
        code: r.code || 'XƯỞNG MẶC ĐỊNH',
        count: cnt,
        inspected: Number(r.inspected) || 0,
        passed: Number(r.passed) || 0,
        failed: Number(r.failed) || 0,
        fallbackScore: Number.isFinite(fb) ? fb : 0,
      };
    });

    const stageRes = await query(`
      SELECT 
        TRIM(stage) as stage_name,
        COUNT(*)::int as count,
        COALESCE(SUM(COALESCE(inspected_qty, 0)), 0)::float8 as inspected,
        COALESCE(SUM(COALESCE(passed_qty, 0)), 0)::float8 as passed,
        COALESCE(SUM(COALESCE(failed_qty, 0)), 0)::float8 as failed
      FROM ${SCHEMA}.inspections
      ${whereSql}
        AND stage IS NOT NULL
        AND TRIM(stage) <> ''
      GROUP BY TRIM(stage)
      ORDER BY count DESC
      LIMIT 20
    `, params).catch(() => ({ rows: [] }));

    const stageData = stageRes.rows.map((r: any) => ({
      stageName: r.stage_name || '',
      count: parseInt(r.count || '0', 10) || 0,
      inspected: Number(r.inspected) || 0,
      passed: Number(r.passed) || 0,
      failed: Number(r.failed) || 0,
    }));

    return {
      stats: {
        total,
        drafts,
        highPriority,
        nonDraftCount,
        totalInspected,
        totalPassed,
        totalFailed,
        avgSuccessRate,
        avgErrorRate
      },
      monthlyData,
      workshopData,
      stageData
    };
  } catch (err: any) {
    console.error('Error getting dashboard stats:', err);
    return {
      stats: { total: 0, drafts: 0, highPriority: 0, nonDraftCount: 0, totalInspected: 0, totalPassed: 0, totalFailed: 0, avgSuccessRate: 0, avgErrorRate: 0 },
      monthlyData: [],
      workshopData: [],
      stageData: []
    };
  }
}

export async function syncSuppliersFromBookings(): Promise<{ success: boolean; updatedCount: number }> {
  try {
    const bookingsRes = await query(`
      SELECT supplier_name, location_address, contact_person, contact_phone, updated_at, created_at
      FROM ${SCHEMA}.subcontractor_bookings
      WHERE deleted_at IS NULL AND supplier_name IS NOT NULL AND TRIM(supplier_name) != ''
      ORDER BY COALESCE(updated_at, created_at, 0) DESC, id DESC
    `);

    // Group bookings by normalized supplier name (newest -> oldest), filling missing fields from older entries
    const grouped = new Map<string, {
      name: string;
      address: string;
      contact_person: string;
      phone: string;
      latestTs: number;
    }>();

    for (const row of bookingsRes.rows) {
      const name = normalizeSupplierName(row.supplier_name || row.supplierName);
      const key = name.toLowerCase();
      if (!key) continue;

      const address = String(row.location_address || row.locationAddress || '').trim();
      const contact_person = String(row.contact_person || row.contactPerson || '').trim();
      const phone = String(row.contact_phone || row.contactPhone || row.phone || '').trim();
      const ts = Number(row.updated_at || row.created_at || 0);

      const existing = grouped.get(key);
      if (!existing) {
        grouped.set(key, { name, address, contact_person, phone, latestTs: ts });
      } else {
        if (!existing.address && address) existing.address = address;
        if (!existing.contact_person && contact_person) existing.contact_person = contact_person;
        if (!existing.phone && phone) existing.phone = phone;
        if (ts > existing.latestTs) existing.latestTs = ts;
      }
    }

    // Preload active suppliers and booking names that actually need supplier_id relinking (avoids ~200 sequential DB queries on warm boot)
    const [existingSuppliersRes, unlinkedRes] = await Promise.all([
      query(
        `SELECT id, code, name, address, contact_person, phone, email, category, status, version, updated_at
         FROM ${SCHEMA}.suppliers
         WHERE deleted_at IS NULL`
      ),
      query(
        `SELECT DISTINCT LOWER(TRIM(REGEXP_REPLACE(COALESCE(sb.supplier_name, ''), '[[:space:]]+', ' ', 'g'))) AS norm_name
         FROM ${SCHEMA}.subcontractor_bookings sb
         WHERE sb.deleted_at IS NULL
           AND sb.supplier_name IS NOT NULL
           AND TRIM(sb.supplier_name) <> ''
           AND (
             sb.supplier_id IS NULL
             OR NOT EXISTS (
               SELECT 1 FROM ${SCHEMA}.suppliers s
               WHERE s.id = sb.supplier_id AND s.deleted_at IS NULL
             )
           )`
      ),
    ]);

    const suppliersByNorm = new Map<string, any>();
    for (const s of existingSuppliersRes.rows) {
      const k = normalizeSupplierName(s.name).toLowerCase();
      if (k && !suppliersByNorm.has(k)) {
        suppliersByNorm.set(k, s);
      }
    }
    const needsRelinkSet = new Set<string>(
      unlinkedRes.rows.map((r: any) => String(r.norm_name || '').trim()).filter(Boolean)
    );

    let updatedCount = 0;
    for (const [key, agg] of grouped) {
      if (!agg.address && !agg.contact_person && !agg.phone) continue;

      const prevRow = suppliersByNorm.get(key) || null;
      let targetSupplierId = prevRow?.id ? String(prevRow.id) : '';
      let needsUpsert = !prevRow;

      if (prevRow) {
        const existingUpdatedAt = Number(prevRow.updated_at || 0);
        const canOverwrite = agg.latestTs > existingUpdatedAt;
        const fieldWouldChange = (inc: string, cur: any) => {
          const curStr = String(cur ?? '').trim();
          if (!inc) return false;
          if (!curStr) return true;
          return canOverwrite && inc !== curStr;
        };
        needsUpsert =
          fieldWouldChange(agg.address, prevRow.address) ||
          fieldWouldChange(agg.contact_person, prevRow.contact_person) ||
          fieldWouldChange(agg.phone, prevRow.phone);
      }

      if (needsUpsert) {
        const saved = await upsertSupplier(
          {
            name: agg.name,
            address: agg.address || undefined,
            contact_person: agg.contact_person || undefined,
            phone: agg.phone || undefined,
          },
          'SYSTEM',
          {
            preferExistingIfNewer: true,
            sourceUpdatedAt: agg.latestTs,
          }
        );
        targetSupplierId = saved.id;
        if (!prevRow || Number(saved.version || 1) !== Number(prevRow.version || 1)) {
          updatedCount++;
        }
      }

      if (targetSupplierId && (!prevRow || needsRelinkSet.has(key))) {
        await query(
          `UPDATE ${SCHEMA}.subcontractor_bookings sb
           SET supplier_id = $1
           WHERE sb.deleted_at IS NULL
             AND LOWER(TRIM(REGEXP_REPLACE(COALESCE(sb.supplier_name, ''), '[[:space:]]+', ' ', 'g'))) = $2
             AND (
               sb.supplier_id IS NULL
               OR NOT EXISTS (
                 SELECT 1 FROM ${SCHEMA}.suppliers s
                 WHERE s.id = sb.supplier_id AND s.deleted_at IS NULL
               )
             )`,
          [targetSupplierId, key]
        );
      }
    }
    return { success: true, updatedCount };
  } catch (err: any) {
    console.error("Error in syncSuppliersFromBookings:", err);
    return { success: false, updatedCount: 0 };
  }
}

// --- NCR MANAGEMENT ---

// [Update - Danh Sách NCR] - [v3.1.0] - Bổ sung LEFT JOIN inspections để khôi phục ma_ct, ten_ct, ten_hang_muc, workshop, inspectorName và chuẩn hóa createdDate theo GMT+7
function formatGmt7IsoDate(unixSeconds?: number): string {
  if (!unixSeconds || isNaN(unixSeconds) || unixSeconds <= 0) return '';
  try {
    const dt = new Date(unixSeconds * 1000);
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(dt);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
    return dt.toISOString().slice(0, 10);
  } catch {
    return '';
  }
}

function mapNcrRow(row: any): NCR {
  const extraData = safeJsonParse<Record<string, any>>(row.data, {});
  const comments = safeJsonParse<any[]>(row.comments_json, extraData.comments || []);
  const imagesBefore = safeJsonParse<any[]>(row.images_before_json, extraData.imagesBefore || []);
  const imagesAfter = safeJsonParse<any[]>(row.images_after_json, extraData.imagesAfter || []);

  const createdTs = parseUnixSeconds(row.created_at) ?? parseUnixSeconds(extraData.created_at);
  const updatedTs = parseUnixSeconds(row.updated_at) ?? parseUnixSeconds(extraData.updated_at);
  const closedTs = parseUnixSeconds(row.closed_at) ?? parseUnixSeconds(extraData.closed_at);
  const createdDate = extraData.createdDate || formatGmt7IsoDate(createdTs);

  const maCt = extraData.ma_ct || row.ins_ma_ct || '';
  const tenCt = extraData.ten_ct || row.ins_ten_ct || '';
  const tenHangMuc = extraData.ten_hang_muc || row.ins_ten_hang_muc || '';
  const workshop = extraData.workshop || row.ins_workshop || '';
  const inspectorName =
    extraData.inspectorName ||
    extraData.inspector_name ||
    row.created_by ||
    row.ins_created_by ||
    '';

  return {
    ...extraData,
    id: row.id,
    ncr_number: row.id,
    title: extraData.title || tenHangMuc || `NCR ${row.id}`,
    status: row.status || 'OPEN',
    severity: row.severity || 'MINOR',
    created_at: createdTs,
    createdDate,
    ma_ct: maCt,
    ten_ct: tenCt,
    ten_hang_muc: tenHangMuc,
    workshop,
    po_number: extraData.po_number || row.ins_po_number || '',
    inspectorName,
    description: row.description || extraData.description || '',
    issueDescription: row.description || extraData.issueDescription || '',
    root_cause: row.root_cause || extraData.root_cause || '',
    rootCause: row.root_cause || extraData.rootCause || '',
    corrective_action: row.corrective_action || extraData.corrective_action || '',
    preventive_action: row.preventive_action || extraData.preventive_action || '',
    solution: row.corrective_action || extraData.solution || '',
    responsible_person: row.responsible_person || extraData.responsible_person || '',
    responsiblePerson: row.responsible_person || extraData.responsiblePerson || '',
    deadline: row.deadline || extraData.deadline || '',
    images_before_json: row.images_before_json || '[]',
    images_after_json: row.images_after_json || '[]',
    imagesBefore,
    imagesAfter,
    defect_code: row.defect_code || extraData.defect_code || '',
    inspection_id: row.inspection_id || extraData.inspection_id || '',
    item_id: row.item_id || extraData.item_id || '',
    comments,
    created_by: row.created_by || extraData.created_by || '',
    closed_by: row.closed_by || extraData.closed_by || '',
    closed_at: closedTs,
    closed_date: row.closed_date || extraData.closed_date || '',
    updated_at: updatedTs,
    version: row.version !== undefined && row.version !== null ? Number(row.version) : 1,
  };
}

export async function getNcrs(filters: any = {}, page: number = 1, limit: number = 50): Promise<{ items: NCR[]; total: number }> {
  let where = `WHERE n.deleted_at IS NULL AND (i.id IS NULL OR i.deleted_at IS NULL)`;
  const args: any[] = [];

  const inspectionId = String(filters.inspectionId || filters.inspection_id || '').trim();
  if (inspectionId) {
    args.push(inspectionId);
    where += ` AND n.inspection_id = $${args.length}`;
  }

  const statuses = splitCsvParam(filters.status).map((s) => s.toUpperCase());
  if (statuses.length > 0) {
    args.push(statuses);
    where += ` AND UPPER(TRIM(COALESCE(n.status, ''))) = ANY($${args.length})`;
  }

  const inspectionStatuses = splitCsvParam(filters.inspectionStatus).map((s) => s.toLowerCase());
  if (inspectionStatuses.length > 0) {
    args.push(inspectionStatuses);
    where += ` AND LOWER(TRIM(COALESCE(i.status, ''))) = ANY($${args.length})`;
  }

  const severities = splitCsvParam(filters.severity).map((s) => s.toUpperCase());
  if (severities.length > 0) {
    args.push(severities);
    where += ` AND UPPER(TRIM(COALESCE(n.severity, ''))) = ANY($${args.length})`;
  }

  const types = splitCsvParam(filters.type).map((t) => t.toUpperCase());
  if (types.length > 0) {
    const expandedTypes = new Set<string>(types);
    if (expandedTypes.has('SQC_MAT')) expandedTypes.add('SQC_VT');
    if (expandedTypes.has('SQC_VT')) expandedTypes.add('SQC_MAT');
    args.push(Array.from(expandedTypes));
    where += ` AND UPPER(TRIM(COALESCE(i.type, ''))) = ANY($${args.length})`;
  }

  const stages = splitCsvParam(filters.stage).map((s) => s.toLowerCase());
  if (stages.length > 0) {
    args.push(stages);
    where += ` AND LOWER(TRIM(COALESCE(i.stage, ''))) = ANY($${args.length})`;
  }

  const projects = splitCsvParam(filters.project);
  if (projects.length > 0) {
    const hasUnassigned = projects.includes('__UNASSIGNED__');
    const namedUpper = projects.filter((p) => p !== '__UNASSIGNED__').map((p) => p.toUpperCase());
    const namedPatterns = projects.filter((p) => p !== '__UNASSIGNED__').map((p) => `%${p}%`);
    if (hasUnassigned && namedUpper.length > 0) {
      args.push(namedUpper);
      const exactIdx = args.length;
      args.push(namedPatterns);
      const patIdx = args.length;
      where += ` AND ((COALESCE(TRIM(i.ma_ct), '') = '') OR UPPER(TRIM(COALESCE(i.ma_ct, ''))) = ANY($${exactIdx}) OR ${PROJECT_TOKENS_SQL_EXPR('i.ma_ct')} && $${exactIdx}::text[] OR COALESCE(i.ten_ct, '') ILIKE ANY($${patIdx}) OR COALESCE(n.data, '') ILIKE ANY($${patIdx}) OR COALESCE(n.description, '') ILIKE ANY($${patIdx}))`;
    } else if (hasUnassigned) {
      where += ` AND COALESCE(TRIM(i.ma_ct), '') = ''`;
    } else {
      args.push(namedUpper);
      const exactIdx = args.length;
      args.push(namedPatterns);
      const patIdx = args.length;
      where += ` AND (UPPER(TRIM(COALESCE(i.ma_ct, ''))) = ANY($${exactIdx}) OR ${PROJECT_TOKENS_SQL_EXPR('i.ma_ct')} && $${exactIdx}::text[] OR COALESCE(i.ten_ct, '') ILIKE ANY($${patIdx}) OR COALESCE(n.data, '') ILIKE ANY($${patIdx}) OR COALESCE(n.description, '') ILIKE ANY($${patIdx}))`;
    }
  }

  const workshops = splitCsvParam(filters.workshop);
  if (workshops.length > 0) {
    const wsLower = workshops.map((w) => w.toLowerCase());
    const wsPatterns = workshops.map((w) => `%${w}%`);
    args.push(wsLower);
    const exactIdx = args.length;
    args.push(wsPatterns);
    const patIdx = args.length;
    where += ` AND (LOWER(TRIM(COALESCE(i.workshop, ''))) = ANY($${exactIdx}) OR COALESCE(n.data, '') ILIKE ANY($${patIdx}))`;
  }

  const qcs = splitCsvParam(filters.qc).map((q) => q.toLowerCase());
  if (qcs.length > 0) {
    args.push(qcs);
    where += ` AND (LOWER(TRIM(COALESCE(n.created_by, ''))) = ANY($${args.length}) OR LOWER(TRIM(COALESCE(i.created_by, ''))) = ANY($${args.length}))`;
  }

  if (filters.search) {
    args.push(`%${filters.search}%`);
    where += ` AND (
      n.id ILIKE $${args.length} OR
      n.defect_code ILIKE $${args.length} OR
      n.description ILIKE $${args.length} OR
      n.responsible_person ILIKE $${args.length} OR
      n.inspection_id ILIKE $${args.length} OR
      i.ma_ct ILIKE $${args.length} OR
      i.ten_ct ILIKE $${args.length} OR
      i.ten_hang_muc ILIKE $${args.length}
    )`;
  }

  const ncrTsExpr = `CASE WHEN n.created_at > 1000000000000 THEN (n.created_at / 1000) ELSE n.created_at END`;
  const startTs = parseBoundTimestamp(filters.unixStart ?? filters.startDate, false);
  if (startTs !== null) {
    args.push(startTs);
    where += ` AND ${ncrTsExpr} >= $${args.length}`;
  }

  const endTs = parseBoundTimestamp(filters.unixEnd ?? filters.endDate, true);
  if (endTs !== null) {
    args.push(endTs);
    where += ` AND ${ncrTsExpr} <= $${args.length}`;
  }

  const fromJoin = `FROM ${SCHEMA}.ncrs n LEFT JOIN ${SCHEMA}.inspections i ON n.inspection_id = i.id`;
  const countRes = await query(`SELECT COUNT(*)::int AS total ${fromJoin} ${where}`, args);
  const total = Number(countRes.rows[0]?.total || 0);

  const safeLimit = Math.max(1, limit);
  const offset = Math.max(0, (page - 1) * safeLimit);
  args.push(safeLimit);
  const limitIdx = args.length;
  args.push(offset);
  const offsetIdx = args.length;

  const res = await query(
    `SELECT
      n.*,
      i.ma_ct AS ins_ma_ct,
      i.ten_ct AS ins_ten_ct,
      i.ten_hang_muc AS ins_ten_hang_muc,
      i.workshop AS ins_workshop,
      i.created_by AS ins_created_by,
      i.po_number AS ins_po_number
     ${fromJoin}
     ${where}
     ORDER BY n.created_at DESC NULLS LAST
     LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    args
  );

  const items = res.rows.map(mapNcrRow);
  return { items, total };
}

export async function getNcrById(id: string): Promise<NCR | null> {
  const res = await query(
    `SELECT
      n.*,
      i.ma_ct AS ins_ma_ct,
      i.ten_ct AS ins_ten_ct,
      i.ten_hang_muc AS ins_ten_hang_muc,
      i.workshop AS ins_workshop,
      i.created_by AS ins_created_by,
      i.po_number AS ins_po_number
     FROM ${SCHEMA}.ncrs n
     LEFT JOIN ${SCHEMA}.inspections i ON n.inspection_id = i.id
     WHERE n.id = $1 AND n.deleted_at IS NULL
     LIMIT 1`,
    [id]
  );
  if (res.rows.length === 0) return null;
  return mapNcrRow(res.rows[0]);
}

type CanonicalNcrState = 'OPEN' | 'ASSIGNED' | 'CORRECTED' | 'VERIFIED' | 'CLOSED';

function normalizeNcrStatus(raw: any): CanonicalNcrState {
  const s = String(raw || 'OPEN').trim().toUpperCase();
  if (s === 'OPEN' || s === 'PENDING') return 'OPEN';
  if (s === 'ASSIGNED') return 'ASSIGNED';
  if (s === 'CORRECTED' || s === 'IN_PROGRESS') return 'CORRECTED';
  if (s === 'VERIFIED') return 'VERIFIED';
  if (s === 'CLOSED') return 'CLOSED';
  return 'OPEN';
}

const ALLOWED_NCR_TRANSITIONS: Record<CanonicalNcrState, CanonicalNcrState[]> = {
  OPEN: ['OPEN', 'ASSIGNED', 'CORRECTED'],
  ASSIGNED: ['ASSIGNED', 'CORRECTED', 'OPEN'],
  CORRECTED: ['CORRECTED', 'VERIFIED', 'ASSIGNED'],
  VERIFIED: ['VERIFIED', 'CLOSED', 'CORRECTED'],
  CLOSED: [],
};

export async function upsertNcr(ncrData: any, actorId?: string | null, actorUser?: any): Promise<NCR> {
  const id = ncrData.id || crypto.randomUUID();
  const nowTs = Math.floor(Date.now() / 1000);

  const existingRes = await query(
    `SELECT * FROM ${SCHEMA}.ncrs WHERE id = $1 LIMIT 1`,
    [id]
  );
  const existing = existingRes.rows[0] || null;
  if (existing && existing.deleted_at !== null && existing.deleted_at !== undefined) {
    throw Object.assign(new Error('Bản ghi NCR đã bị xóa mềm, không thể chỉnh sửa.'), { statusCode: 404 });
  }

  ncrData = stripTransientMediaUrlParams(ncrData);
  const existingMapped = existing ? mapNcrRow(existing) : null;
  assertNoNewBase64DataUri(ncrData, existingMapped, 'Hồ sơ NCR');

  if (
    existing &&
    ncrData.version !== undefined &&
    existing.version !== undefined &&
    Number(ncrData.version) !== Number(existing.version)
  ) {
    throw Object.assign(
      new Error('Hồ sơ NCR đã được người khác cập nhật trước đó (Optimistic Lock Conflict). Vui lòng tải lại dữ liệu.'),
      { statusCode: 409 }
    );
  }

  const nextStatus = normalizeNcrStatus(ncrData.status || (existing ? existing.status : 'OPEN'));

  if (existing) {
    const curStatus = normalizeNcrStatus(existing.status);
    if (curStatus === 'CLOSED') {
      throw Object.assign(
        new Error('Hồ sơ NCR đã ĐÓNG (CLOSED - Immutable), tuyệt đối không thể chỉnh sửa theo quy trình ISO.'),
        { statusCode: 403 }
      );
    }
    const allowedNext = ALLOWED_NCR_TRANSITIONS[curStatus] || [];
    if (!allowedNext.includes(nextStatus)) {
      throw Object.assign(
        new Error(`Vi phạm quy trình ISO NCR State Machine: Không thể chuyển trạng thái từ ${curStatus} sang ${nextStatus}.`),
        { statusCode: 400 }
      );
    }
    if ((nextStatus === 'VERIFIED' || nextStatus === 'CLOSED') && curStatus !== nextStatus && actorUser) {
      const roleUpper = String(actorUser.role || '').toUpperCase();
      const isAuthorizedCloser =
        roleUpper === 'ADMIN' ||
        roleUpper === 'MANAGER' ||
        roleUpper === 'QC_LEAD' ||
        roleUpper === 'QA' ||
        Boolean(actorUser.la_to_truong);
      if (!isAuthorizedCloser) {
        throw Object.assign(
          new Error(`Không đủ thẩm quyền RBAC để chuyển NCR sang trạng thái ${nextStatus}.`),
          { statusCode: 403 }
        );
      }
    }
  } else {
    if (nextStatus !== 'OPEN' && nextStatus !== 'ASSIGNED') {
      throw Object.assign(
        new Error(`Vi phạm quy trình ISO NCR State Machine: NCR mới chỉ được khởi tạo ở trạng thái OPEN hoặc ASSIGNED (nhận ${nextStatus}).`),
        { statusCode: 400 }
      );
    }
  }

  const imagesBeforeJson = Array.isArray(ncrData.imagesBefore)
    ? JSON.stringify(ncrData.imagesBefore)
    : (ncrData.images_before_json || '[]');

  const imagesAfterJson = Array.isArray(ncrData.imagesAfter)
    ? JSON.stringify(ncrData.imagesAfter)
    : (ncrData.images_after_json || '[]');

  const commentsJson = Array.isArray(ncrData.comments)
    ? JSON.stringify(ncrData.comments)
    : (ncrData.comments_json || '[]');

  const extraDataJson = JSON.stringify({ ...ncrData, id, status: nextStatus });

  const sql = `
    INSERT INTO ${SCHEMA}.ncrs (
      id, inspection_id, item_id, defect_code, severity, status, description, root_cause,
      corrective_action, preventive_action, responsible_person, deadline,
      images_before_json, images_after_json, created_by, comments_json, data, created_at, updated_at, version
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, 1)
    ON CONFLICT (id) DO UPDATE SET
      inspection_id = EXCLUDED.inspection_id,
      item_id = EXCLUDED.item_id,
      defect_code = EXCLUDED.defect_code,
      severity = EXCLUDED.severity,
      status = EXCLUDED.status,
      description = EXCLUDED.description,
      root_cause = EXCLUDED.root_cause,
      corrective_action = EXCLUDED.corrective_action,
      preventive_action = EXCLUDED.preventive_action,
      responsible_person = EXCLUDED.responsible_person,
      deadline = EXCLUDED.deadline,
      images_before_json = EXCLUDED.images_before_json,
      images_after_json = EXCLUDED.images_after_json,
      comments_json = EXCLUDED.comments_json,
      data = EXCLUDED.data,
      updated_at = EXCLUDED.updated_at,
      version = COALESCE(${SCHEMA}.ncrs.version, 1) + 1
    RETURNING *
  `;

  await query(sql, [
    id,
    ncrData.inspection_id || ncrData.inspectionId || '',
    ncrData.item_id || ncrData.itemId || '',
    ncrData.defect_code || ncrData.defectCode || '',
    ncrData.severity || 'MINOR',
    nextStatus,
    ncrData.description || ncrData.issueDescription || '',
    ncrData.root_cause || ncrData.rootCause || '',
    ncrData.corrective_action || ncrData.solution || '',
    ncrData.preventive_action || '',
    ncrData.responsible_person || ncrData.responsiblePerson || '',
    ncrData.deadline || '',
    imagesBeforeJson,
    imagesAfterJson,
    ncrData.created_by || ncrData.createdBy || '',
    commentsJson,
    extraDataJson,
    existing?.created_at || ncrData.created_at || nowTs,
    nowTs
  ]);

  const savedNcr = (await getNcrById(id))!;

  const auditAction = !existing
    ? 'CREATE_NCR'
    : nextStatus === 'CLOSED'
    ? 'CLOSE_NCR'
    : nextStatus === 'VERIFIED'
    ? 'VERIFY_NCR'
    : nextStatus === 'CORRECTED'
    ? 'CORRECT_NCR'
    : nextStatus === 'ASSIGNED'
    ? 'ASSIGN_NCR'
    : 'UPDATE_NCR';

  await writeAuditLog({
    userId: actorId || ncrData.created_by || ncrData.createdBy || 'system',
    action: auditAction,
    entityType: 'ncr',
    entityId: id,
    oldValue: existingMapped,
    newValue: savedNcr,
  });

  return savedNcr;
}

export async function deleteNcr(id: string, actorId?: string | null): Promise<boolean> {
  const existing = await query(`SELECT status FROM ${SCHEMA}.ncrs WHERE id = $1 AND deleted_at IS NULL LIMIT 1`, [id]);
  if (existing.rows[0] && normalizeNcrStatus(existing.rows[0].status) === 'CLOSED') {
    throw Object.assign(new Error('Hồ sơ NCR đã ĐÓNG (CLOSED), không thể xóa theo quy tắc ISO.'), { statusCode: 403 });
  }
  const nowTs = Math.floor(Date.now() / 1000);
  await query(`UPDATE ${SCHEMA}.ncrs SET deleted_at = $1, updated_at = $1 WHERE id = $2`, [nowTs, id]);
  await writeAuditLog({
    userId: actorId || 'system',
    action: 'SOFT_DELETE_NCR',
    entityType: 'ncr',
    entityId: id,
    oldValue: existing.rows[0] || null,
    newValue: { deleted_at: nowTs },
  });
  return true;
}

// [Update - Danh Sách Phiếu] - [2026-11-26 / v3.1.0] - Truy vấn nhật ký truy vết ISO Audit Trail kèm Họ và tên đầy đủ từ bảng users
export async function getInspectionAuditLogs(inspectionId: string) {
  const res = await query(
    `SELECT
       a.id,
       a.user_id,
       NULLIF(TRIM(u.name), '') AS matched_user_name,
       a.action,
       a.entity_type,
       a.entity_id,
       a.old_value,
       a.new_value,
       a.timestamp,
       a.ip_address,
       a.user_agent
     FROM ${SCHEMA}.audit_logs a
     LEFT JOIN LATERAL (
       SELECT name
       FROM ${SCHEMA}.users u
       WHERE u.id = a.user_id
          OR (NULLIF(TRIM(u.username), '') IS NOT NULL AND LOWER(u.username) = LOWER(a.user_id))
          OR (NULLIF(TRIM(u.msnv), '') IS NOT NULL AND LOWER(u.msnv) = LOWER(a.user_id))
       ORDER BY (u.id = a.user_id) DESC
       LIMIT 1
     ) u ON TRUE
     WHERE a.entity_type = 'inspection' AND a.entity_id = $1
     ORDER BY a.timestamp DESC
     LIMIT 200`,
    [inspectionId]
  );

  return res.rows.map((row: any) => {
    const oldVal = safeJsonParse(row.old_value, row.old_value ?? null);
    const newVal = safeJsonParse(row.new_value, row.new_value ?? null);
    const rawUid = String(row.user_id || '').trim();
    const isInternalId = /^user_[a-z0-9_]+$/i.test(rawUid) || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(rawUid);

    let resolvedUserName = String(row.matched_user_name || '').trim();
    if (!resolvedUserName && rawUid && rawUid.toLowerCase() !== 'system' && !isInternalId) {
      resolvedUserName = rawUid;
    }
    if (!resolvedUserName && newVal && typeof newVal === 'object') {
      if (row.action === 'APPROVE_INSPECTION' && newVal.managerName) {
        resolvedUserName = String(newVal.managerName).trim();
      } else if (row.action === 'VERIFY_INSPECTION' && newVal.teamLeadName) {
        resolvedUserName = String(newVal.teamLeadName).trim();
      } else if (row.action === 'CREATE_INSPECTION' && (newVal.inspectorName || newVal.inspector_name)) {
        resolvedUserName = String(newVal.inspectorName || newVal.inspector_name).trim();
      }
    }
    if (!resolvedUserName) {
      resolvedUserName = rawUid.toLowerCase() === 'system' ? 'Hệ thống' : (isInternalId ? 'Nhân sự hệ thống' : (rawUid || 'Hệ thống'));
    }

    return {
      id: row.id,
      user_id: row.user_id,
      user_name: resolvedUserName,
      action: row.action,
      entity_type: row.entity_type,
      entity_id: row.entity_id,
      old_value: oldVal,
      new_value: newVal,
      timestamp: row.timestamp != null && !isNaN(Number(row.timestamp)) ? Number(row.timestamp) : row.timestamp,
      ip_address: row.ip_address ?? null,
      user_agent: row.user_agent ?? null,
    };
  });
}

// [Update - Cài Đặt / Thông Báo] - [2026-11-14 / v3.1.0] - Quản lý thông báo người dùng theo đúng user_id
export async function getNotifications(userId: string, page: number = 1, limit: number = 50) {
  if (!userId) return [];
  const offset = Math.max(0, (page - 1) * limit);
  const safeLimit = Math.min(Math.max(1, limit), 200);

  const sql = `
    SELECT id, user_id, type, title, message, data, link_json, is_read, created_at
    FROM ${SCHEMA}.notifications
    WHERE user_id = $1 AND (deleted_at IS NULL)
    ORDER BY created_at DESC
    LIMIT $2 OFFSET $3
  `;
  const res = await query(sql, [userId, safeLimit, offset]);

  return res.rows.map((row: any) => {
    const dataObj = safeJsonParse(row.data, {}) as any;
    const link = dataObj.link || safeJsonParse(row.link_json, null);
    const isRead = Number(row.is_read || row.isRead || 0) === 1;
    const createdAt = Number(row.created_at || row.createdAt || Math.floor(Date.now() / 1000));

    return {
      id: String(row.id),
      userId: row.user_id || row.userId || '',
      user_id: row.user_id || row.userId || '',
      type: row.type || 'INFO',
      title: row.title || '',
      message: row.message || '',
      isRead,
      read: isRead,
      createdAt,
      created_at: createdAt,
      link,
      data: dataObj,
    };
  });
}

export async function markNotificationAsRead(id: string, userId?: string) {
  if (userId) {
    await query(`UPDATE ${SCHEMA}.notifications SET is_read = 1 WHERE id = $1 AND user_id = $2`, [id, userId]);
  } else {
    await query(`UPDATE ${SCHEMA}.notifications SET is_read = 1 WHERE id = $1`, [id]);
  }
  return { success: true };
}

export async function markAllNotificationsAsRead(userId: string) {
  if (!userId) return { success: true };
  await query(`UPDATE ${SCHEMA}.notifications SET is_read = 1 WHERE user_id = $1 AND (is_read = 0 OR is_read IS NULL)`, [userId]);
  return { success: true };
}

export async function createNotificationRecord(payload: any) {
  const id = payload.id || `notif_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
  const userId = payload.userId || payload.user_id;
  if (!userId) {
    throw new Error("Missing required user_id for notification");
  }
  const type = payload.type || 'INFO';
  const title = payload.title || 'Thông báo mới';
  const message = payload.message || '';
  const nowTs = Math.floor(Date.now() / 1000);
  const dataJson = typeof payload.data === 'object' && payload.data !== null 
    ? JSON.stringify(payload.data) 
    : (payload.link ? JSON.stringify({ link: payload.link }) : (payload.data || '{}'));
  const linkJson = payload.link ? JSON.stringify(payload.link) : null;

  await query(
    `INSERT INTO ${SCHEMA}.notifications (id, user_id, type, title, message, data, link_json, is_read, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8)`,
    [id, userId, type, title, message, dataJson, linkJson, nowTs]
  );

  return { id, userId, type, title, message, createdAt: nowTs };
}

// [Update - Cài Đặt / Tổ Chức] - [2026-11-14 / v3.1.0] - Quản lý phòng ban, bộ phận và tổ nhóm
export async function getDepartments() {
  const res = await query(`SELECT id, name, divisions FROM ${SCHEMA}.departments WHERE deleted_at IS NULL ORDER BY name`).catch(() => ({ rows: [] }));
  return res.rows.map((r: any) => ({
    id: r.id,
    name: r.name,
    divisions: safeJsonParse(r.divisions, [])
  }));
}

export async function upsertDepartment(dept: any, actorId?: string | null) {
  const id = dept.id || crypto.randomUUID();
  const divisionsJson = JSON.stringify(dept.divisions || []);
  await query(
    `INSERT INTO ${SCHEMA}.departments (id, name, divisions, deleted_at, updated_at)
     VALUES ($1, $2, $3, NULL, EXTRACT(EPOCH FROM NOW())::BIGINT)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, divisions = EXCLUDED.divisions, deleted_at = NULL, updated_at = EXTRACT(EPOCH FROM NOW())::BIGINT`,
    [id, dept.name, divisionsJson]
  );
  await writeAuditLog({ userId: actorId || null, action: 'SAVE_DEPARTMENT', entityType: 'department', entityId: id, newValue: { id, name: dept.name } });
  return { ...dept, id };
}

export async function deleteDepartment(id: string, actorId?: string | null) {
  const nowTs = Math.floor(Date.now() / 1000);
  await query(`UPDATE ${SCHEMA}.departments SET deleted_at = $1, updated_at = $1 WHERE id = $2 AND deleted_at IS NULL`, [nowTs, id]);
  await writeAuditLog({ userId: actorId || null, action: 'SOFT_DELETE_DEPARTMENT', entityType: 'department', entityId: id, newValue: { deleted_at: nowTs } });
  return { success: true };
}

export async function getDivisions() {
  const res = await query(`SELECT id, name, department_id FROM ${SCHEMA}.divisions WHERE deleted_at IS NULL ORDER BY name`).catch(() => ({ rows: [] }));
  return res.rows.map((r: any) => ({
    id: r.id,
    name: r.name,
    departmentId: r.department_id
  }));
}

export async function upsertDivision(div: any, actorId?: string | null) {
  const id = div.id || crypto.randomUUID();
  await query(
    `INSERT INTO ${SCHEMA}.divisions (id, name, department_id, deleted_at, updated_at)
     VALUES ($1, $2, $3, NULL, EXTRACT(EPOCH FROM NOW())::BIGINT)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, department_id = EXCLUDED.department_id, deleted_at = NULL, updated_at = EXTRACT(EPOCH FROM NOW())::BIGINT`,
    [id, div.name, div.departmentId || div.department_id]
  );
  await writeAuditLog({ userId: actorId || null, action: 'SAVE_DIVISION', entityType: 'division', entityId: id, newValue: { id, name: div.name } });
  return { ...div, id };
}

export async function deleteDivision(id: string, actorId?: string | null) {
  const nowTs = Math.floor(Date.now() / 1000);
  await query(`UPDATE ${SCHEMA}.divisions SET deleted_at = $1, updated_at = $1 WHERE id = $2 AND deleted_at IS NULL`, [nowTs, id]);
  await writeAuditLog({ userId: actorId || null, action: 'SOFT_DELETE_DIVISION', entityType: 'division', entityId: id, newValue: { deleted_at: nowTs } });
  return { success: true };
}

export async function getTeams() {
  const res = await query(`SELECT id, name, division_id, leader_id FROM ${SCHEMA}.teams WHERE deleted_at IS NULL ORDER BY name`).catch(() => ({ rows: [] }));
  return res.rows.map((r: any) => ({
    id: r.id,
    name: r.name,
    divisionId: r.division_id,
    leaderId: r.leader_id
  }));
}

export async function upsertTeam(team: any, actorId?: string | null) {
  const id = team.id || crypto.randomUUID();
  await query(
    `INSERT INTO ${SCHEMA}.teams (id, name, division_id, leader_id, deleted_at, updated_at)
     VALUES ($1, $2, $3, $4, NULL, EXTRACT(EPOCH FROM NOW())::BIGINT)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, division_id = EXCLUDED.division_id, leader_id = EXCLUDED.leader_id, deleted_at = NULL, updated_at = EXTRACT(EPOCH FROM NOW())::BIGINT`,
    [id, team.name, team.divisionId || team.division_id, team.leaderId || team.leader_id || null]
  );
  await writeAuditLog({ userId: actorId || null, action: 'SAVE_TEAM', entityType: 'team', entityId: id, newValue: { id, name: team.name } });
  return { ...team, id };
}

export async function deleteTeam(id: string, actorId?: string | null) {
  const nowTs = Math.floor(Date.now() / 1000);
  await query(`UPDATE ${SCHEMA}.teams SET deleted_at = $1, updated_at = $1 WHERE id = $2 AND deleted_at IS NULL`, [nowTs, id]);
  await writeAuditLog({ userId: actorId || null, action: 'SOFT_DELETE_TEAM', entityType: 'team', entityId: id, newValue: { deleted_at: nowTs } });
  return { success: true };
}

// --- TOOL MANAGEMENT (M09) ---
let toolTablesEnsured = false;

async function ensureToolTables() {
  if (toolTablesEnsured) return;
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS ${SCHEMA}.tool_catalogs (
        id TEXT PRIMARY KEY,
        code TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        type TEXT,
        specifications TEXT,
        manual_markdown TEXT,
        manual_pdf_url TEXT,
        created_at BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
        updated_at BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
        created_by TEXT,
        deleted_at BIGINT,
        version INT DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS ${SCHEMA}.tool_assets (
        id TEXT PRIMARY KEY,
        catalog_id TEXT NOT NULL,
        asset_code TEXT UNIQUE NOT NULL,
        serial_number TEXT,
        current_user_id TEXT,
        next_calibration_date BIGINT,
        status TEXT NOT NULL DEFAULT 'AVAILABLE',
        created_at BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
        updated_at BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
        created_by TEXT,
        deleted_at BIGINT,
        version INT DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS ${SCHEMA}.tool_transfers (
        id TEXT PRIMARY KEY,
        tool_asset_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
        from_user_id TEXT,
        to_user_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        request_date BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
        receiver_confirm_date BIGINT,
        receiver_signature TEXT,
        receiver_image TEXT,
        manager_approve_date BIGINT,
        manager_signature TEXT,
        notes TEXT
      );
      CREATE TABLE IF NOT EXISTS ${SCHEMA}.tool_calibrations (
        id TEXT PRIMARY KEY,
        tool_asset_id TEXT NOT NULL,
        request_date BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
        requested_by TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        calibration_date BIGINT,
        next_calibration_date BIGINT,
        certificate_url TEXT,
        approved_by TEXT,
        notes TEXT
      );
      ALTER TABLE ${SCHEMA}.tool_catalogs ADD COLUMN IF NOT EXISTS specifications TEXT;
      ALTER TABLE ${SCHEMA}.tool_catalogs ADD COLUMN IF NOT EXISTS manual_markdown TEXT;
      ALTER TABLE ${SCHEMA}.tool_catalogs ADD COLUMN IF NOT EXISTS manual_pdf_url TEXT;
      ALTER TABLE ${SCHEMA}.tool_catalogs ADD COLUMN IF NOT EXISTS created_by TEXT;
      ALTER TABLE ${SCHEMA}.tool_catalogs ADD COLUMN IF NOT EXISTS deleted_at BIGINT;
      ALTER TABLE ${SCHEMA}.tool_catalogs ADD COLUMN IF NOT EXISTS version INT DEFAULT 1;
      ALTER TABLE ${SCHEMA}.tool_assets ADD COLUMN IF NOT EXISTS next_calibration_date BIGINT;
      ALTER TABLE ${SCHEMA}.tool_assets ADD COLUMN IF NOT EXISTS created_by TEXT;
      ALTER TABLE ${SCHEMA}.tool_assets ADD COLUMN IF NOT EXISTS deleted_at BIGINT;
      ALTER TABLE ${SCHEMA}.tool_assets ADD COLUMN IF NOT EXISTS version INT DEFAULT 1;
    `);
    toolTablesEnsured = true;
  } catch (err: any) {
    console.warn('[M09] ensureToolTables warning:', err?.message || err);
  }
}

function toNumOrNull(val: any): number | null {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function parseJsonStringArray(raw: any): string[] {
  if (Array.isArray(raw)) {
    return Array.from(new Set(raw.map((x) => String(x || '').trim()).filter(Boolean)));
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return Array.from(new Set(parsed.map((x) => String(x || '').trim()).filter(Boolean)));
      }
    } catch {
      return [raw.trim()];
    }
  }
  return [];
}

function mapToolCatalogRow(r: any) {
  return {
    id: r.id,
    code: r.code || '',
    name: r.name || '',
    type: r.type || '',
    specifications: r.specifications || '',
    manual_markdown: r.manual_markdown || '',
    manualMarkdown: r.manual_markdown || '',
    manual_pdf_url: r.manual_pdf_url || '',
    manualPdfUrl: r.manual_pdf_url || '',
    created_by: r.created_by || null,
    createdBy: r.created_by || null,
    created_at: toNumOrNull(r.created_at),
    createdAt: toNumOrNull(r.created_at),
    updated_at: toNumOrNull(r.updated_at),
    updatedAt: toNumOrNull(r.updated_at),
    asset_count: r.asset_count !== undefined ? Number(r.asset_count) : undefined,
    assetCount: r.asset_count !== undefined ? Number(r.asset_count) : undefined,
    version: r.version !== undefined && r.version !== null ? Number(r.version) : 1,
  };
}

function mapToolAssetRow(r: any) {
  return {
    id: r.id,
    catalog_id: r.catalog_id,
    catalogId: r.catalog_id,
    asset_code: r.asset_code || '',
    assetCode: r.asset_code || '',
    serial_number: r.serial_number || '',
    serialNumber: r.serial_number || '',
    status: r.status || 'AVAILABLE',
    current_user_id: r.current_user_id || null,
    currentUserId: r.current_user_id || null,
    next_calibration_date: toNumOrNull(r.next_calibration_date),
    nextCalibrationDate: toNumOrNull(r.next_calibration_date),
    created_by: r.created_by || null,
    createdBy: r.created_by || null,
    created_at: toNumOrNull(r.created_at),
    createdAt: toNumOrNull(r.created_at),
    updated_at: toNumOrNull(r.updated_at),
    updatedAt: toNumOrNull(r.updated_at),
    catalog_name: r.catalog_name || '',
    catalogName: r.catalog_name || '',
    catalog_code: r.catalog_code || '',
    catalogCode: r.catalog_code || '',
    catalog_type: r.catalog_type || '',
    catalogType: r.catalog_type || '',
    version: r.version !== undefined && r.version !== null ? Number(r.version) : 1,
  };
}

function mapToolTransferRow(r: any) {
  const assetIds = parseJsonStringArray(r.tool_asset_ids);
  return {
    id: r.id,
    tool_asset_ids: assetIds,
    toolAssetIds: assetIds,
    tool_asset_id: assetIds[0] || null,
    from_user_id: r.from_user_id || null,
    fromUserId: r.from_user_id || null,
    to_user_id: r.to_user_id || '',
    toUserId: r.to_user_id || '',
    status: r.status || 'PENDING',
    request_date: toNumOrNull(r.request_date),
    requestDate: toNumOrNull(r.request_date),
    receiver_confirm_date: toNumOrNull(r.receiver_confirm_date),
    receiverConfirmDate: toNumOrNull(r.receiver_confirm_date),
    receiver_signature: r.receiver_signature || null,
    receiverSignature: r.receiver_signature || null,
    receiver_image: r.receiver_image || null,
    receiverImage: r.receiver_image || null,
    manager_approve_date: toNumOrNull(r.manager_approve_date),
    managerApproveDate: toNumOrNull(r.manager_approve_date),
    manager_signature: r.manager_signature || null,
    managerSignature: r.manager_signature || null,
    notes: r.notes || '',
  };
}

function mapToolCalibrationRow(r: any) {
  return {
    id: r.id,
    tool_asset_id: r.tool_asset_id,
    toolAssetId: r.tool_asset_id,
    assetId: r.tool_asset_id,
    request_date: toNumOrNull(r.request_date),
    requestDate: toNumOrNull(r.request_date),
    requested_by: r.requested_by || '',
    requestedBy: r.requested_by || '',
    status: r.status || 'PENDING',
    calibration_date: toNumOrNull(r.calibration_date),
    calibrationDate: toNumOrNull(r.calibration_date),
    next_calibration_date: toNumOrNull(r.next_calibration_date),
    nextCalibrationDate: toNumOrNull(r.next_calibration_date),
    certificate_url: r.certificate_url || '',
    certificateUrl: r.certificate_url || '',
    approved_by: r.approved_by || null,
    approvedBy: r.approved_by || null,
    notes: r.notes || '',
  };
}

export async function getToolCatalogs() {
  await ensureToolTables();
  const res = await query(`
    SELECT c.id, c.code, c.name, c.type, c.specifications, c.manual_markdown, c.manual_pdf_url,
           c.created_by, c.created_at, c.updated_at, c.version,
           COUNT(a.id) FILTER (WHERE a.deleted_at IS NULL)::int AS asset_count
    FROM ${SCHEMA}.tool_catalogs c
    LEFT JOIN ${SCHEMA}.tool_assets a ON a.catalog_id = c.id AND a.deleted_at IS NULL
    WHERE c.deleted_at IS NULL
    GROUP BY c.id
    ORDER BY c.name ASC, c.code ASC
  `);
  return res.rows.map(mapToolCatalogRow);
}

export async function saveToolCatalog(catalog: any, actorId?: string | null) {
  await ensureToolTables();
  const id = String(catalog.id || crypto.randomUUID()).trim();
  const code = String(catalog.code || '').trim().toUpperCase();
  const name = String(catalog.name || '').trim();
  if (!code || !name) {
    throw Object.assign(new Error('Vui lòng nhập đầy đủ Mã loại và Tên danh mục CCDC.'), { statusCode: 400 });
  }

  const now = Math.floor(Date.now() / 1000);
  const existingRes = await query(`SELECT * FROM ${SCHEMA}.tool_catalogs WHERE id = $1 LIMIT 1`, [id]);
  const existing = existingRes.rows[0] || null;
  if (existing && existing.deleted_at != null) {
    throw Object.assign(new Error('Danh mục CCDC đã bị xóa mềm.'), { statusCode: 404 });
  }

  catalog = stripTransientMediaUrlParams(catalog);
  assertNoNewBase64DataUri(catalog, existing, 'Danh mục CCDC');

  if (existing && catalog.version !== undefined && existing.version !== undefined && Number(catalog.version) !== Number(existing.version)) {
    throw Object.assign(new Error('Danh mục CCDC đã được người khác cập nhật trước đó. Vui lòng tải lại.'), { statusCode: 409 });
  }

  const dupRes = await query(
    `SELECT id, deleted_at FROM ${SCHEMA}.tool_catalogs WHERE UPPER(TRIM(code)) = UPPER($1) AND id <> $2 LIMIT 1`,
    [code, id]
  );
  if (dupRes.rows.length > 0) {
    const dupRow = dupRes.rows[0];
    throw Object.assign(
      new Error(
        dupRow.deleted_at != null
          ? `Mã loại "${code}" đã từng tồn tại trong dữ liệu đã xóa. Vui lòng dùng mã khác.`
          : `Mã loại "${code}" đã tồn tại trong Kho Tổng.`
      ),
      { statusCode: 409 }
    );
  }

  const specifications = catalog.specifications ?? catalog.specification ?? existing?.specifications ?? '';
  const manualMarkdown = catalog.manual_markdown ?? catalog.manualMarkdown ?? existing?.manual_markdown ?? null;
  const manualPdfUrl = catalog.manual_pdf_url ?? catalog.manualPdfUrl ?? existing?.manual_pdf_url ?? null;
  const createdBy = existing?.created_by || catalog.created_by || catalog.createdBy || actorId || null;

  try {
    const savedRes = await query(
      `INSERT INTO ${SCHEMA}.tool_catalogs
         (id, code, name, type, specifications, manual_markdown, manual_pdf_url, created_by, created_at, updated_at, deleted_at, version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, 1)
       ON CONFLICT (id) DO UPDATE SET
         code = EXCLUDED.code,
         name = EXCLUDED.name,
         type = EXCLUDED.type,
         specifications = EXCLUDED.specifications,
         manual_markdown = EXCLUDED.manual_markdown,
         manual_pdf_url = EXCLUDED.manual_pdf_url,
         updated_at = EXCLUDED.updated_at,
         deleted_at = NULL,
         version = COALESCE(${SCHEMA}.tool_catalogs.version, 1) + 1
       RETURNING *`,
      [
        id,
        code,
        name,
        String(catalog.type || '').trim() || 'Chung',
        specifications,
        manualMarkdown,
        manualPdfUrl,
        createdBy,
        existing?.created_at || toNumOrNull(catalog.created_at ?? catalog.createdAt) || now,
        now,
      ]
    );
    const saved = savedRes.rows[0];
    await writeAuditLog({
      userId: actorId || null,
      action: existing ? 'UPDATE_TOOL_CATALOG' : 'CREATE_TOOL_CATALOG',
      entityType: 'tool_catalog',
      entityId: id,
      oldValue: existing,
      newValue: saved || catalog,
    });
    return mapToolCatalogRow(saved);
  } catch (err: any) {
    if (err?.code === '23505') {
      throw Object.assign(new Error(`Mã loại "${code}" đã tồn tại.`), { statusCode: 409 });
    }
    throw err;
  }
}

export async function deleteToolCatalog(id: string, actorId?: string | null) {
  await ensureToolTables();
  const existingRes = await query(
    `SELECT * FROM ${SCHEMA}.tool_catalogs WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
    [id]
  );
  if (existingRes.rows.length === 0) {
    throw Object.assign(new Error('Không tìm thấy danh mục CCDC cần xóa.'), { statusCode: 404 });
  }
  const existing = existingRes.rows[0];

  const assetsCheck = await query(
    `SELECT COUNT(*)::int AS cnt FROM ${SCHEMA}.tool_assets WHERE catalog_id = $1 AND deleted_at IS NULL`,
    [id]
  );
  const activeCount = Number(assetsCheck.rows[0]?.cnt || 0);
  if (activeCount > 0) {
    throw Object.assign(
      new Error(`Không thể xóa danh mục đang có ${activeCount} tài sản vật lý hoạt động.`),
      { statusCode: 409 }
    );
  }

  const nowTs = Math.floor(Date.now() / 1000);
  await query(
    `UPDATE ${SCHEMA}.tool_catalogs SET deleted_at = $1, updated_at = $1, version = COALESCE(version, 1) + 1 WHERE id = $2 AND deleted_at IS NULL`,
    [nowTs, id]
  );
  await writeAuditLog({
    userId: actorId || null,
    action: 'SOFT_DELETE_TOOL_CATALOG',
    entityType: 'tool_catalog',
    entityId: id,
    oldValue: existing,
    newValue: { deleted_at: nowTs },
  });
  return { success: true };
}

export async function getToolAssets() {
  await ensureToolTables();
  const res = await query(`
    SELECT a.id, a.catalog_id, a.asset_code, a.serial_number, a.current_user_id, a.next_calibration_date,
           a.status, a.created_at, a.updated_at, a.created_by, a.version,
           c.name AS catalog_name, c.code AS catalog_code, c.type AS catalog_type
    FROM ${SCHEMA}.tool_assets a
    LEFT JOIN ${SCHEMA}.tool_catalogs c ON a.catalog_id = c.id AND c.deleted_at IS NULL
    WHERE a.deleted_at IS NULL
    ORDER BY a.created_at DESC NULLS LAST, a.asset_code ASC
  `);
  return res.rows.map(mapToolAssetRow);
}

export async function getToolAssetsByCatalog(catalogId: string) {
  await ensureToolTables();
  const res = await query(
    `SELECT a.id, a.catalog_id, a.asset_code, a.serial_number, a.current_user_id, a.next_calibration_date,
            a.status, a.created_at, a.updated_at, a.created_by, a.version,
            c.name AS catalog_name, c.code AS catalog_code, c.type AS catalog_type
     FROM ${SCHEMA}.tool_assets a
     LEFT JOIN ${SCHEMA}.tool_catalogs c ON a.catalog_id = c.id AND c.deleted_at IS NULL
     WHERE a.catalog_id = $1 AND a.deleted_at IS NULL
     ORDER BY a.created_at DESC NULLS LAST, a.asset_code ASC`,
    [catalogId]
  );
  return res.rows.map(mapToolAssetRow);
}

export async function saveToolAsset(asset: any, actorId?: string | null) {
  await ensureToolTables();
  const id = String(asset.id || crypto.randomUUID()).trim();
  const catalogId = String(asset.catalog_id || asset.catalogId || '').trim();
  const assetCode = String(asset.asset_code || asset.assetCode || '').trim().toUpperCase();
  if (!catalogId || !assetCode) {
    throw Object.assign(new Error('Vui lòng cung cấp Danh mục và Mã tài sản (Asset Tag).'), { statusCode: 400 });
  }

  const catalogRes = await query(
    `SELECT id, code, name, type FROM ${SCHEMA}.tool_catalogs WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
    [catalogId]
  );
  if (catalogRes.rows.length === 0) {
    throw Object.assign(new Error('Danh mục CCDC gốc không tồn tại hoặc đã bị xóa.'), { statusCode: 404 });
  }
  const catRow = catalogRes.rows[0];

  const now = Math.floor(Date.now() / 1000);
  const existingRes = await query(`SELECT * FROM ${SCHEMA}.tool_assets WHERE id = $1 LIMIT 1`, [id]);
  const existing = existingRes.rows[0] || null;
  if (existing && existing.deleted_at != null) {
    throw Object.assign(new Error('Thiết bị CCDC đã bị xóa mềm.'), { statusCode: 404 });
  }

  asset = stripTransientMediaUrlParams(asset);
  assertNoNewBase64DataUri(asset, existing, 'Thiết bị CCDC');

  if (existing && asset.version !== undefined && existing.version !== undefined && Number(asset.version) !== Number(existing.version)) {
    throw Object.assign(new Error('Thiết bị CCDC đã được người khác cập nhật trước đó. Vui lòng tải lại.'), { statusCode: 409 });
  }

  const dupRes = await query(
    `SELECT id, deleted_at FROM ${SCHEMA}.tool_assets WHERE UPPER(TRIM(asset_code)) = UPPER($1) AND id <> $2 LIMIT 1`,
    [assetCode, id]
  );
  if (dupRes.rows.length > 0) {
    const dupRow = dupRes.rows[0];
    throw Object.assign(
      new Error(
        dupRow.deleted_at != null
          ? `Mã tài sản "${assetCode}" đã từng tồn tại trong dữ liệu đã xóa. Vui lòng dùng mã khác.`
          : `Mã tài sản "${assetCode}" đã tồn tại.`
      ),
      { statusCode: 409 }
    );
  }

  const rawOwner = asset.current_user_id !== undefined ? asset.current_user_id : asset.currentUserId;
  const normalizedOwner =
    rawOwner === undefined
      ? existing?.current_user_id || null
      : !rawOwner || String(rawOwner).toUpperCase().trim() === 'KHO_TONG'
        ? null
        : String(rawOwner).trim();
  const nextCalibDate =
    asset.next_calibration_date !== undefined || asset.nextCalibrationDate !== undefined
      ? toNumOrNull(asset.next_calibration_date ?? asset.nextCalibrationDate)
      : toNumOrNull(existing?.next_calibration_date);
  const status = String(asset.status || existing?.status || (normalizedOwner ? 'IN_USE' : 'AVAILABLE')).trim().toUpperCase();
  const serialNumber = asset.serial_number ?? asset.serialNumber ?? existing?.serial_number ?? null;
  const createdBy = existing?.created_by || asset.created_by || asset.createdBy || actorId || null;

  try {
    const savedRes = await query(
      `INSERT INTO ${SCHEMA}.tool_assets
         (id, catalog_id, asset_code, serial_number, current_user_id, next_calibration_date, status, created_at, updated_at, created_by, deleted_at, version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, 1)
       ON CONFLICT (id) DO UPDATE SET
         catalog_id = EXCLUDED.catalog_id,
         asset_code = EXCLUDED.asset_code,
         serial_number = EXCLUDED.serial_number,
         current_user_id = EXCLUDED.current_user_id,
         next_calibration_date = EXCLUDED.next_calibration_date,
         status = EXCLUDED.status,
         updated_at = EXCLUDED.updated_at,
         deleted_at = NULL,
         version = COALESCE(${SCHEMA}.tool_assets.version, 1) + 1
       RETURNING *`,
      [
        id,
        catalogId,
        assetCode,
        serialNumber ? String(serialNumber).trim() : null,
        normalizedOwner,
        nextCalibDate,
        status,
        existing?.created_at || toNumOrNull(asset.created_at ?? asset.createdAt) || now,
        now,
        createdBy,
      ]
    );
    const saved = savedRes.rows[0];
    await writeAuditLog({
      userId: actorId || null,
      action: existing ? 'UPDATE_TOOL_ASSET' : 'CREATE_TOOL_ASSET',
      entityType: 'tool_asset',
      entityId: id,
      oldValue: existing,
      newValue: saved || asset,
    });
    return mapToolAssetRow({
      ...saved,
      catalog_code: catRow.code,
      catalog_name: catRow.name,
      catalog_type: catRow.type,
    });
  } catch (err: any) {
    if (err?.code === '23505') {
      throw Object.assign(new Error(`Mã tài sản "${assetCode}" đã tồn tại.`), { statusCode: 409 });
    }
    throw err;
  }
}

export async function deleteToolAsset(id: string, actorId?: string | null) {
  await ensureToolTables();
  const existingRes = await query(
    `SELECT * FROM ${SCHEMA}.tool_assets WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
    [id]
  );
  if (existingRes.rows.length === 0) {
    throw Object.assign(new Error('Không tìm thấy tài sản CCDC cần xóa.'), { statusCode: 404 });
  }
  const existing = existingRes.rows[0];
  const nowTs = Math.floor(Date.now() / 1000);
  await query(
    `UPDATE ${SCHEMA}.tool_assets SET deleted_at = $1, updated_at = $1, version = COALESCE(version, 1) + 1 WHERE id = $2 AND deleted_at IS NULL`,
    [nowTs, id]
  );
  await writeAuditLog({
    userId: actorId || null,
    action: 'SOFT_DELETE_TOOL_ASSET',
    entityType: 'tool_asset',
    entityId: id,
    oldValue: existing,
    newValue: { deleted_at: nowTs },
  });
  return { success: true };
}

export async function getToolTransfers(assetId: string) {
  await ensureToolTables();
  const res = await query(
    `SELECT id, tool_asset_ids, from_user_id, to_user_id, status, request_date,
            receiver_confirm_date, receiver_signature, receiver_image,
            manager_approve_date, manager_signature, notes
     FROM ${SCHEMA}.tool_transfers
     WHERE tool_asset_ids ? $1
     ORDER BY request_date DESC NULLS LAST, id DESC`,
    [assetId]
  );
  return res.rows.map(mapToolTransferRow);
}

function actorMatchesTargetUser(actorUser: any, actorId: string | null | undefined, targetUserId: string | null | undefined): boolean {
  const cleanTarget = String(targetUserId || '').trim().toLowerCase();
  if (!cleanTarget || cleanTarget === 'kho_tong') return false;
  const candidates = [
    actorId,
    actorUser?.id,
    actorUser?.username,
    actorUser?.msnv,
    actorUser?.email,
  ]
    .map((v) => String(v || '').trim().toLowerCase())
    .filter(Boolean);
  return candidates.includes(cleanTarget);
}

export async function saveToolTransfer(
  transfer: any,
  actorId?: string | null,
  options?: { actorCanManage?: boolean; actorUser?: any }
) {
  await ensureToolTables();
  const actorCanManage = Boolean(options?.actorCanManage);
  const actorUser = options?.actorUser || null;
  const id = String(transfer.id || `TRF_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`).trim();
  const now = Math.floor(Date.now() / 1000);

  const existingRes = await query(`SELECT * FROM ${SCHEMA}.tool_transfers WHERE id = $1 LIMIT 1`, [id]);
  const existing = existingRes.rows[0] || null;

  transfer = stripTransientMediaUrlParams(transfer);
  // Tolerate pre-existing legacy signatures while strictly blocking any newly submitted Base64 payloads
  assertNoNewBase64DataUri(transfer, existing, 'Luân chuyển CCDC');

  if (!existing) {
    // STEP 1: Create PENDING transfer request WITHOUT transferring ownership yet
    const assetIds = parseJsonStringArray(
      transfer.tool_asset_ids ?? transfer.toolAssetIds ?? (transfer.tool_asset_id || transfer.assetId ? [transfer.tool_asset_id || transfer.assetId] : [])
    );
    if (assetIds.length === 0) {
      throw Object.assign(new Error('Vui lòng chọn ít nhất một thiết bị CCDC để tạo phiếu luân chuyển.'), { statusCode: 400 });
    }

    const rawToUser = String(transfer.to_user_id ?? transfer.toUserId ?? '').trim();
    if (!rawToUser) {
      throw Object.assign(new Error('Vui lòng chọn Người nhận hoặc Thu hồi về Kho Tổng.'), { statusCode: 400 });
    }
    const toUserId = rawToUser.toUpperCase() === 'KHO' || rawToUser.toUpperCase() === 'KHO_TONG' ? 'KHO_TONG' : rawToUser;
    const fromUserId = String(transfer.from_user_id ?? transfer.fromUserId ?? actorId ?? '').trim() || null;

    const validAssetsRes = await query(
      `SELECT id FROM ${SCHEMA}.tool_assets WHERE id = ANY($1::text[]) AND deleted_at IS NULL`,
      [assetIds]
    );
    if (validAssetsRes.rows.length !== assetIds.length) {
      throw Object.assign(new Error('Một hoặc nhiều thiết bị được chọn không tồn tại hoặc đã bị xóa.'), { statusCode: 404 });
    }

    const reqDate = toNumOrNull(transfer.request_date ?? transfer.requestDate) || now;
    const savedRes = await query(
      `INSERT INTO ${SCHEMA}.tool_transfers
         (id, tool_asset_ids, from_user_id, to_user_id, status, request_date,
          receiver_confirm_date, receiver_signature, receiver_image,
          manager_approve_date, manager_signature, notes)
       VALUES ($1, $2::jsonb, $3, $4, 'PENDING', $5, NULL, NULL, NULL, NULL, NULL, $6)
       RETURNING *`,
      [id, JSON.stringify(assetIds), fromUserId, toUserId, reqDate, transfer.notes || null]
    );
    const saved = savedRes.rows[0];
    await writeAuditLog({
      userId: actorId || null,
      action: 'CREATE_TOOL_TRANSFER',
      entityType: 'tool_transfer',
      entityId: id,
      newValue: saved,
    });
    return mapToolTransferRow(saved);
  }

  // Existing transfer state transitions
  const currentStatus = String(existing.status || 'PENDING').toUpperCase().trim();
  if (currentStatus === 'APPROVED') {
    throw Object.assign(new Error('Phiếu luân chuyển đã hoàn tất phê duyệt (APPROVED), không thể chỉnh sửa.'), { statusCode: 403 });
  }

  const existingAssetIds = parseJsonStringArray(existing.tool_asset_ids);
  const incomingStatus = String(transfer.status || currentStatus).toUpperCase().trim();
  const isManagerApprovalAttempt =
    incomingStatus === 'APPROVED' ||
    Boolean(transfer.manager_approve_date ?? transfer.managerApproveDate) ||
    Boolean(transfer.manager_signature ?? transfer.managerSignature);

  if (isManagerApprovalAttempt) {
    // STEP 2B: Manager approves -> commit ownership change on all assets
    if (!actorCanManage) {
      throw Object.assign(new Error('Từ chối truy cập: Chỉ Quản lý CCDC mới có quyền phê duyệt quyết định luân chuyển.'), { statusCode: 403 });
    }
    const receiverConfirmedAt =
      toNumOrNull(existing.receiver_confirm_date) ||
      toNumOrNull(transfer.receiver_confirm_date ?? transfer.receiverConfirmDate);
    const receiverSignature =
      existing.receiver_signature || transfer.receiver_signature || transfer.receiverSignature || null;
    if (!receiverConfirmedAt || !receiverSignature) {
      throw Object.assign(new Error('Phiếu luân chuyển phải có xác nhận ký nhận của người nhận trước khi Quản lý phê duyệt.'), { statusCode: 400 });
    }
    const managerSignature = String(transfer.manager_signature ?? transfer.managerSignature ?? '').trim();
    if (!managerSignature) {
      throw Object.assign(new Error('Vui lòng ký tên quản lý để phê duyệt luân chuyển.'), { statusCode: 400 });
    }
    const managerApproveDate = toNumOrNull(transfer.manager_approve_date ?? transfer.managerApproveDate) || now;

    const savedRes = await query(
      `UPDATE ${SCHEMA}.tool_transfers
       SET status = 'APPROVED',
           manager_approve_date = $1,
           manager_signature = $2,
           notes = COALESCE($3, notes)
       WHERE id = $4
       RETURNING *`,
      [managerApproveDate, managerSignature, transfer.notes ?? null, id]
    );
    const saved = savedRes.rows[0];

    const isReturnToWarehouse = String(existing.to_user_id || '').toUpperCase().trim() === 'KHO_TONG';
    const nextOwner = isReturnToWarehouse ? null : existing.to_user_id;
    const nextAssetStatus = isReturnToWarehouse ? 'AVAILABLE' : 'IN_USE';

    if (existingAssetIds.length > 0) {
      await query(
        `UPDATE ${SCHEMA}.tool_assets
         SET current_user_id = $1,
             status = $2,
             updated_at = $3,
             version = COALESCE(version, 1) + 1
         WHERE id = ANY($4::text[]) AND deleted_at IS NULL`,
        [nextOwner, nextAssetStatus, now, existingAssetIds]
      );
    }

    await writeAuditLog({
      userId: actorId || null,
      action: 'APPROVE_TOOL_TRANSFER',
      entityType: 'tool_transfer',
      entityId: id,
      oldValue: existing,
      newValue: { ...saved, updatedAssetIds: existingAssetIds, nextOwner, nextAssetStatus },
    });
    return mapToolTransferRow(saved);
  }

  // STEP 2A: Receiver signs confirmation -> remains PENDING until Manager approves
  const isWarehouseReturn = String(existing.to_user_id || '').toUpperCase().trim() === 'KHO_TONG';
  const isRecipient = actorMatchesTargetUser(actorUser, actorId, existing.to_user_id);
  if (!isRecipient && !(isWarehouseReturn && actorCanManage)) {
    throw Object.assign(
      new Error('Từ chối truy cập: Chỉ người nhận được chỉ định (hoặc Quản lý khi thu hồi về Kho Tổng) mới có thể ký xác nhận.'),
      { statusCode: 403 }
    );
  }

  const receiverSignature = String(transfer.receiver_signature ?? transfer.receiverSignature ?? '').trim();
  if (!receiverSignature) {
    throw Object.assign(new Error('Bắt buộc phải ký tên xác nhận đã nhận đủ thiết bị!'), { statusCode: 400 });
  }
  const receiverImage = transfer.receiver_image ?? transfer.receiverImage ?? existing.receiver_image ?? null;
  const receiverConfirmDate = toNumOrNull(transfer.receiver_confirm_date ?? transfer.receiverConfirmDate) || now;

  const savedRes = await query(
    `UPDATE ${SCHEMA}.tool_transfers
     SET receiver_confirm_date = $1,
         receiver_signature = $2,
         receiver_image = $3,
         notes = COALESCE($4, notes),
         status = 'PENDING'
     WHERE id = $5
     RETURNING *`,
    [receiverConfirmDate, receiverSignature, receiverImage, transfer.notes ?? null, id]
  );
  const saved = savedRes.rows[0];

  await writeAuditLog({
    userId: actorId || null,
    action: 'CONFIRM_TOOL_TRANSFER_RECEIPT',
    entityType: 'tool_transfer',
    entityId: id,
    oldValue: existing,
    newValue: saved,
  });
  return mapToolTransferRow(saved);
}

export async function getToolCalibrations(assetId: string) {
  await ensureToolTables();
  const res = await query(
    `SELECT id, tool_asset_id, request_date, requested_by, status,
            calibration_date, next_calibration_date, certificate_url, approved_by, notes
     FROM ${SCHEMA}.tool_calibrations
     WHERE tool_asset_id = $1
     ORDER BY request_date DESC NULLS LAST, id DESC`,
    [assetId]
  );
  return res.rows.map(mapToolCalibrationRow);
}

export async function saveToolCalibration(
  calib: any,
  actorId?: string | null,
  options?: { actorCanManage?: boolean }
) {
  await ensureToolTables();
  const actorCanManage = Boolean(options?.actorCanManage);
  const id = String(calib.id || `CAL_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`).trim();
  const now = Math.floor(Date.now() / 1000);
  const existingRes = await query(`SELECT * FROM ${SCHEMA}.tool_calibrations WHERE id = $1 LIMIT 1`, [id]);
  const existing = existingRes.rows[0] || null;

  const toolAssetId = String(calib.tool_asset_id || calib.toolAssetId || calib.assetId || existing?.tool_asset_id || '').trim();
  if (!toolAssetId) {
    throw Object.assign(new Error('Thiếu mã định danh tài sản cần hiệu chuẩn.'), { statusCode: 400 });
  }

  const assetCheck = await query(
    `SELECT id FROM ${SCHEMA}.tool_assets WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
    [toolAssetId]
  );
  if (assetCheck.rows.length === 0) {
    throw Object.assign(new Error('Thiết bị CCDC cần hiệu chuẩn không tồn tại hoặc đã bị xóa.'), { statusCode: 404 });
  }

  calib = stripTransientMediaUrlParams(calib);
  assertNoNewBase64DataUri(calib, existing, 'Hiệu chuẩn CCDC');

  if (!existing) {
    const requestedBy = String(calib.requested_by || calib.requestedBy || actorId || '').trim();
    if (!requestedBy) {
      throw Object.assign(new Error('Thiếu thông tin người yêu cầu hiệu chuẩn.'), { statusCode: 400 });
    }
    const requestDate = toNumOrNull(calib.request_date ?? calib.requestDate) || now;
    const savedRes = await query(
      `INSERT INTO ${SCHEMA}.tool_calibrations
         (id, tool_asset_id, request_date, requested_by, status, calibration_date, next_calibration_date, certificate_url, approved_by, notes)
       VALUES ($1, $2, $3, $4, 'PENDING', NULL, NULL, $5, NULL, $6)
       RETURNING *`,
      [id, toolAssetId, requestDate, requestedBy, calib.certificate_url ?? calib.certificateUrl ?? null, calib.notes || '']
    );
    const saved = savedRes.rows[0];
    await writeAuditLog({
      userId: actorId || null,
      action: 'REQUEST_TOOL_CALIBRATION',
      entityType: 'tool_calibration',
      entityId: id,
      newValue: saved,
    });
    return mapToolCalibrationRow(saved);
  }

  if (String(existing.status || '').toUpperCase().trim() === 'COMPLETED') {
    throw Object.assign(new Error('Phiếu hiệu chuẩn đã hoàn tất (COMPLETED), không thể chỉnh sửa.'), { statusCode: 403 });
  }

  const nextStatus = String(calib.status || existing.status || 'PENDING').toUpperCase().trim();
  if (nextStatus === 'COMPLETED') {
    if (!actorCanManage) {
      throw Object.assign(new Error('Từ chối truy cập: Chỉ Quản lý CCDC mới có quyền duyệt hoàn tất hiệu chuẩn.'), { statusCode: 403 });
    }
    const nextCalibDate = toNumOrNull(calib.next_calibration_date ?? calib.nextCalibrationDate ?? calib.nextDueDate);
    if (!nextCalibDate) {
      throw Object.assign(new Error('Vui lòng thiết lập ngày hiệu chuẩn tiếp theo.'), { statusCode: 400 });
    }
    const calibDate = toNumOrNull(calib.calibration_date ?? calib.calibrationDate) || now;
    const approvedBy = actorId || calib.approved_by || calib.approvedBy || null;
    const certUrl = calib.certificate_url ?? calib.certificateUrl ?? existing.certificate_url ?? null;

    const savedRes = await query(
      `UPDATE ${SCHEMA}.tool_calibrations
       SET status = 'COMPLETED',
           calibration_date = $1,
           next_calibration_date = $2,
           certificate_url = $3,
           approved_by = $4,
           notes = $5
       WHERE id = $6
       RETURNING *`,
      [calibDate, nextCalibDate, certUrl, approvedBy, calib.notes ?? existing.notes ?? '', id]
    );
    const saved = savedRes.rows[0];

    await query(
      `UPDATE ${SCHEMA}.tool_assets
       SET next_calibration_date = $1,
           updated_at = $2,
           version = COALESCE(version, 1) + 1
       WHERE id = $3 AND deleted_at IS NULL`,
      [nextCalibDate, now, toolAssetId]
    );

    await writeAuditLog({
      userId: actorId || null,
      action: 'COMPLETE_TOOL_CALIBRATION',
      entityType: 'tool_calibration',
      entityId: id,
      oldValue: existing,
      newValue: saved,
    });
    return mapToolCalibrationRow(saved);
  }

  const savedRes = await query(
    `UPDATE ${SCHEMA}.tool_calibrations
     SET certificate_url = COALESCE($1, certificate_url),
         notes = COALESCE($2, notes)
     WHERE id = $3
     RETURNING *`,
    [calib.certificate_url ?? calib.certificateUrl ?? null, calib.notes ?? null, id]
  );
  const saved = savedRes.rows[0];
  await writeAuditLog({
    userId: actorId || null,
    action: 'UPDATE_TOOL_CALIBRATION',
    entityType: 'tool_calibration',
    entityId: id,
    oldValue: existing,
    newValue: saved,
  });
  return mapToolCalibrationRow(saved);
}


// --- SUPPLIER STATS & DETAILS API ---
export async function getSupplierStats(name: string) {
  const cleanKey = normalizeSupplierKey(name);
  if (!cleanKey) {
    return {
      totalReports: 0,
      passedReports: 0,
      failedReports: 0,
      passRate: 0,
      defectRate: 0,
      pass_rate: 0,
      defect_rate: 0,
      total_pos: 0,
    };
  }
  const res = await query(`
    SELECT 
      COUNT(*)::int as total,
      COUNT(*) FILTER (WHERE UPPER(COALESCE(status,'')) IN ('APPROVED','COMPLETED','VERIFIED','PASSED','PASS','LOCKED'))::int as passed,
      COUNT(*) FILTER (WHERE UPPER(COALESCE(status,'')) IN ('REJECTED','FLAGGED','FAILED','REJECT'))::int as failed
    FROM ${SCHEMA}.inspections
    WHERE (
      LOWER(TRIM(REGEXP_REPLACE(COALESCE(ma_nha_may, ''), '[[:space:]]+', ' ', 'g'))) = $1
      OR LOWER(TRIM(REGEXP_REPLACE(COALESCE(workshop, ''), '[[:space:]]+', ' ', 'g'))) = $1
    )
      AND deleted_at IS NULL
      AND COALESCE(UPPER(status), '') <> 'DELETED'
  `, [cleanKey]);
  
  const row = res.rows[0] || { total: 0, passed: 0, failed: 0 };
  const total = row.total || 0;
  const passed = row.passed || 0;
  const failed = row.failed || 0;
  const passRate = total > 0 ? Math.round((passed / total) * 100) : 0;
  const defectRate = total > 0 ? Math.round((failed / total) * 100) : 0;
  return {
    totalReports: total,
    passedReports: passed,
    failedReports: failed,
    passRate,
    defectRate,
    pass_rate: passRate,
    defect_rate: defectRate,
    total_pos: total,
  };
}

export async function getSupplierInspections(name: string) {
  const cleanKey = normalizeSupplierKey(name);
  if (!cleanKey) return [];
  const res = await query(`
    SELECT id, type, po_number, ma_ct, ten_ct, ten_hang_muc, ma_nha_may as supplier, workshop, status, date, score, created_at
    FROM ${SCHEMA}.inspections
    WHERE (
      LOWER(TRIM(REGEXP_REPLACE(COALESCE(ma_nha_may, ''), '[[:space:]]+', ' ', 'g'))) = $1
      OR LOWER(TRIM(REGEXP_REPLACE(COALESCE(workshop, ''), '[[:space:]]+', ' ', 'g'))) = $1
    )
      AND deleted_at IS NULL
      AND COALESCE(UPPER(status), '') <> 'DELETED'
    ORDER BY created_at DESC NULLS LAST
    LIMIT 100
  `, [cleanKey]);
  return res.rows;
}

export async function getSupplierMaterials(name: string) {
  const cleanKey = normalizeSupplierKey(name);
  if (!cleanKey) return [];
  const res = await query(`
    SELECT DISTINCT ten_hang_muc, po_number, ma_ct, ten_ct
    FROM ${SCHEMA}.inspections
    WHERE (
      LOWER(TRIM(REGEXP_REPLACE(COALESCE(ma_nha_may, ''), '[[:space:]]+', ' ', 'g'))) = $1
      OR LOWER(TRIM(REGEXP_REPLACE(COALESCE(workshop, ''), '[[:space:]]+', ' ', 'g'))) = $1
    )
      AND ten_hang_muc IS NOT NULL
      AND deleted_at IS NULL
      AND COALESCE(UPPER(status), '') <> 'DELETED'
    LIMIT 100
  `, [cleanKey]);
  return res.rows;
}









export async function manualAssignInspectionBooking(inspectionId: string, bookingId: string, bookingCode: string, actor: any) {
  if (!actor || (actor.role !== 'ADMIN' && actor.role !== 'MANAGER')) {
    throw Object.assign(new Error('Chỉ có Quản lý (MANAGER) hoặc Admin mới có quyền gán mã Book QC thủ công.'), { statusCode: 403 });
  }

  const existingRes = await query(`SELECT id, type, booking_id, booking_code FROM ${SCHEMA}.inspections WHERE id = $1 LIMIT 1`, [inspectionId]);
  const row = existingRes.rows[0];
  if (!row) {
    throw Object.assign(new Error('Không tìm thấy phiếu kiểm tra.'), { statusCode: 404 });
  }

  const oldBookingId = row.booking_id;
  const oldBookingCode = row.booking_code;

  await query(
    `UPDATE ${SCHEMA}.inspections
     SET booking_id = $2,
         booking_code = $3,
         inspection_location_type = CASE WHEN COALESCE($2, '') <> '' OR COALESCE($3, '') <> '' THEN 'BOOKING' ELSE inspection_location_type END,
         aatn_workshop = CASE WHEN COALESCE($2, '') <> '' OR COALESCE($3, '') <> '' THEN NULL ELSE aatn_workshop END,
         version = version + 1,
         updated_at = EXTRACT(EPOCH FROM NOW())
     WHERE id = $1`,
    [inspectionId, bookingId || null, bookingCode || null]
  );

  for (const t of ['iqc', 'pqc', 'sqc_vt', 'sqc_btp', 'sqc_tp', 'sqc_mat', 'fqc', 'fsr', 'step', 'spr', 'site']) {
    await query(
      `UPDATE ${SCHEMA}."forms_${t}" SET 
        booking_id = $2, 
        booking_code = $3, 
        version = version + 1, 
        updated_at = EXTRACT(EPOCH FROM NOW()),
        data = CASE 
          WHEN data IS NOT NULL AND data != '' 
          THEN (data::jsonb || jsonb_build_object(
            'booking_id', $2::text,
            'booking_code', $3::text,
            'bookingId', $2::text,
            'bookingCode', $3::text,
            'inspectionLocationType', CASE WHEN COALESCE($2, '') <> '' OR COALESCE($3, '') <> '' THEN 'BOOKING' ELSE COALESCE(data::jsonb->>'inspectionLocationType', 'BOOKING') END,
            'aatnWorkshop', CASE WHEN COALESCE($2, '') <> '' OR COALESCE($3, '') <> '' THEN '' ELSE COALESCE(data::jsonb->>'aatnWorkshop', '') END
          ))::text 
          ELSE data 
        END
       WHERE id = $1`,
      [inspectionId, bookingId || null, bookingCode || null]
    ).catch(() => {});
  }

  await writeAuditLog({
    userId: actor.id || actor.email,
    action: 'MANUAL_ASSIGN_SQC_BOOKING',
    entityType: 'INSPECTION',
    entityId: inspectionId,
    oldValue: { booking_id: oldBookingId, booking_code: oldBookingCode },
    newValue: { booking_id: bookingId, booking_code: bookingCode }
  });

  await syncInspectionTraceabilityIndex(inspectionId).catch(() => {});

  return getInspectionById(inspectionId);
}
