import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Inspection,
  RelatedBookingSummary,
  RelatedSqcMatchReason,
  SubcontractorBooking,
  User,
} from '../types.js';
import { canViewM03, canAssignM03Booking } from '../src/utils/m03Rbac.js';
import { 
  fetchRelatedBookingsForInspection,
  fetchSubcontractorBookingById,
  fetchSubcontractorBookings,
  manualAssignInspectionBooking,
} from '../services/apiService.js';
import { BookingDetailModal, renderBookingStatusBadge } from './BookingDetailModal';
import { QCAssignmentModal } from './QCAssignmentModal';
import { formatBookingPoSummary } from '../src/utils/poTokens.js';
import { Combobox, ComboboxOption } from '../src/components/qms';
import { formatUnixToGmt7Ymd } from '../src/utils/bookingDocuments.js';
import { isSqcAatnFactoryMode, resolveSqcAatnWorkshopLabel } from '../src/utils/sqcLocation.js';
import { Calendar, ChevronRight, RefreshCw, AlertCircle, RotateCcw, CheckCircle2, Loader2, Factory } from 'lucide-react';

interface LinkedBookingsBadgeBarProps {
  inspection: Inspection;
  currentUser?: User | null;
  rolesList?: any[];
  onViewInspection?: (inspectionId: string) => void;
  onInspectionUpdated?: (updated: Inspection) => void;
  compact?: boolean;
}

const REASON_LABELS: Record<RelatedSqcMatchReason, string> = {
  BOOKING: 'Khớp Booking',
  PO: 'Khớp PO',
  PR: 'Khớp PR/FO',
  MATERIAL: 'Khớp Vật tư',
};

const STATUS_LABELS: Record<string, string> = {
  PENDING: 'Chờ phân công',
  ASSIGNED: 'Đã giao QC',
  IN_PROGRESS: 'Đang kiểm tra',
  RETURNED_FOR_SUPPLEMENT: 'Cần bổ sung / Kiểm lại',
  COMPLETED: 'Đã nghiệm thu',
};

function formatDisplayYmdToVi(ymd: string): string {
  const parts = ymd.split('-');
  if (parts.length !== 3) return ymd;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

export const LinkedBookingsBadgeBar: React.FC<LinkedBookingsBadgeBarProps> = ({
  inspection,
  currentUser,
  rolesList = [],
  onViewInspection,
  onInspectionUpdated,
  compact = false,
}) => {
  const [bookings, setBookings] = useState<RelatedBookingSummary[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [activeBooking, setActiveBooking] = useState<SubcontractorBooking | null>(null);
  const [openingBookingId, setOpeningBookingId] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);

  // Manual assignment state for Admin / Manager
  const [manualModalOpen, setManualModalOpen] = useState(false);
  const [allBookings, setAllBookings] = useState<SubcontractorBooking[]>([]);
  const [selectedManualBookingId, setSelectedManualBookingId] = useState('');
  const [isManualLoading, setIsManualLoading] = useState(false);
  const [isManualSaving, setIsManualSaving] = useState(false);
  const isManagerial = currentUser?.role === 'ADMIN' || currentUser?.role === 'MANAGER';

  const handleOpenManualModal = async () => {
    setManualModalOpen(true);
    setIsManualLoading(true);
    try {
      const res = await fetchSubcontractorBookings({ limit: 200 });
      const list = Array.isArray(res?.bookings) ? res.bookings : Array.isArray(res) ? res : [];
      setAllBookings(list);
      if (inspection.booking_id) {
        setSelectedManualBookingId(inspection.booking_id);
      } else if (inspection.booking_code) {
        const found = list.find(b => b.bookingCode?.toLowerCase() === inspection.booking_code?.toLowerCase());
        if (found) setSelectedManualBookingId(found.id);
      } else {
        setSelectedManualBookingId('');
      }
    } catch (e) {
      console.error(e);
    } finally {
      setIsManualLoading(false);
    }
  };

  const manualBookingOptions = useMemo<ComboboxOption<string>[]>(() => {
    return allBookings.map((b) => {
      const batchTag =
        b.totalBatchesForPo && b.totalBatchesForPo > 1 && b.batchNumber
          ? ` (Đợt ${b.batchNumber}/${b.totalBatchesForPo})`
          : '';
      const poSum = formatBookingPoSummary(b);
      const poTag =
        poSum.additionalCount > 0
          ? `${poSum.primaryPo} (+${poSum.additionalCount})`
          : poSum.primaryPo || b.poNumber || '—';
      const dateText = b.requestedDate
        ? formatDisplayYmdToVi(formatUnixToGmt7Ymd(b.requestedDate))
        : '—';
      const statusLabel =
        STATUS_LABELS[String(b.status || '').toUpperCase()] || b.status || '';

      const label = `${b.bookingCode}${batchTag} · PO: ${poTag}`;
      const descParts = [
        b.supplierName || '—',
        `Ngày: ${dateText}`,
        poSum.additionalCount > 0 ? `Đủ PO: ${poSum.allPos.join(', ')}` : null,
        statusLabel || null,
      ].filter(Boolean);

      return {
        value: b.id,
        label,
        description: descParts.join(' · '),
      };
    });
  }, [allBookings]);

  const selectedBookingDetail = useMemo(() => {
    if (!selectedManualBookingId) return null;
    return allBookings.find((b) => b.id === selectedManualBookingId) || null;
  }, [allBookings, selectedManualBookingId]);

  const handleSaveManualBooking = async () => {
    if (!selectedManualBookingId) return;
    const target = allBookings.find(b => b.id === selectedManualBookingId);
    if (!target) return;
    setIsManualSaving(true);
    try {
      const updated = await manualAssignInspectionBooking(inspection.id, target.id, target.bookingCode);
      setActionSuccess(`Đã gán thành công Mã Book QC ${target.bookingCode} cho phiếu này.`);
      setManualModalOpen(false);
      if (updated && onInspectionUpdated) {
        onInspectionUpdated(updated);
      }
      await loadBookings();
    } catch (err: any) {
      setError(err?.message || 'Lỗi gán mã Book QC thủ công');
    } finally {
      setIsManualSaving(false);
    }
  };

  // Single-level QCAssignmentModal state (mutually exclusive with BookingDetailModal)
  const [assignModalOpen, setAssignModalOpen] = useState(false);
  const [assignBooking, setAssignBooking] = useState<SubcontractorBooking | null>(null);
  const [assignOptions, setAssignOptions] = useState<{ mode?: 'ASSIGN' | 'RETURN'; prefillReason?: string } | null>(null);

  const inspType = String(inspection?.type || '').toUpperCase();
  const isSqc = inspType.startsWith('SQC') || Boolean(inspection?.booking_code || inspection?.booking_id);
  const canOpenBookingModal = canViewM03(currentUser, rolesList);

  const sqcFailInfo = useMemo(() => {
    if (!inspection) return { isFailed: false, prefillReason: '' };
    const statusUpper = String(inspection.status || '').toUpperCase().trim();
    const failedQty = Number(inspection.failedQuantity || 0);
    const failedItemsCount = Array.isArray(inspection.items)
      ? inspection.items.filter((it: any) => String(it?.status || '').toUpperCase() === 'FAIL').length
      : 0;
    const failedMaterialsCount = Array.isArray(inspection.materials)
      ? inspection.materials.filter(
          (m: any) => Number(m?.failQty || 0) > 0 || String(m?.status || '').toUpperCase() === 'FAIL'
        ).length
      : 0;

    const isFailed =
      failedQty > 0 ||
      ['REJECTED', 'FLAGGED', 'FAILED', 'REJECT'].includes(statusUpper) ||
      failedItemsCount > 0 ||
      failedMaterialsCount > 0;

    const detailParts: string[] = [];
    if (failedQty > 0) detailParts.push(`SL lỗi: ${failedQty}`);
    if (failedItemsCount > 0) detailParts.push(`${failedItemsCount} tiêu chí không đạt`);
    if (failedMaterialsCount > 0) detailParts.push(`${failedMaterialsCount} vật tư/hạng mục lỗi`);
    const detailsText = detailParts.length > 0 ? ` (${detailParts.join(', ')})` : '';

    return {
      isFailed,
      prefillReason: isFailed
        ? `Phiếu SQC ${inspection.id} ghi nhận kết quả KHÔNG ĐẠT${detailsText}. Yêu cầu xưởng khắc phục & đặt lịch kiểm tra lại.`
        : '',
    };
  }, [inspection]);

  const loadBookings = useCallback(async (signal?: AbortSignal) => {
    if (!inspection?.id || !isSqc) return;
    setIsLoading(true);
    setError(null);
    try {
      const res = await fetchRelatedBookingsForInspection(inspection.id, signal);
      if (!signal?.aborted) {
        setBookings(Array.isArray(res?.bookings) ? res.bookings : []);
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError' && !signal?.aborted) {
        setError(err?.message || 'Không thể tra cứu Booking QC liên quan.');
      }
    } finally {
      if (!signal?.aborted) {
        setIsLoading(false);
      }
    }
  }, [inspection?.id, isSqc]);

  useEffect(() => {
    if (!isSqc || !inspection?.id) {
      setBookings([]);
      return;
    }
    const controller = new AbortController();
    loadBookings(controller.signal);
    return () => controller.abort();
  }, [inspection?.id, isSqc, loadBookings]);

  const handleOpenBookingModal = async (summary: RelatedBookingSummary) => {
    if (!canOpenBookingModal) return;
    setOpeningBookingId(summary.id);
    setError(null);
    try {
      const fullBooking = await fetchSubcontractorBookingById(summary.id);
      if (fullBooking) {
        setAssignModalOpen(false);
        setActiveBooking(fullBooking);
        setModalOpen(true);
      } else {
        setError('Không tìm thấy thông tin chi tiết Booking QC.');
      }
    } catch (err: any) {
      setError(err?.message || 'Bạn không có quyền xem chi tiết Booking QC.');
    } finally {
      setOpeningBookingId(null);
    }
  };

  const handleOpenReinspectionModal = async (summary: RelatedBookingSummary) => {
    if (!canAssignM03Booking(currentUser, summary, rolesList)) return;
    setOpeningBookingId(summary.id);
    setError(null);
    try {
      const fullBooking = await fetchSubcontractorBookingById(summary.id);
      if (fullBooking) {
        setModalOpen(false);
        setAssignBooking(fullBooking);
        setAssignOptions({
          mode: 'RETURN',
          prefillReason: sqcFailInfo.prefillReason,
        });
        setAssignModalOpen(true);
      } else {
        setError('Không tìm thấy thông tin Booking QC để chuyển trạng thái kiểm lại.');
      }
    } catch (err: any) {
      setError(err?.message || 'Không thể mở thao tác yêu cầu kiểm lại.');
    } finally {
      setOpeningBookingId(null);
    }
  };

  if (!isSqc) return null;

  return (
    <>
      <div
        className={`rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 ${
          compact ? 'px-3.5 py-2.5' : 'px-4 py-3'
        } space-y-2`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase text-slate-700 dark:text-slate-200">
            <Calendar className="w-4 h-4 text-blue-600 shrink-0" />
            <span>Booking QC Liên Kết ({bookings.length})</span>
          </div>

          <div className="flex items-center gap-1.5">
            {isManagerial && (
              <button
                type="button"
                onClick={handleOpenManualModal}
                className="min-h-[44px] lg:min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Gán Book QC
              </button>
            )}
            <button
              type="button"
              onClick={() => loadBookings()}
              disabled={isLoading}
              className="min-h-[44px] lg:min-h-[32px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              Làm mới
            </button>
          </div>
        </div>

        {actionSuccess && (
          <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-green-50 dark:bg-green-950/40 border border-green-200 dark:border-green-800 text-xs font-medium text-green-700 dark:text-green-300">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{actionSuccess}</span>
          </div>
        )}

        {isLoading ? (
          <div className="text-xs text-slate-500 dark:text-slate-400">
            Đang đối chiếu Booking QC theo PO / PR...
          </div>
        ) : error ? (
          <div className="flex items-center gap-2 text-xs text-red-600 dark:text-red-400">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span>{error}</span>
          </div>
        ) : bookings.length === 0 ? (
          isSqcAatnFactoryMode(inspection) && !inspection.booking_code ? (
            <div className="flex items-start gap-2.5 px-3 py-2.5 rounded-lg bg-teal-50 dark:bg-teal-950/30 border border-teal-200 dark:border-teal-800/60 text-xs text-teal-800 dark:text-teal-200">
              <Factory className="w-4 h-4 text-teal-600 dark:text-teal-400 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <p className="font-bold">Nghiệm thu tại nhà máy AATN (Không qua Book QC)</p>
                {resolveSqcAatnWorkshopLabel(inspection) && (
                  <p className="text-[11px] text-teal-700 dark:text-teal-300">
                    Xưởng / Kho tiếp nhận: <span className="font-semibold">{resolveSqcAatnWorkshopLabel(inspection)}</span>
                  </p>
                )}
              </div>
            </div>
          ) : (
            <div className="text-xs text-slate-500 dark:text-slate-400">
              Chưa tìm thấy lịch Book QC nào khớp PO / PR của phiếu này.
            </div>
          )
        ) : (
          <div className="flex flex-col gap-2">
            {bookings.map((bk) => {
              const dateText = bk.requestedDate
                ? new Date(bk.requestedDate * 1000).toLocaleDateString('vi-VN')
                : '—';
              const isOpening = openingBookingId === bk.id;
              const canTriggerReinspection =
                sqcFailInfo.isFailed &&
                bk.status !== 'COMPLETED' &&
                bk.status !== 'CANCELLED' &&
                bk.status !== 'RETURNED_FOR_SUPPLEMENT' &&
                canAssignM03Booking(currentUser, bk, rolesList);

              return (
                <div
                  key={bk.id}
                  className="w-full min-h-[44px] flex flex-wrap items-center justify-between gap-2.5 px-3 py-2.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700"
                >
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span className="font-mono text-xs font-bold tabular-nums whitespace-nowrap text-blue-600 dark:text-blue-400">
                      {bk.bookingCode}
                    </span>
                    {bk.totalBatchesForPo && bk.totalBatchesForPo > 1 && bk.batchNumber && (
                      <span className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 font-mono text-[10px] font-bold tabular-nums">
                        Đợt {bk.batchNumber}/{bk.totalBatchesForPo}
                      </span>
                    )}
                    <span className="text-slate-300 dark:text-slate-600" aria-hidden="true">·</span>
                    {(() => {
                      const poSum = formatBookingPoSummary(bk);
                      return (
                        <span
                          className="font-mono text-xs text-slate-700 dark:text-slate-300 tabular-nums whitespace-nowrap inline-flex items-center gap-1"
                          title={poSum.allPos.length > 1 ? poSum.allPos.join(', ') : poSum.primaryPo}
                        >
                          <span>PO {poSum.primaryPo || bk.poNumber || '—'}</span>
                          {poSum.additionalCount > 0 && (
                            <span className="px-1 py-0.5 rounded bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800 text-[10px] font-bold">
                              +{poSum.additionalCount}
                            </span>
                          )}
                        </span>
                      );
                    })()}
                    <span className="text-slate-300 dark:text-slate-600" aria-hidden="true">·</span>
                    <span className="text-xs text-slate-600 dark:text-slate-400 truncate max-w-[200px]">
                      {bk.supplierName}
                    </span>
                    <span className="text-slate-300 dark:text-slate-600" aria-hidden="true">·</span>
                    <span className="font-mono text-xs text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
                      {dateText}
                    </span>
                    {bk.matchReasons.length > 0 && (
                      <>
                        <span className="text-slate-300 dark:text-slate-600" aria-hidden="true">·</span>
                        <span className="text-xs text-slate-500 dark:text-slate-400">
                          {bk.matchReasons.map((r) => REASON_LABELS[r] || r).join(', ')}
                        </span>
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-2 shrink-0 flex-wrap">
                    {renderBookingStatusBadge(bk.status)}
                    {canTriggerReinspection && (
                      <button
                        type="button"
                        onClick={() => handleOpenReinspectionModal(bk)}
                        disabled={isOpening}
                        className="min-h-[44px] lg:min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-orange-600 hover:bg-orange-700 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Trả lại / Cần kiểm lại</span>
                      </button>
                    )}
                    {canOpenBookingModal && (
                      <button
                        type="button"
                        onClick={() => handleOpenBookingModal(bk)}
                        disabled={isOpening}
                        className="min-h-[44px] lg:min-h-[32px] inline-flex items-center gap-0.5 px-2.5 py-1.5 rounded-lg bg-blue-50 hover:bg-blue-100 dark:bg-blue-950/50 dark:hover:bg-blue-900/50 text-xs font-semibold text-blue-600 dark:text-blue-400 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                      >
                        {isOpening ? 'Đang mở...' : 'Mở Booking'}
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {canOpenBookingModal && (
        <BookingDetailModal
          open={modalOpen}
          booking={activeBooking}
          currentUser={currentUser}
          rolesList={rolesList}
          onClose={() => setModalOpen(false)}
          onViewInspection={onViewInspection}
          onOpenAssignModal={(bk, options) => {
            setModalOpen(false);
            setAssignBooking(bk);
            setAssignOptions(options || null);
            setAssignModalOpen(true);
          }}
          onReconciled={async () => {
            await loadBookings();
          }}
        />
      )}

      <QCAssignmentModal
        open={assignModalOpen}
        booking={assignBooking}
        currentUser={currentUser}
        rolesList={rolesList}
        initialMode={assignOptions?.mode}
        initialFeedbackNote={assignOptions?.prefillReason}
        onClose={() => {
          setAssignModalOpen(false);
          setAssignBooking(null);
          setAssignOptions(null);
        }}
        onSaved={async (updated, mode) => {
          setAssignModalOpen(false);
          setAssignBooking(null);
          setAssignOptions(null);
          setActionSuccess(
            mode === 'RETURN'
              ? `Đã chuyển Booking ${updated.bookingCode} sang trạng thái Yêu cầu kiểm lại.`
              : `Đã cập nhật phân công QC cho Booking ${updated.bookingCode}.`
          );
          await loadBookings();
        }}
      />

      {manualModalOpen && (
        <div className="fixed inset-0 z-[150] flex items-center justify-center bg-black/50 p-4 animate-in fade-in">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-md w-full p-5 shadow-2xl border border-slate-200 dark:border-slate-700 space-y-4">
            <h3 className="text-base font-bold text-slate-900 dark:text-slate-100 uppercase">Gán Mã Book QC Thủ Công (Admin / Manager)</h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">Chọn lịch Book QC trong hệ thống để liên kết trực tiếp vào phiếu kiểm tra này. Thao tác sẽ được ghi log Audit Trail.</p>
            {isManualLoading ? (
              <div className="py-8 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin text-blue-600" />
                <span>Đang tải danh sách Book QC...</span>
              </div>
            ) : (
              <div className="space-y-2.5">
                <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block">Chọn Mã Booking</label>
                <Combobox<string>
                  value={selectedManualBookingId || null}
                  onChange={(val) => setSelectedManualBookingId(val || '')}
                  options={manualBookingOptions}
                  placeholder="-- Chọn hoặc tìm lịch Book QC --"
                  searchPlaceholder="Tìm Mã Book, số PO, nhà cung cấp, ngày kiểm..."
                  emptyText="Không tìm thấy lịch Book QC phù hợp"
                  allowClear={true}
                  className="w-full"
                  ariaLabel="Chọn Mã Booking"
                />
                {selectedBookingDetail && (
                  <div className="p-3 rounded-xl bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-900/60 text-xs space-y-1 mt-2">
                    <div className="flex items-center justify-between font-bold text-blue-900 dark:text-blue-300">
                      <span>{selectedBookingDetail.bookingCode}</span>
                      <span className="text-[11px] font-semibold text-blue-700 dark:text-blue-400">
                        PO: {selectedBookingDetail.poNumber || '—'}
                      </span>
                    </div>
                    <div className="text-slate-600 dark:text-slate-300 text-[11px] truncate">
                      NCC: {selectedBookingDetail.supplierName || '—'}
                    </div>
                    {selectedBookingDetail.requestedDate && (
                      <div className="text-slate-500 dark:text-slate-400 text-[10px]">
                        Ngày kiểm: {formatDisplayYmdToVi(formatUnixToGmt7Ymd(selectedBookingDetail.requestedDate))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setManualModalOpen(false);
                  setSelectedManualBookingId('');
                }}
                className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
              >
                Hủy
              </button>
              <button
                type="button"
                onClick={handleSaveManualBooking}
                disabled={!selectedManualBookingId || isManualSaving}
                className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold disabled:opacity-50 flex items-center gap-1.5"
              >
                {isManualSaving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Xác nhận gán
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
