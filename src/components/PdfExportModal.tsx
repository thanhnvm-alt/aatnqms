import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  FileText,
  Loader2,
  Printer,
  RefreshCw,
  X,
} from 'lucide-react';
import { Inspection, NCR, User } from '../../types';
import {
  buildPdfFilename,
  collectAndMergeLinkedNcrs,
  collectReportMediaUrls,
  formatPdfDate,
  generateInspectionQrDataUrl,
  preloadImagesAsDataUrls,
  ResolvedMediaEntry,
} from '../utils/pdfExportUtils';
import { IsoReportA4Document } from './IsoReportA4Document';

export interface PdfExportModalProps {
  open: boolean;
  onClose: () => void;
  mode: 'inspection' | 'ncr';
  inspection?: Inspection;
  ncr?: NCR;
  user?: User;
  qrCodeUrl?: string;
}

export const PdfExportModal: React.FC<PdfExportModalProps> = ({
  open,
  onClose,
  mode,
  inspection,
  ncr,
  user,
  qrCodeUrl: propQrCodeUrl,
}) => {
  const exportRef = useRef<HTMLDivElement>(null);
  const [isPreparing, setIsPreparing] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [progress, setProgress] = useState({ loaded: 0, total: 0 });
  const [linkedNcrs, setLinkedNcrs] = useState<NCR[]>([]);
  const [mediaMap, setMediaMap] = useState<Map<string, ResolvedMediaEntry>>(new Map());
  const [resolvedQrUrl, setResolvedQrUrl] = useState<string>(propQrCodeUrl || '');
  const [errorMsg, setErrorMsg] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [reloadNonce, setReloadNonce] = useState(0);

  const isGuest = String(user?.role || '').toUpperCase() === 'GUEST';
  const filename = useMemo(() => buildPdfFilename(mode, inspection, ncr), [mode, inspection, ncr]);
  const exportedAtLabel = useMemo(() => formatPdfDate(Date.now(), true), [open, reloadNonce]);

  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isExporting) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, isExporting, onClose]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    let active = true;

    const prepare = async () => {
      setIsPreparing(true);
      setErrorMsg('');
      setSuccessMsg('');
      setProgress({ loaded: 0, total: 0 });

      try {
        let nextQr = propQrCodeUrl || '';
        if (mode === 'inspection' && !nextQr && inspection?.id) {
          nextQr = await generateInspectionQrDataUrl(inspection.id);
        }
        if (!active) return;
        setResolvedQrUrl(nextQr);

        let mergedNcrs: NCR[] = [];
        if (mode === 'inspection' && inspection) {
          mergedNcrs = await collectAndMergeLinkedNcrs(inspection, isGuest);
        }
        if (!active) return;
        setLinkedNcrs(mergedNcrs);

        const { allUrls, signatureUrls } = collectReportMediaUrls(
          mode,
          inspection,
          ncr,
          mergedNcrs
        );
        if (!active) return;
        setProgress({ loaded: 0, total: allUrls.length });

        const resolvedMap = await preloadImagesAsDataUrls(allUrls, {
          signatureUrls,
          signal: controller.signal,
          onProgress: (loaded, total) => {
            if (active) setProgress({ loaded, total });
          },
        });
        if (!active) return;
        setMediaMap(resolvedMap);
      } catch (err: any) {
        if (active && err?.name !== 'AbortError') {
          setErrorMsg(err?.message || 'Không thể chuẩn bị dữ liệu báo cáo PDF.');
        }
      } finally {
        if (active) setIsPreparing(false);
      }
    };

    prepare();
    return () => {
      active = false;
      controller.abort();
    };
  }, [open, mode, inspection, ncr, isGuest, propQrCodeUrl, reloadNonce]);

  if (!open) return null;

  const failedImagesCount = Array.from(mediaMap.values()).filter((v) => Boolean(v.error)).length;

  const handleDownloadPdf = async () => {
    if (!exportRef.current || isPreparing || isExporting) return;
    setIsExporting(true);
    setErrorMsg('');
    setSuccessMsg('');
    try {
      const html2pdfModule = await import('html2pdf.js');
      const html2pdf = html2pdfModule.default || (html2pdfModule as any);

      const opt: any = {
        margin: [8, 6, 8, 6],
        filename,
        image: { type: 'jpeg', quality: 0.95 },
        html2canvas: {
          scale: 2,
          useCORS: true,
          allowTaint: false,
          backgroundColor: '#ffffff',
          logging: false,
          scrollX: 0,
          scrollY: 0,
        },
        jsPDF: {
          unit: 'mm',
          format: 'a4',
          orientation: 'portrait',
          compress: true,
        },
        pagebreak: {
          mode: ['css', 'legacy'],
          avoid: ['.iso-avoid-break'],
        },
      };

      await html2pdf().set(opt).from(exportRef.current).save();
      setSuccessMsg(`Đã tải xuống tệp ${filename}`);
    } catch (err: any) {
      console.error('PDF generation failed:', err);
      setErrorMsg(`Không thể tạo tệp PDF: ${err?.message || 'Lỗi xử lý trình duyệt'}`);
    } finally {
      setIsExporting(false);
    }
  };

  const handleVectorPrint = () => {
    if (isPreparing || isExporting) return;
    setErrorMsg('');
    document.body.classList.add('iso-printing-active');
    const cleanup = () => {
      document.body.classList.remove('iso-printing-active');
      window.removeEventListener('afterprint', cleanup);
    };
    window.addEventListener('afterprint', cleanup);
    window.setTimeout(() => {
      try {
        window.print();
      } finally {
        window.setTimeout(cleanup, 1000);
      }
    }, 60);
  };

  const pct =
    progress.total > 0 ? Math.min(100, Math.round((progress.loaded / progress.total) * 100)) : 100;

  return createPortal(
    <div
      className="iso-print-portal fixed inset-0 z-[260] bg-slate-950/75 backdrop-blur-sm flex items-center justify-center p-2 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Xem trước và xuất báo cáo PDF ISO 9001"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isExporting) onClose();
      }}
    >
      <div className="w-full max-w-5xl max-h-[calc(100dvh-1rem)] sm:max-h-[calc(100dvh-2rem)] bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 shadow-2xl flex flex-col overflow-hidden">
        {/* Compact Action Header */}
        <div className="no-print shrink-0 px-4 py-2 sm:py-2.5 border-b border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-blue-50 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800 flex items-center justify-center shrink-0">
              <FileText className="w-4 h-4 text-blue-600 dark:text-blue-400" />
            </div>
            <div className="min-w-0">
              <h2 className="text-xs sm:text-sm font-bold text-slate-900 dark:text-slate-100 uppercase tracking-tight truncate">
                Xem trước & Xuất PDF Chuẩn ISO A4
              </h2>
              <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate">
                {filename}
                {mode === 'inspection' && linkedNcrs.length > 0 && ` · Đính kèm ${linkedNcrs.length} NCR`}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              disabled={isPreparing || isExporting}
              className="min-w-[44px] min-h-[44px] sm:min-w-[36px] sm:min-h-[36px] px-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold inline-flex items-center justify-center gap-1.5 disabled:opacity-50 transition-colors"
              title="Tải lại dữ liệu và hình ảnh"
              aria-label="Tải lại"
            >
              <RefreshCw className={`w-4 h-4 ${isPreparing ? 'animate-spin' : ''}`} />
              <span className="hidden md:inline">Tải lại</span>
            </button>

            <button
              type="button"
              onClick={handleVectorPrint}
              disabled={isPreparing || isExporting}
              className="min-h-[44px] sm:min-h-[36px] px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 transition-colors"
              title="In hoặc Lưu PDF Vector qua hộp thoại in"
            >
              <Printer className="w-4 h-4" />
              <span className="hidden sm:inline">In / Vector PDF</span>
            </button>

            <button
              type="button"
              onClick={handleDownloadPdf}
              disabled={isPreparing || isExporting}
              className="min-h-[44px] sm:min-h-[36px] px-3.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold inline-flex items-center gap-1.5 shadow-sm disabled:opacity-50 transition-colors"
            >
              {isExporting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Download className="w-4 h-4" />
              )}
              <span>{isExporting ? 'Đang xuất PDF...' : 'Tải xuống PDF'}</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              disabled={isExporting}
              aria-label="Đóng xem trước PDF"
              className="-my-1.5 sm:-my-0.5 -mr-1.5 min-w-[44px] min-h-[44px] sm:min-w-[36px] sm:min-h-[36px] flex items-center justify-center rounded-xl text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors disabled:opacity-40"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Status / Progress / Alert Banners */}
        {(isPreparing || errorMsg || successMsg || (!isPreparing && failedImagesCount > 0)) && (
          <div className="no-print shrink-0 px-4 py-2 bg-slate-50 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-700 space-y-1.5">
            {isPreparing && (
              <div className="flex items-center gap-3 text-xs text-slate-700 dark:text-slate-200">
                <Loader2 className="w-4 h-4 text-blue-600 animate-spin shrink-0" />
                <div className="flex-1 min-w-0">
                  <div className="flex justify-between items-center mb-1">
                    <span className="font-semibold">
                      {progress.total > 0
                        ? `Đang nạp hình ảnh & chữ ký (${progress.loaded}/${progress.total})...`
                        : 'Đang tổng hợp dữ liệu báo cáo & NCR liên kết...'}
                    </span>
                    <span className="font-mono font-bold tabular-nums">{pct}%</span>
                  </div>
                  <div className="w-full h-1.5 bg-slate-200 dark:bg-slate-700 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-blue-600 transition-all duration-200"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              </div>
            )}

            {errorMsg && (
              <div className="flex items-center gap-2 text-xs font-semibold text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 px-3 py-1.5 rounded-lg">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{errorMsg}</span>
              </div>
            )}

            {successMsg && (
              <div className="flex items-center gap-2 text-xs font-semibold text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 px-3 py-1.5 rounded-lg">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{successMsg}</span>
              </div>
            )}

            {!isPreparing && failedImagesCount > 0 && !errorMsg && (
              <div className="flex items-center gap-2 text-xs font-medium text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 px-3 py-1.5 rounded-lg">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>
                  Có {failedImagesCount} ảnh không tải được từ máy chủ — đã đánh dấu khung thay thế an toàn để không gián đoạn xuất PDF.
                </span>
              </div>
            )}
          </div>
        )}

        {/* Scrollable A4 White Paper Stage (748px = exact 198mm printable width for A4 with 6mm left/right margins) */}
        <div className="iso-print-scroll flex-1 min-h-0 overflow-auto bg-slate-200 dark:bg-slate-950 p-3 sm:p-6">
          <div className="iso-print-frame w-[748px] mx-auto bg-white shadow-lg border border-slate-300">
            <div
              ref={exportRef}
              className="iso-print-paper w-full bg-white text-slate-900"
            >
              <IsoReportA4Document
                mode={mode}
                inspection={inspection}
                ncr={ncr}
                linkedNcrs={linkedNcrs}
                mediaMap={mediaMap}
                qrCodeUrl={resolvedQrUrl}
                exportedAtLabel={exportedAtLabel}
              />
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};
