import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SubcontractorBooking, Workshop } from '../types';
import { fetchSubcontractorBookings, fetchWorkshops } from '../services/apiService';
import { Combobox, ComboboxOption } from '../src/components/qms';
import { formatUnixToGmt7Ymd } from '../src/utils/bookingDocuments';
import {
  AATN_FACTORY_BOOKING_SENTINEL,
  buildAatnWorkshopOptions,
  normalizeSqcLocationType,
} from '../src/utils/sqcLocation';
import {
  areBookingAndSqcSuppliersCompatible,
  collectBookingAllPoTokens,
  extractSupplierIdentityCore,
  formatBookingPoSummary,
  normalizePoCompareKey,
  splitPoTokens,
} from '../src/utils/poTokens';
import {
  AlertCircle,
  AlertTriangle,
  Box,
  Building2,
  Calendar,
  CheckCircle2,
  Factory,
  Link2,
  MapPin,
  RefreshCw,
  Sparkles,
  Unlink,
  UserCheck,
  X,
} from 'lucide-react';

interface BookingSelectorFieldProps {
  bookingId?: string;
  bookingCode?: string;
  sqcType: 'SQC_VT' | 'SQC_BTP' | 'SQC_TP';
  currentPoNumber?: string;
  currentSupplierName?: string;
  disabled?: boolean;
  inspectionLocationType?: 'BOOKING' | 'AATN_FACTORY';
  aatnWorkshop?: string;
  workshops?: Workshop[];
  allowAatnFactory?: boolean;
  onSelectBooking: (booking: SubcontractorBooking) => void;
  onClearBooking: () => void;
  onSelectAatnFactory?: () => void;
  onChangeAatnWorkshop?: (workshopName: string) => void;
}

const STATUS_PRIORITY: Record<string, number> = {
  ASSIGNED: 1,
  IN_PROGRESS: 2,
  PENDING: 3,
  RETURNED_FOR_SUPPLEMENT: 4,
  COMPLETED: 5,
};

const STATUS_LABELS: Record<string, string> = {
  PENDING: 'Chờ phân công',
  ASSIGNED: 'Đã giao QC',
  IN_PROGRESS: 'Đang kiểm tra',
  RETURNED_FOR_SUPPLEMENT: 'Cần bổ sung / Kiểm lại',
  COMPLETED: 'Đã nghiệm thu',
};

const SQC_TYPE_LABELS: Record<string, string> = {
  SQC_VT: 'SQC-VT · Vật tư',
  SQC_BTP: 'SQC-BTP · Bán thành phẩm',
  SQC_TP: 'SQC-TP · Thành phẩm',
};

function normalizeSqcType(raw?: string | null): 'SQC_VT' | 'SQC_BTP' | 'SQC_TP' | string {
  const upper = String(raw || 'SQC_BTP').toUpperCase().trim();
  if (upper === 'SQC_MAT') return 'SQC_VT';
  return upper;
}

function formatDisplayYmdToVi(ymd: string): string {
  const parts = ymd.split('-');
  if (parts.length !== 3) return ymd;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

export const BookingSelectorField: React.FC<BookingSelectorFieldProps> = ({
  bookingId,
  bookingCode,
  sqcType,
  currentPoNumber,
  currentSupplierName,
  disabled = false,
  inspectionLocationType,
  aatnWorkshop,
  workshops: propWorkshops = [],
  allowAatnFactory,
  onSelectBooking,
  onClearBooking,
  onSelectAatnFactory,
  onChangeAatnWorkshop,
}) => {
  const [bookings, setBookings] = useState<SubcontractorBooking[]>([]);
  const [fetchedWorkshops, setFetchedWorkshops] = useState<Workshop[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dismissedPoKey, setDismissedPoKey] = useState<string>('');
  const mountedRef = useRef(true);

  const aatnAllowed = allowAatnFactory ?? (sqcType === 'SQC_BTP' || sqcType === 'SQC_TP');
  const isAatnMode = aatnAllowed && normalizeSqcLocationType(inspectionLocationType) === 'AATN_FACTORY';

  const loadBookings = useCallback(async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const res: any = await fetchSubcontractorBookings();
      const extracted = Array.isArray(res)
        ? res
        : Array.isArray(res?.bookings)
          ? res.bookings
          : [];
      if (mountedRef.current) {
        setBookings(extracted);
      }
    } catch (err: any) {
      console.warn('Không thể tải danh sách Mã Book QC:', err);
      if (mountedRef.current) {
        const msg =
          err?.status === 403
            ? 'Tài khoản chưa được cấp quyền xem lịch Book QC (M03).'
            : err?.message || 'Không thể tải danh sách Mã Book QC từ máy chủ.';
        setLoadError(msg);
      }
    } finally {
      if (mountedRef.current) {
        setIsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadBookings();
    if (aatnAllowed && propWorkshops.length === 0) {
      void fetchWorkshops().then((wsList) => {
        if (mountedRef.current && Array.isArray(wsList)) {
          setFetchedWorkshops(wsList);
        }
      });
    }
    return () => {
      mountedRef.current = false;
    };
  }, [loadBookings, aatnAllowed, propWorkshops.length]);

  const sortedBookings = useMemo(() => {
    const normalizedTarget = normalizeSqcType(sqcType);
    return bookings
      .filter((b) => String(b.status || '').toUpperCase() !== 'CANCELLED')
      .slice()
      .sort((a, b) => {
        const aTypeMatch = normalizeSqcType(a.sqcType) === normalizedTarget ? 0 : 1;
        const bTypeMatch = normalizeSqcType(b.sqcType) === normalizedTarget ? 0 : 1;
        if (aTypeMatch !== bTypeMatch) return aTypeMatch - bTypeMatch;

        const aPrio = STATUS_PRIORITY[String(a.status || '').toUpperCase()] ?? 9;
        const bPrio = STATUS_PRIORITY[String(b.status || '').toUpperCase()] ?? 9;
        if (aPrio !== bPrio) return aPrio - bPrio;

        return (b.requestedDate || b.createdAt || 0) - (a.requestedDate || a.createdAt || 0);
      });
  }, [bookings, sqcType]);

  const selectedBooking = useMemo(() => {
    if (!bookingId && !bookingCode) return null;
    const codeLower = String(bookingCode || '').trim().toLowerCase();
    return (
      sortedBookings.find(
        (b) =>
          (bookingId && b.id === bookingId) ||
          (codeLower && String(b.bookingCode || '').trim().toLowerCase() === codeLower)
      ) || null
    );
  }, [sortedBookings, bookingId, bookingCode]);

  const effectiveWorkshops = propWorkshops.length > 0 ? propWorkshops : fetchedWorkshops;
  const aatnWorkshopOptions = useMemo<ComboboxOption<string>[]>(() => {
    return buildAatnWorkshopOptions(effectiveWorkshops).map((opt) => ({
      value: opt.value,
      label: opt.label,
      description: opt.description,
    }));
  }, [effectiveWorkshops]);

  const options: ComboboxOption<string>[] = useMemo(() => {
    const bookingOpts: ComboboxOption<string>[] = sortedBookings.map((b) => {
      const batchTag =
        b.totalBatchesForPo && b.totalBatchesForPo > 1 && b.batchNumber
          ? ` (Đợt ${b.batchNumber}/${b.totalBatchesForPo})`
          : '';
      const poSum = formatBookingPoSummary(b);
      const poTag =
        poSum.additionalCount > 0
          ? `${poSum.primaryPo} (+${poSum.additionalCount})`
          : poSum.primaryPo || b.poNumber || '—';
      const dateText = b.requestedDate ? formatDisplayYmdToVi(formatUnixToGmt7Ymd(b.requestedDate)) : '—';
      const statusLabel = STATUS_LABELS[String(b.status || '').toUpperCase()] || b.status || '';
      const normType = normalizeSqcType(b.sqcType);
      const typeLabel = SQC_TYPE_LABELS[normType] || normType;

      const descParts = [
        typeLabel,
        poSum.allPos.length > 0 ? `PO: ${poSum.allPos.join(', ')}` : null,
        b.assignedQcName ? `QC: ${b.assignedQcName}` : 'Chưa giao QC',
        b.requesterName ? `Book: ${b.requesterName}` : null,
      ].filter(Boolean);

      return {
        value: b.id,
        label: `${b.bookingCode}${batchTag} · PO ${poTag} · ${b.supplierName || '—'} · ${dateText}${statusLabel ? ` (${statusLabel})` : ''}`,
        description: descParts.join(' · '),
      };
    });

    if (!aatnAllowed) return bookingOpts;

    return [
      {
        value: AATN_FACTORY_BOOKING_SENTINEL,
        label: 'Nghiệm thu tại nhà máy AATN (Không qua Book QC)',
        description: 'Hàng giao thẳng về nhà máy AA Tây Ninh · Gỡ Mã Book QC và bắt buộc chọn Xưởng / Kho tại AATN',
      },
      ...bookingOpts,
    ];
  }, [sortedBookings, aatnAllowed]);

  const hasLink = !isAatnMode && Boolean(bookingId || bookingCode);

  const normalizedCurrentPoKey = useMemo(() => {
    return splitPoTokens(currentPoNumber, { minLength: 3 })
      .map((t) => normalizePoCompareKey(t))
      .filter((k) => k.length >= 3)
      .sort()
      .join('|');
  }, [currentPoNumber]);

  const suggestionBundle = useMemo(() => {
    if (hasLink || isAatnMode || disabled) {
      return { items: [] as Array<{ booking: SubcontractorBooking; supplierFit: 'MATCH' | 'NEUTRAL' | 'MISMATCH'; sameType: boolean }>, totalCount: 0, hasMultiSupplier: false };
    }
    const inputKeys = splitPoTokens(currentPoNumber, { minLength: 3 })
      .map((t) => normalizePoCompareKey(t))
      .filter((k) => k.length >= 3);
    if (inputKeys.length === 0) {
      return { items: [], totalCount: 0, hasMultiSupplier: false };
    }

    const trimmedSup = String(currentSupplierName || '').trim();
    const targetType = normalizeSqcType(sqcType);
    const matched: Array<{ booking: SubcontractorBooking; supplierFit: 'MATCH' | 'NEUTRAL' | 'MISMATCH'; sameType: boolean }> = [];
    const distinctSuppliers = new Set<string>();

    for (const b of sortedBookings) {
      const bkKeys = collectBookingAllPoTokens(b)
        .map((t) => normalizePoCompareKey(t))
        .filter((k) => k.length >= 3);
      const isPoMatch = bkKeys.some((bk) =>
        inputKeys.some(
          (ik) =>
            bk === ik ||
            (bk.length >= 5 && ik.length >= 5 && (bk.includes(ik) || ik.includes(bk)))
        )
      );
      if (!isPoMatch) continue;

      const supCore = extractSupplierIdentityCore(b.supplierName) || String(b.supplierName || '').trim().toLowerCase();
      if (supCore) distinctSuppliers.add(supCore);

      let supplierFit: 'MATCH' | 'NEUTRAL' | 'MISMATCH' = 'NEUTRAL';
      if (trimmedSup) {
        supplierFit = areBookingAndSqcSuppliersCompatible(b.supplierName, b.supplierId, trimmedSup)
          ? 'MATCH'
          : 'MISMATCH';
      }
      const sameType = normalizeSqcType(b.sqcType) === targetType;
      matched.push({ booking: b, supplierFit, sameType });
    }

    matched.sort((a, b) => {
      const fitRank = { MATCH: 0, NEUTRAL: 1, MISMATCH: 2 };
      if (fitRank[a.supplierFit] !== fitRank[b.supplierFit]) {
        return fitRank[a.supplierFit] - fitRank[b.supplierFit];
      }
      if (a.sameType !== b.sameType) return a.sameType ? -1 : 1;
      const aPrio = STATUS_PRIORITY[String(a.booking.status || '').toUpperCase()] ?? 9;
      const bPrio = STATUS_PRIORITY[String(b.booking.status || '').toUpperCase()] ?? 9;
      if (aPrio !== bPrio) return aPrio - bPrio;
      return (b.booking.requestedDate || b.booking.createdAt || 0) - (a.booking.requestedDate || a.booking.createdAt || 0);
    });

    const hasMultiSupplier =
      distinctSuppliers.size > 1 || matched.some((m) => m.supplierFit === 'MISMATCH');

    return {
      items: matched.slice(0, 4),
      totalCount: matched.length,
      hasMultiSupplier,
    };
  }, [hasLink, isAatnMode, disabled, currentPoNumber, currentSupplierName, sqcType, sortedBookings]);

  const showSuggestions =
    suggestionBundle.items.length > 0 &&
    Boolean(normalizedCurrentPoKey) &&
    dismissedPoKey !== normalizedCurrentPoKey;

  return (
    <div
      className={`rounded-xl border p-3 space-y-2.5 ${
        isAatnMode
          ? 'border-teal-300/90 dark:border-teal-800/80 bg-teal-50/40 dark:bg-teal-950/20'
          : 'border-blue-200/80 dark:border-blue-900/70 bg-blue-50/50 dark:bg-blue-950/20'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label
          className={`text-[10px] font-bold uppercase tracking-widest flex items-center gap-1.5 ${
            isAatnMode
              ? 'text-teal-800 dark:text-teal-300'
              : 'text-blue-800 dark:text-blue-300'
          }`}
        >
          {isAatnMode ? <Factory className="w-3.5 h-3.5 shrink-0" /> : <Link2 className="w-3.5 h-3.5 shrink-0" />}
          <span>
            {aatnAllowed
              ? 'Mã Book QC / Địa điểm nghiệm thu (M03 hoặc Nhà máy AATN)'
              : 'Mã Book QC (Liên kết M03 — Tự điền PO, NCC, Hạng mục)'}
          </span>
        </label>
        <div className="flex items-center gap-1.5">
          {(hasLink || isAatnMode) && !disabled && (
            <button
              type="button"
              onClick={onClearBooking}
              className="min-h-[44px] lg:min-h-[30px] px-2.5 py-1 rounded-lg border border-red-200 dark:border-red-800/70 bg-white dark:bg-slate-900 text-[10px] font-bold uppercase text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 inline-flex items-center gap-1 transition-colors cursor-pointer"
            >
              <Unlink className="w-3.5 h-3.5" />
              <span>{isAatnMode ? 'Bỏ chọn AATN' : 'Gỡ liên kết'}</span>
            </button>
          )}
          <button
            type="button"
            disabled={isLoading || disabled}
            onClick={() => void loadBookings()}
            title="Làm mới danh sách Book QC"
            aria-label="Làm mới danh sách Book QC"
            className="min-w-[44px] min-h-[44px] lg:min-w-[32px] lg:min-h-[30px] inline-flex items-center justify-center rounded-lg border border-blue-200 dark:border-blue-800 bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      <Combobox<string>
        value={isAatnMode ? AATN_FACTORY_BOOKING_SENTINEL : selectedBooking ? selectedBooking.id : null}
        onChange={(selectedId) => {
          if (!selectedId) {
            onClearBooking();
            return;
          }
          if (selectedId === AATN_FACTORY_BOOKING_SENTINEL && aatnAllowed) {
            onSelectAatnFactory?.();
            return;
          }
          const found = sortedBookings.find((b) => b.id === selectedId);
          if (found) {
            onSelectBooking(found);
          }
        }}
        options={options}
        disabled={disabled}
        allowClear={true}
        placeholder={
          isLoading
            ? 'Đang tải danh sách Book QC...'
            : aatnAllowed
              ? 'Chọn Mã Book QC (BK-...) hoặc Nghiệm thu tại nhà máy AATN...'
              : 'Chọn hoặc tìm Mã Book QC (BK-..., PO, Nhà cung cấp)...'
        }
        searchPlaceholder={
          aatnAllowed
            ? 'Tìm Mã Book QC, Nhà máy AATN, số PO/PR, nhà cung cấp...'
            : 'Tìm Mã Book QC, số PO/PR, nhà cung cấp, QC...'
        }
        emptyText={loadError ? 'Không tải được dữ liệu Book QC' : 'Không tìm thấy lịch Book QC phù hợp'}
        ariaLabel="Chọn Mã Book QC hoặc Nghiệm thu tại nhà máy AATN"
      />

      {isAatnMode && (
        <div className="rounded-lg border border-teal-200 dark:border-teal-800/80 bg-white dark:bg-slate-900 p-3 space-y-2.5">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1.5">
            <label className="text-[10px] font-bold text-teal-800 dark:text-teal-300 uppercase tracking-widest flex items-center gap-1.5">
              <MapPin className="w-3.5 h-3.5 shrink-0" />
              <span>Xưởng / Kho tiếp nhận tại nhà máy AATN *</span>
            </label>
            <span className="text-[11px] text-slate-500 dark:text-slate-400">
              Đã gỡ Mã Book QC · Tự điền địa điểm Nhà máy AATN
            </span>
          </div>
          <Combobox<string>
            value={aatnWorkshop ? aatnWorkshop : null}
            onChange={(val) => {
              onChangeAatnWorkshop?.(val || '');
            }}
            options={aatnWorkshopOptions}
            disabled={disabled}
            allowClear={true}
            placeholder="Chọn Xưởng hoặc Kho tiếp nhận tại AATN..."
            searchPlaceholder="Tìm tên Xưởng hoặc Kho AATN..."
            emptyText="Không tìm thấy Xưởng / Kho phù hợp"
            ariaLabel="Chọn Xưởng hoặc Kho tiếp nhận tại nhà máy AATN"
          />
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span className="inline-flex items-center gap-1.5 font-semibold text-teal-700 dark:text-teal-300">
              <Factory className="w-3.5 h-3.5 shrink-0" />
              Nghiệm thu tại nhà máy AATN
            </span>
            <span className="text-slate-300 dark:text-slate-600" aria-hidden="true">·</span>
            {aatnWorkshop ? (
              <span className="inline-flex items-center gap-1 font-medium text-slate-700 dark:text-slate-200">
                <CheckCircle2 className="w-3.5 h-3.5 text-green-600 dark:text-green-400 shrink-0" />
                {aatnWorkshop}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 font-medium text-amber-700 dark:text-amber-300">
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                Bắt buộc chọn Xưởng / Kho AATN trước khi gửi phiếu
              </span>
            )}
          </div>
        </div>
      )}

      {showSuggestions && (
        <div
          className={`rounded-lg border px-3 py-2.5 space-y-2 ${
            suggestionBundle.hasMultiSupplier
              ? 'border-orange-300 dark:border-orange-800 bg-orange-50/80 dark:bg-orange-950/30'
              : 'border-cyan-200 dark:border-cyan-800 bg-white dark:bg-slate-900'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <div
              className={`text-xs font-semibold flex items-center gap-1.5 min-w-0 ${
                suggestionBundle.hasMultiSupplier
                  ? 'text-orange-800 dark:text-orange-200'
                  : 'text-cyan-800 dark:text-cyan-200'
              }`}
            >
              {suggestionBundle.hasMultiSupplier ? (
                <AlertTriangle className="w-4 h-4 shrink-0 text-orange-600 dark:text-orange-400" />
              ) : (
                <Sparkles className="w-4 h-4 shrink-0 text-cyan-600 dark:text-cyan-400" />
              )}
              <span>
                {suggestionBundle.hasMultiSupplier
                  ? `Phát hiện ${suggestionBundle.totalCount} Book QC dùng chung PO/PR — Chọn đúng Nhà cung cấp để liên kết:`
                  : `Gợi ý nhanh ${suggestionBundle.totalCount} lịch Book QC khớp PO/PR:`}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setDismissedPoKey(normalizedCurrentPoKey)}
              className="min-h-[36px] lg:min-h-[26px] px-2 inline-flex items-center gap-1 rounded text-[11px] font-semibold text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200 cursor-pointer shrink-0"
              aria-label="Ẩn gợi ý Book QC"
            >
              <X className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Ẩn</span>
            </button>
          </div>

          <div className="space-y-1.5">
            {suggestionBundle.items.map(({ booking: b, supplierFit }) => {
              const dateText = b.requestedDate ? formatDisplayYmdToVi(formatUnixToGmt7Ymd(b.requestedDate)) : '—';
              const batchText =
                b.totalBatchesForPo && b.totalBatchesForPo > 1 && b.batchNumber
                  ? `Đợt ${b.batchNumber}/${b.totalBatchesForPo}`
                  : null;
              const statusText = STATUS_LABELS[String(b.status || '').toUpperCase()] || b.status;

              return (
                <div
                  key={b.id}
                  className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-2 bg-white dark:bg-slate-900 ${
                    supplierFit === 'MATCH'
                      ? 'border-green-300 dark:border-green-800'
                      : supplierFit === 'MISMATCH'
                        ? 'border-slate-200 dark:border-slate-800 opacity-85'
                        : 'border-slate-200 dark:border-slate-700'
                  }`}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="font-mono font-bold text-blue-700 dark:text-blue-300 tabular-nums">
                        {b.bookingCode}
                      </span>
                      {batchText && (
                        <span className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/60 border border-indigo-200 dark:border-indigo-800 font-mono text-[10px] font-bold text-indigo-700 dark:text-indigo-300 tabular-nums">
                          {batchText}
                        </span>
                      )}
                      {supplierFit === 'MATCH' && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-green-50 dark:bg-green-950/50 border border-green-300 dark:border-green-800 text-[10px] font-bold text-green-700 dark:text-green-300">
                          <CheckCircle2 className="w-3 h-3" />
                          Khớp NCC
                        </span>
                      )}
                      {supplierFit === 'MISMATCH' && (
                        <span className="px-1.5 py-0.5 rounded bg-orange-50 dark:bg-orange-950/50 border border-orange-300 dark:border-orange-800 text-[10px] font-semibold text-orange-700 dark:text-orange-300">
                          Khác NCC
                        </span>
                      )}
                      <span className="text-[11px] text-slate-500 dark:text-slate-400">
                        · {statusText}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-600 dark:text-slate-300">
                      <span className="inline-flex items-center gap-1 font-semibold text-slate-800 dark:text-slate-100">
                        <Building2 className="w-3 h-3 text-slate-400 shrink-0" />
                        {b.supplierName || '—'}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <UserCheck className="w-3 h-3 text-slate-400 shrink-0" />
                        {b.assignedQcName || 'Chưa giao QC'}
                      </span>
                      <span className="inline-flex items-center gap-1 font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        <Calendar className="w-3 h-3 text-slate-400 shrink-0" />
                        {dateText}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onSelectBooking(b)}
                    className={`min-h-[44px] lg:min-h-[32px] px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer shrink-0 ${
                      supplierFit === 'MATCH'
                        ? 'bg-blue-600 hover:bg-blue-700 text-white'
                        : 'bg-slate-100 hover:bg-blue-50 dark:bg-slate-800 dark:hover:bg-slate-700 text-blue-700 dark:text-blue-300 border border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    Chọn liên kết
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {loadError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
        >
          <span className="inline-flex items-center gap-1.5 min-w-0">
            <AlertCircle className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>{loadError}</span>
          </span>
          <button
            type="button"
            disabled={isLoading || disabled}
            onClick={() => void loadBookings()}
            className="min-h-[44px] lg:min-h-[30px] px-3 py-1 rounded-md border border-amber-300 dark:border-amber-700 bg-white dark:bg-slate-900 text-xs font-semibold text-amber-800 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/40 transition-colors shrink-0 cursor-pointer"
          >
            Thử lại
          </button>
        </div>
      )}

      {hasLink && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs bg-white dark:bg-slate-900 border border-blue-100 dark:border-blue-900/60 rounded-lg px-3 py-2">
          <span className="inline-flex items-center gap-1.5 font-mono font-bold text-blue-700 dark:text-blue-300 tabular-nums">
            <Link2 className="w-3.5 h-3.5 shrink-0" />
            {selectedBooking?.bookingCode || bookingCode}
          </span>
          {selectedBooking?.totalBatchesForPo && selectedBooking.totalBatchesForPo > 1 && selectedBooking.batchNumber && (
            <span className="font-mono text-[11px] font-semibold text-indigo-700 dark:text-indigo-300 tabular-nums">
              · Đợt {selectedBooking.batchNumber}/{selectedBooking.totalBatchesForPo}
            </span>
          )}
          {selectedBooking && (() => {
            const poSum = formatBookingPoSummary(selectedBooking);
            if (!poSum.joinedPo && !selectedBooking.poNumber) return null;
            return (
              <span
                className="inline-flex items-center gap-1 font-mono text-slate-700 dark:text-slate-300 tabular-nums flex-wrap"
                title={poSum.allPos.join(', ')}
              >
                <Box className="w-3 h-3 text-slate-400 shrink-0" />
                <span>PO: {poSum.joinedPo || selectedBooking.poNumber}</span>
              </span>
            );
          })()}
          {selectedBooking?.supplierName && (
            <span className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-400 truncate max-w-[240px]">
              <Building2 className="w-3 h-3 text-slate-400 shrink-0" />
              {selectedBooking.supplierName}
            </span>
          )}
          {selectedBooking?.requestedDate ? (
            <span className="inline-flex items-center gap-1 font-mono text-slate-500 dark:text-slate-400 tabular-nums">
              <Calendar className="w-3 h-3 text-slate-400" />
              {formatDisplayYmdToVi(formatUnixToGmt7Ymd(selectedBooking.requestedDate))}
            </span>
          ) : null}
        </div>
      )}
    </div>
  );
};

