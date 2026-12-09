import React from 'react';
import { CheckStatus, Inspection, NCR } from '../../types';
import {
  computeInspectionStats,
  extractImageSource,
  formatPdfDate,
  getReportTypeMeta,
  ResolvedMediaEntry,
} from '../utils/pdfExportUtils';

export interface IsoReportA4DocumentProps {
  mode: 'inspection' | 'ncr';
  inspection?: Inspection;
  ncr?: NCR;
  linkedNcrs?: NCR[];
  mediaMap: Map<string, ResolvedMediaEntry>;
  qrCodeUrl?: string;
  exportedAtLabel?: string;
}

const CHECK_STATUS_STYLES: Record<string, { label: string; badge: string }> = {
  PASS: {
    label: 'ĐẠT (PASS)',
    badge: 'bg-emerald-50 text-emerald-800 border-emerald-300',
  },
  FAIL: {
    label: 'KHÔNG ĐẠT (FAIL)',
    badge: 'bg-red-50 text-red-800 border-red-300',
  },
  CONDITIONAL: {
    label: 'CÓ ĐIỀU KIỆN',
    badge: 'bg-amber-50 text-amber-800 border-amber-300',
  },
  NA: {
    label: 'K.ÁP DỤNG (N/A)',
    badge: 'bg-slate-100 text-slate-600 border-slate-300',
  },
  PENDING: {
    label: 'CHỜ KIỂM',
    badge: 'bg-slate-100 text-slate-700 border-slate-300',
  },
};

function getCheckStyle(status?: string) {
  const key = String(status || 'PENDING').trim().toUpperCase();
  return CHECK_STATUS_STYLES[key] || {
    label: key || '---',
    badge: 'bg-slate-100 text-slate-700 border-slate-300',
  };
}

function getInspectionStatusStyle(status?: string) {
  const st = String(status || 'DRAFT').trim().toUpperCase();
  if (['APPROVED', 'LOCKED', 'COMPLETED', 'CLOSED'].includes(st)) {
    return 'bg-emerald-50 text-emerald-800 border-emerald-400';
  }
  if (st === 'VERIFIED') {
    return 'bg-cyan-50 text-cyan-800 border-cyan-400';
  }
  if (['REJECTED', 'FAILED', 'FLAGGED'].includes(st)) {
    return 'bg-red-50 text-red-800 border-red-400';
  }
  if (['PENDING', 'SUBMITTED', 'ASSIGNED', 'IN_PROGRESS', 'CORRECTED'].includes(st)) {
    return 'bg-amber-50 text-amber-800 border-amber-400';
  }
  return 'bg-slate-100 text-slate-700 border-slate-300';
}

function getSeverityStyle(severity?: string) {
  const sv = String(severity || 'MINOR').trim().toUpperCase();
  if (sv === 'CRITICAL') return 'bg-red-700 text-white border-red-800';
  if (sv === 'MAJOR') return 'bg-orange-50 text-orange-800 border-orange-400';
  return 'bg-blue-50 text-blue-800 border-blue-300';
}

const ReportImageFigure: React.FC<{
  rawImg: any;
  caption: string;
  mediaMap: Map<string, ResolvedMediaEntry>;
  heightClass?: string;
}> = ({ rawImg, caption, mediaMap, heightClass = 'h-36' }) => {
  const rawSrc = extractImageSource(rawImg);
  const resolved = rawSrc ? mediaMap.get(rawSrc) : undefined;
  const imgSrc = resolved?.dataUrl || (rawSrc.startsWith('data:') ? rawSrc : '');
  const timestamp =
    typeof rawImg === 'object' && rawImg?.created_at
      ? formatPdfDate(rawImg.created_at, true)
      : '';

  return (
    <figure className="iso-avoid-break border border-slate-300 bg-white rounded overflow-hidden flex flex-col">
      <div className={`${heightClass} w-full bg-slate-50 flex items-center justify-center p-1 overflow-hidden`}>
        {imgSrc ? (
          <img
            src={imgSrc}
            alt={caption}
            className="max-w-full max-h-full w-auto h-auto object-contain"
          />
        ) : (
          <div className="text-center px-2 py-3 text-[10px] text-slate-500 font-mono">
            <div className="font-semibold text-red-700 uppercase">Không tải được ảnh</div>
            {resolved?.error && <div className="text-[9px] mt-0.5 text-slate-500">{resolved.error}</div>}
          </div>
        )}
      </div>
      <figcaption className="px-2 py-1 border-t border-slate-200 bg-slate-50 text-[9px] font-medium text-slate-700 flex items-center justify-between gap-1">
        <span className="truncate">{caption}</span>
        {timestamp && timestamp !== '---' && (
          <span className="font-mono text-[8px] text-slate-500 shrink-0 tabular-nums">{timestamp}</span>
        )}
      </figcaption>
    </figure>
  );
};

const PhotoGridSection: React.FC<{
  title: string;
  images: any[];
  mediaMap: Map<string, ResolvedMediaEntry>;
  cols?: 2 | 3;
  heightClass?: string;
}> = ({ title, images, mediaMap, cols = 3, heightClass = 'h-36' }) => {
  if (!Array.isArray(images) || images.length === 0) return null;
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between border-b border-slate-300 pb-1">
        <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-900">
          {title}
        </h3>
        <span className="text-[10px] font-mono font-semibold text-slate-600 tabular-nums">
          {images.length} ảnh
        </span>
      </div>
      <div className={`grid ${cols === 2 ? 'grid-cols-2' : 'grid-cols-3'} gap-2.5`}>
        {images.map((img, idx) => (
          <ReportImageFigure
            key={idx}
            rawImg={img}
            caption={`${title} #${idx + 1}`}
            mediaMap={mediaMap}
            heightClass={heightClass}
          />
        ))}
      </div>
    </section>
  );
};

const NcrDetailBlock: React.FC<{
  ncr: NCR;
  index?: number;
  mediaMap: Map<string, ResolvedMediaEntry>;
  standalone?: boolean;
}> = ({ ncr, index, mediaMap, standalone = false }) => {
  const beforeImgs = Array.isArray(ncr.imagesBefore) ? ncr.imagesBefore : [];
  const afterImgs = Array.isArray(ncr.imagesAfter) ? ncr.imagesAfter : [];
  const shortId = String(ncr.id || '').split('-').pop() || ncr.id;
  const createdDisplay = formatPdfDate(ncr.createdDate || ncr.created_at, true);
  const closedDisplay = ncr.closedDate || ncr.closed_date || ncr.closed_at
    ? formatPdfDate(ncr.closedDate || ncr.closed_date || ncr.closed_at, true)
    : '';
  const isClosed = String(ncr.status || '').toUpperCase() === 'CLOSED';

  return (
    <div className="border border-slate-300 bg-white rounded-sm overflow-hidden">
      {/* NCR Header */}
      <div className="iso-avoid-break bg-slate-100 border-b border-slate-300 px-3 py-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {!standalone && index !== undefined && (
            <span className="px-1.5 py-0.5 bg-slate-800 text-white text-[10px] font-mono font-bold rounded-sm tabular-nums">
              NCR #{index + 1}
            </span>
          )}
          <span className="text-[11px] font-mono font-bold text-slate-900 tabular-nums">
            Mã: {ncr.id}
          </span>
          {ncr.defect_code && (
            <span className="text-[10px] font-mono font-semibold px-1.5 py-0.5 bg-white border border-slate-300 text-slate-700 rounded-sm">
              Lỗi: {ncr.defect_code}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <span
            className={`px-2 py-0.5 text-[9px] font-bold uppercase border rounded-sm ${getSeverityStyle(
              ncr.severity
            )}`}
          >
            {ncr.severity || 'MINOR'}
          </span>
          <span
            className={`px-2 py-0.5 text-[9px] font-bold uppercase border rounded-sm ${getInspectionStatusStyle(
              ncr.status
            )}`}
          >
            {ncr.status || 'OPEN'}
          </span>
        </div>
      </div>

      {/* Metadata + Analysis Table */}
      <div className="p-3 space-y-2.5">
        <table className="w-full border-collapse text-[11px] iso-avoid-break">
          <tbody>
            <tr>
              <td className="border border-slate-300 bg-slate-50 px-2.5 py-1.5 font-semibold text-slate-600 w-[18%]">
                Người báo cáo
              </td>
              <td className="border border-slate-300 px-2.5 py-1.5 font-semibold text-slate-900 w-[32%]">
                {ncr.createdBy || ncr.created_by || ncr.inspectorName || '---'}
              </td>
              <td className="border border-slate-300 bg-slate-50 px-2.5 py-1.5 font-semibold text-slate-600 w-[18%]">
                Ngày ghi nhận
              </td>
              <td className="border border-slate-300 px-2.5 py-1.5 font-mono text-slate-900 w-[32%] tabular-nums">
                {createdDisplay}
              </td>
            </tr>
            <tr>
              <td className="border border-slate-300 bg-slate-50 px-2.5 py-1.5 font-semibold text-slate-600">
                Người phụ trách
              </td>
              <td className="border border-slate-300 px-2.5 py-1.5 font-semibold text-slate-900">
                {ncr.responsiblePerson || ncr.responsible_person || 'Chưa phân công'}
              </td>
              <td className="border border-slate-300 bg-slate-50 px-2.5 py-1.5 font-semibold text-slate-600">
                Hạn xử lý
              </td>
              <td className="border border-slate-300 px-2.5 py-1.5 font-mono text-slate-900 tabular-nums">
                {ncr.deadline ? formatPdfDate(ncr.deadline) : 'ASAP'}
              </td>
            </tr>
            {(standalone || isClosed || ncr.closedBy || ncr.closed_by) && (
              <tr>
                <td className="border border-slate-300 bg-slate-50 px-2.5 py-1.5 font-semibold text-slate-600">
                  Phiếu QC gốc
                </td>
                <td className="border border-slate-300 px-2.5 py-1.5 font-mono text-slate-900 tabular-nums">
                  {ncr.inspection_id || `#${shortId}`}
                </td>
                <td className="border border-slate-300 bg-slate-50 px-2.5 py-1.5 font-semibold text-slate-600">
                  Phê duyệt đóng
                </td>
                <td className="border border-slate-300 px-2.5 py-1.5 text-slate-900">
                  {ncr.closedBy || ncr.closed_by
                    ? `${ncr.closedBy || ncr.closed_by}${closedDisplay ? ` (${closedDisplay})` : ''}`
                    : 'Chưa đóng'}
                </td>
              </tr>
            )}
          </tbody>
        </table>

        {/* Description / Root Cause / Solution */}
        <div className="space-y-2 text-[11px]">
          <div className="iso-avoid-break border border-slate-300 rounded-sm p-2.5 bg-red-50/40">
            <div className="text-[9px] font-bold uppercase tracking-wider text-red-800 mb-1">
              Mô tả sự không phù hợp (Issue Description)
            </div>
            <p className="text-slate-900 font-semibold leading-relaxed whitespace-pre-wrap">
              {ncr.issueDescription || ncr.description || 'Không có mô tả chi tiết.'}
            </p>
          </div>

          <div className="grid grid-cols-2 gap-2.5 iso-avoid-break">
            <div className="border border-slate-300 rounded-sm p-2.5 bg-slate-50">
              <div className="text-[9px] font-bold uppercase tracking-wider text-slate-600 mb-1">
                Nguyên nhân gốc rễ (Root Cause)
              </div>
              <p className="text-slate-900 leading-relaxed whitespace-pre-wrap">
                {ncr.rootCause || ncr.root_cause || 'Chưa cập nhật nguyên nhân.'}
              </p>
            </div>
            <div className="border border-slate-300 rounded-sm p-2.5 bg-blue-50/40">
              <div className="text-[9px] font-bold uppercase tracking-wider text-blue-900 mb-1">
                Biện pháp khắc phục (Action Plan)
              </div>
              <p className="text-slate-900 leading-relaxed whitespace-pre-wrap">
                {ncr.solution || ncr.corrective_action || 'Chưa cập nhật biện pháp khắc phục.'}
              </p>
            </div>
          </div>
        </div>

        {/* Before / After Evidence Grids */}
        {(beforeImgs.length > 0 || afterImgs.length > 0) && (
          <div className="grid grid-cols-2 gap-3 pt-1">
            <div className="space-y-1.5">
              <div className="text-[10px] font-bold uppercase tracking-wider text-red-800 border-b border-red-200 pb-0.5 flex justify-between">
                <span>Hiện trạng lỗi (Before)</span>
                <span className="font-mono tabular-nums">{beforeImgs.length} ảnh</span>
              </div>
              {beforeImgs.length > 0 ? (
                <div className="grid grid-cols-2 gap-2">
                  {beforeImgs.map((img, i) => (
                    <ReportImageFigure
                      key={i}
                      rawImg={img}
                      caption={`Trước XL #${i + 1}`}
                      mediaMap={mediaMap}
                      heightClass="h-28"
                    />
                  ))}
                </div>
              ) : (
                <div className="border border-dashed border-slate-300 p-3 text-center text-[10px] text-slate-500">
                  Không có ảnh hiện trạng
                </div>
              )}
            </div>

            <div className="space-y-1.5">
              <div className="text-[10px] font-bold uppercase tracking-wider text-emerald-800 border-b border-emerald-200 pb-0.5 flex justify-between">
                <span>Minh chứng khắc phục (After)</span>
                <span className="font-mono tabular-nums">{afterImgs.length} ảnh</span>
              </div>
              {afterImgs.length > 0 ? (
                <div className="grid grid-cols-2 gap-2">
                  {afterImgs.map((img, i) => (
                    <ReportImageFigure
                      key={i}
                      rawImg={img}
                      caption={`Sau XL #${i + 1}`}
                      mediaMap={mediaMap}
                      heightClass="h-28"
                    />
                  ))}
                </div>
              ) : (
                <div className="border border-dashed border-slate-300 p-3 text-center text-[10px] text-slate-500">
                  Chưa có ảnh khắc phục
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export const IsoReportA4Document: React.FC<IsoReportA4DocumentProps> = ({
  mode,
  inspection,
  ncr,
  linkedNcrs = [],
  mediaMap,
  qrCodeUrl,
  exportedAtLabel,
}) => {
  const typeMeta = getReportTypeMeta(mode === 'ncr' ? 'NCR' : inspection?.type);
  const exportedLabel = exportedAtLabel || formatPdfDate(Date.now(), true);

  if (mode === 'ncr' && ncr) {
    const shortId = String(ncr.id || '').split('-').pop() || ncr.id;
    return (
      <div
        className="w-[794px] min-w-[794px] max-w-[794px] bg-white text-slate-900 px-7 py-6 space-y-4 shadow-none"
        style={{
          fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, sans-serif',
          colorScheme: 'light',
        }}
      >
        {/* MASTHEAD */}
        <header className="iso-avoid-break border-b-2 border-slate-900 pb-3 flex items-start justify-between gap-4">
          <div className="space-y-1 flex-1">
            <div className="flex items-center gap-2">
              <span className="text-[10px] font-bold uppercase tracking-widest text-blue-800">
                AA CORPORATION · HỆ THỐNG QUẢN LÝ CHẤT LƯỢNG (ISO 9001:2015)
              </span>
              <span className="px-1.5 py-0.5 bg-slate-900 text-white text-[9px] font-mono font-bold">
                {typeMeta.isoCode}
              </span>
            </div>
            <h1 className="text-[16px] font-bold uppercase tracking-tight text-slate-900 leading-snug">
              {typeMeta.titleVi}
            </h1>
            <p className="text-[10px] font-mono uppercase tracking-wider text-slate-500">
              {typeMeta.subtitleEn}
            </p>
          </div>
          <div className="text-right space-y-1 shrink-0">
            <span
              className={`inline-block px-2.5 py-0.5 text-[10px] font-bold uppercase border rounded-sm ${getInspectionStatusStyle(
                ncr.status
              )}`}
            >
              {ncr.status}
            </span>
            <div className="text-[11px] font-mono font-bold text-slate-800 tabular-nums">
              #{shortId}
            </div>
          </div>
        </header>

        {/* PROJECT METADATA */}
        <section className="iso-avoid-break">
          <table className="w-full border-collapse text-[11px]">
            <tbody>
              <tr>
                <td className="border border-slate-300 bg-slate-100 px-2.5 py-1.5 font-semibold text-slate-700 w-[18%]">
                  Mã dự án
                </td>
                <td className="border border-slate-300 px-2.5 py-1.5 font-mono font-bold text-blue-800 w-[32%] tabular-nums">
                  {ncr.ma_ct || '---'}
                </td>
                <td className="border border-slate-300 bg-slate-100 px-2.5 py-1.5 font-semibold text-slate-700 w-[18%]">
                  Số PO / LSX
                </td>
                <td className="border border-slate-300 px-2.5 py-1.5 font-mono font-semibold text-slate-900 w-[32%] tabular-nums">
                  {ncr.po_number || '---'}
                </td>
              </tr>
              <tr>
                <td className="border border-slate-300 bg-slate-100 px-2.5 py-1.5 font-semibold text-slate-700">
                  Tên công trình
                </td>
                <td className="border border-slate-300 px-2.5 py-1.5 font-semibold text-slate-900" colSpan={3}>
                  {ncr.ten_ct || '---'}
                </td>
              </tr>
              <tr>
                <td className="border border-slate-300 bg-slate-100 px-2.5 py-1.5 font-semibold text-slate-700">
                  Hạng mục
                </td>
                <td className="border border-slate-300 px-2.5 py-1.5 font-semibold text-slate-900">
                  {ncr.ten_hang_muc || ncr.title || '---'}
                </td>
                <td className="border border-slate-300 bg-slate-100 px-2.5 py-1.5 font-semibold text-slate-700">
                  Xưởng / Đơn vị
                </td>
                <td className="border border-slate-300 px-2.5 py-1.5 font-semibold text-slate-900">
                  {ncr.workshop || '---'}
                </td>
              </tr>
            </tbody>
          </table>
        </section>

        {/* FULL NCR BODY */}
        <NcrDetailBlock ncr={ncr} mediaMap={mediaMap} standalone={true} />

        {/* SIGN-OFF SUMMARY */}
        <section className="iso-avoid-break pt-2">
          <div className="grid grid-cols-3 border border-slate-300 divide-x divide-slate-300 text-center text-[11px]">
            <div className="p-3 space-y-2">
              <div className="text-[10px] font-bold uppercase text-slate-600">Người lập báo cáo NCR</div>
              <div className="h-10 flex items-center justify-center text-[10px] text-slate-500 font-mono">
                {formatPdfDate(ncr.createdDate || ncr.created_at, true)}
              </div>
              <div className="font-bold uppercase text-slate-900 border-t border-slate-200 pt-1.5">
                {ncr.createdBy || ncr.created_by || ncr.inspectorName || '---'}
              </div>
            </div>
            <div className="p-3 space-y-2">
              <div className="text-[10px] font-bold uppercase text-slate-600">Người phụ trách xử lý</div>
              <div className="h-10 flex items-center justify-center text-[10px] text-slate-500 font-mono">
                Hạn: {ncr.deadline ? formatPdfDate(ncr.deadline) : 'ASAP'}
              </div>
              <div className="font-bold uppercase text-slate-900 border-t border-slate-200 pt-1.5">
                {ncr.responsiblePerson || ncr.responsible_person || 'Chưa phân công'}
              </div>
            </div>
            <div className="p-3 space-y-2">
              <div className="text-[10px] font-bold uppercase text-slate-600">Phê duyệt & Đóng NCR</div>
              <div className="h-10 flex items-center justify-center text-[10px] text-slate-500 font-mono">
                {ncr.closedDate || ncr.closed_date || ncr.closed_at
                  ? formatPdfDate(ncr.closedDate || ncr.closed_date || ncr.closed_at, true)
                  : ncr.status || 'OPEN'}
              </div>
              <div className="font-bold uppercase text-slate-900 border-t border-slate-200 pt-1.5">
                {ncr.closedBy || ncr.closed_by || 'Chờ đóng hồ sơ'}
              </div>
            </div>
          </div>
        </section>

        <footer className="border-t border-slate-300 pt-2 flex items-center justify-between text-[9px] font-mono text-slate-500">
          <span>AA CORPORATION · QMS DIGITAL ISO 9001:2015</span>
          <span className="tabular-nums">Xuất lúc (GMT+7): {exportedLabel}</span>
        </footer>
      </div>
    );
  }

  if (!inspection) return null;

  const stats = computeInspectionStats(inspection);
  const materials = Array.isArray(inspection.materials) ? inspection.materials : [];
  const items = Array.isArray(inspection.items) ? inspection.items : [];
  const isOneTier = ['IQC', 'SITE'].includes(typeMeta.code);

  const deliveryNoteImages =
    inspection.deliveryNoteImages && inspection.deliveryNoteImages.length > 0
      ? inspection.deliveryNoteImages
      : inspection.deliveryNoteImage
      ? [inspection.deliveryNoteImage]
      : [];
  const reportImages =
    inspection.reportImages && inspection.reportImages.length > 0
      ? inspection.reportImages
      : inspection.reportImage
      ? [inspection.reportImage]
      : [];
  const generalImages = Array.isArray(inspection.images) ? inspection.images : [];
  const supportingDocs = Array.isArray(inspection.supportingDocs) ? inspection.supportingDocs : [];

  const poOrPr =
    inspection.po_number || inspection.poNumber || inspection.pr_number || inspection.prNumber || '';
  const headcode = inspection.headcode || inspection.ma_nha_may || '';
  const supplierDisplay = inspection.supplier || inspection.supplierName || '';
  const supplierAddress = inspection.supplierAddress || inspection.dia_chi_xuong || '';
  const workshopStageDisplay = [
    inspection.workshop,
    inspection.inspectionStage || inspection.stage,
    inspection.subStage,
  ]
    .filter(Boolean)
    .join(' / ');

  const prodSigRaw = inspection.productionSignature || inspection.production_signature || '';
  const hasProdColumn = Boolean(
    prodSigRaw || inspection.productionName || inspection.productionComment
  );

  const resolveSignatureSrc = (raw?: string) => {
    const src = extractImageSource(raw);
    if (!src) return '';
    return mediaMap.get(src)?.dataUrl || (src.startsWith('data:') ? src : '');
  };

  const qcSigSrc = resolveSignatureSrc(inspection.signature);
  const l1SigSrc = resolveSignatureSrc(inspection.teamLeadSignature);
  const l2SigSrc = resolveSignatureSrc(inspection.managerSignature);
  const prodSigSrc = resolveSignatureSrc(prodSigRaw);

  // Build ordered metadata pairs cleanly
  const metaRows: Array<{ label: string; value: string; mono?: boolean }> = [
    { label: 'Mã công trình / Dự án', value: inspection.ma_ct || '---', mono: true },
    { label: 'Tên công trình', value: inspection.ten_ct || '---' },
    { label: 'Tên hạng mục / Sản phẩm', value: inspection.ten_hang_muc || '---' },
    { label: 'Mã NM / Headcode', value: headcode || '---', mono: true },
    { label: 'Số PO / PR', value: poOrPr || '---', mono: true },
    { label: 'Ngày kiểm tra', value: formatPdfDate(inspection.date || inspection.created_at), mono: true },
    { label: 'QC Thẩm định', value: inspection.inspectorName || '---' },
    { label: 'Xưởng / Công đoạn', value: workshopStageDisplay || '---' },
  ];

  if (inspection.booking_code) {
    metaRows.push({ label: 'Mã Book QC', value: inspection.booking_code, mono: true });
  }
  if (supplierDisplay) {
    metaRows.push({ label: 'Nhà cung cấp / GCN', value: supplierDisplay });
  }
  if (supplierAddress) {
    metaRows.push({ label: 'Địa chỉ xưởng / NCC', value: supplierAddress });
  }
  if (inspection.nguoi_lien_he || inspection.so_dien_thoai) {
    metaRows.push({
      label: 'Liên hệ NCC',
      value: [inspection.nguoi_lien_he, inspection.so_dien_thoai].filter(Boolean).join(' · '),
    });
  }
  if (typeMeta.code === 'SITE' || inspection.location || inspection.coord_x !== undefined) {
    metaRows.push({
      label: 'Vị trí lắp đặt',
      value: inspection.location || '---',
    });
    if (inspection.coord_x !== undefined) {
      metaRows.push({
        label: 'Tọa độ mặt bằng',
        value: `X: ${Number(inspection.coord_x).toFixed(1)}% · Y: ${Number(inspection.coord_y ?? 0).toFixed(1)}%`,
        mono: true,
      });
    }
  }

  // Pair metaRows into 2-column table rows
  const pairedMetaRows: Array<[typeof metaRows[0], typeof metaRows[0] | null]> = [];
  for (let i = 0; i < metaRows.length; i += 2) {
    pairedMetaRows.push([metaRows[i], metaRows[i + 1] || null]);
  }

  return (
    <div
      className="w-[794px] min-w-[794px] max-w-[794px] bg-white text-slate-900 px-7 py-6 space-y-4 shadow-none"
      style={{
        fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, sans-serif',
        colorScheme: 'light',
      }}
    >
      {/* 1. CORPORATE HEADER + QR */}
      <header className="iso-avoid-break border-b-2 border-slate-900 pb-3 flex items-start justify-between gap-4">
        <div className="space-y-1 flex-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[10px] font-bold uppercase tracking-widest text-blue-800">
              AA CORPORATION · QMS ISO 9001:2015
            </span>
            <span className="px-1.5 py-0.5 bg-slate-900 text-white text-[9px] font-mono font-bold">
              {typeMeta.isoCode}
            </span>
            <span
              className={`px-2 py-0.5 text-[9px] font-bold uppercase border rounded-sm ${getInspectionStatusStyle(
                inspection.status
              )}`}
            >
              {inspection.status}
            </span>
          </div>
          <h1 className="text-[16px] font-bold uppercase tracking-tight text-slate-900 leading-snug">
            {typeMeta.titleVi}
          </h1>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] font-mono text-slate-600">
            <span>{typeMeta.subtitleEn}</span>
            <span>·</span>
            <span className="font-bold text-slate-900 tabular-nums">ID: {inspection.id}</span>
          </div>
        </div>

        {qrCodeUrl && (
          <div className="border border-slate-300 p-1 bg-white text-center shrink-0">
            <img src={qrCodeUrl} alt="QR xác thực" className="w-14 h-14 object-contain mx-auto" />
            <div className="text-[7px] font-mono font-bold uppercase text-slate-600 mt-0.5">
              SCAN TO VERIFY
            </div>
          </div>
        )}
      </header>

      {/* 2. METADATA GRID */}
      <section className="iso-avoid-break space-y-2">
        <table className="w-full border-collapse text-[11px]">
          <tbody>
            {pairedMetaRows.map(([left, right], idx) => (
              <tr key={idx}>
                <td className="border border-slate-300 bg-slate-100 px-2.5 py-1.5 font-semibold text-slate-700 w-[18%]">
                  {left.label}
                </td>
                <td
                  className={`border border-slate-300 px-2.5 py-1.5 text-slate-900 w-[32%] ${
                    left.mono ? 'font-mono font-semibold tabular-nums' : 'font-semibold'
                  }`}
                >
                  {left.value}
                </td>
                {right ? (
                  <>
                    <td className="border border-slate-300 bg-slate-100 px-2.5 py-1.5 font-semibold text-slate-700 w-[18%]">
                      {right.label}
                    </td>
                    <td
                      className={`border border-slate-300 px-2.5 py-1.5 text-slate-900 w-[32%] ${
                        right.mono ? 'font-mono font-semibold tabular-nums' : 'font-semibold'
                      }`}
                    >
                      {right.value}
                    </td>
                  </>
                ) : (
                  <td className="border border-slate-300 px-2.5 py-1.5 bg-slate-50" colSpan={2} />
                )}
              </tr>
            ))}
          </tbody>
        </table>

        {supportingDocs.length > 0 && (
          <div className="border border-slate-300 bg-slate-50 px-3 py-2 text-[10px]">
            <div className="font-bold uppercase tracking-wider text-slate-700 mb-1">
              Hồ sơ / Tài liệu kỹ thuật đối chiếu:
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {supportingDocs.map((doc: any, idx: number) => (
                <span key={doc?.id || idx} className="inline-flex items-center gap-1 font-medium text-slate-800">
                  <span className="font-mono font-bold">
                    {doc?.verified ? '[✓]' : '[ ]'}
                  </span>
                  <span>{doc?.name || `Tài liệu #${idx + 1}`}</span>
                </span>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* 3. KPI SUMMARY */}
      {(stats.ins > 0 || stats.ipo > 0 || stats.itemTotal > 0) && (
        <section className="iso-avoid-break space-y-1.5">
          {(stats.ins > 0 || stats.ipo > 0) ? (
            <table className="w-full border-collapse text-center tabular-nums">
              <thead>
                <tr className="bg-slate-100 text-[9px] font-bold uppercase text-slate-700">
                  <th className="border border-slate-300 px-2 py-1">SL IPO / Đơn hàng</th>
                  <th className="border border-slate-300 px-2 py-1">SL Kiểm tra</th>
                  <th className="border border-slate-300 px-2 py-1 text-emerald-800">Đạt</th>
                  <th className="border border-slate-300 px-2 py-1 text-emerald-800 bg-emerald-50">Tỷ lệ Đạt</th>
                  <th className="border border-slate-300 px-2 py-1 text-red-800">Hỏng</th>
                  <th className="border border-slate-300 px-2 py-1 text-red-800 bg-red-50">Tỷ lệ Hỏng</th>
                </tr>
              </thead>
              <tbody>
                <tr className="font-mono text-[13px] font-bold">
                  <td className="border border-slate-300 px-2 py-1.5 text-slate-800">
                    {stats.ipo} {inspection.dvt ? <span className="text-[10px] font-sans font-normal text-slate-600">{inspection.dvt}</span> : null}
                  </td>
                  <td className="border border-slate-300 px-2 py-1.5 text-blue-800">{stats.ins}</td>
                  <td className="border border-slate-300 px-2 py-1.5 text-emerald-700">{stats.pas}</td>
                  <td className="border border-slate-300 px-2 py-1.5 text-emerald-800 bg-emerald-50/70">{stats.passRate}%</td>
                  <td className="border border-slate-300 px-2 py-1.5 text-red-700">{stats.fai}</td>
                  <td className="border border-slate-300 px-2 py-1.5 text-red-800 bg-red-50/70">{stats.failRate}%</td>
                </tr>
              </tbody>
            </table>
          ) : (
            <table className="w-full border-collapse text-center tabular-nums">
              <thead>
                <tr className="bg-slate-100 text-[9px] font-bold uppercase text-slate-700">
                  <th className="border border-slate-300 px-2 py-1">Tổng tiêu chí</th>
                  <th className="border border-slate-300 px-2 py-1 text-emerald-800 bg-emerald-50">Đạt (PASS)</th>
                  <th className="border border-slate-300 px-2 py-1 text-red-800 bg-red-50">Không đạt (FAIL)</th>
                  <th className="border border-slate-300 px-2 py-1 text-amber-800 bg-amber-50">Có điều kiện</th>
                </tr>
              </thead>
              <tbody>
                <tr className="font-mono text-[13px] font-bold">
                  <td className="border border-slate-300 px-2 py-1.5 text-slate-800">{stats.itemTotal}</td>
                  <td className="border border-slate-300 px-2 py-1.5 text-emerald-800 bg-emerald-50/70">{stats.itemPass}</td>
                  <td className="border border-slate-300 px-2 py-1.5 text-red-800 bg-red-50/70">{stats.itemFail}</td>
                  <td className="border border-slate-300 px-2 py-1.5 text-amber-800 bg-amber-50/70">{stats.itemCond}</td>
                </tr>
              </tbody>
            </table>
          )}
        </section>
      )}

      {/* 4. GENERAL EVIDENCE PHOTOS & DELIVERY / NCC REPORT PHOTOS */}
      <PhotoGridSection
        title="Ảnh hiện trường / Hàng hóa tổng quát"
        images={generalImages}
        mediaMap={mediaMap}
        cols={3}
        heightClass="h-36"
      />
      <PhotoGridSection
        title="Ảnh phiếu giao nhận hàng"
        images={deliveryNoteImages}
        mediaMap={mediaMap}
        cols={3}
        heightClass="h-36"
      />
      <PhotoGridSection
        title="Ảnh báo cáo Nhà cung cấp / CO-CQ"
        images={reportImages}
        mediaMap={mediaMap}
        cols={3}
        heightClass="h-36"
      />

      {/* 5. EXPANDED MATERIALS SECTION (IQC / SQC_VT / SQC_BTP / SQC_TP) */}
      {materials.length > 0 && (
        <section className="space-y-3">
          <div className="border-b-2 border-slate-800 pb-1 flex items-center justify-between">
            <h2 className="text-[12px] font-bold uppercase tracking-wider text-slate-900">
              Danh mục Vật tư / Sản phẩm kiểm tra ({materials.length})
            </h2>
          </div>

          <div className="space-y-3">
            {materials.map((mat: any, mIdx: number) => {
              const matItems = Array.isArray(mat?.items) ? mat.items : [];
              const matImgs = Array.isArray(mat?.images) ? mat.images : [];
              const mIns = Number(mat?.inspectQty || 0);
              const mPas = Number(mat?.passQty || 0);
              const mFai = Number(mat?.failQty || 0);
              const mRate = mIns > 0 ? ((mPas / mIns) * 100).toFixed(1) : '0.0';

              return (
                <div key={mat?.id || mIdx} className="border border-slate-300 rounded-sm overflow-hidden">
                  {/* Material Header */}
                  <div className="iso-avoid-break bg-slate-100 border-b border-slate-300 px-3 py-2 space-y-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[11px] font-bold text-slate-900 uppercase">
                          {mIdx + 1}. {mat?.name || mat?.itemName || 'Vật tư / Hạng mục'}
                        </div>
                        {(mat?.specifications || (mat?.itemName && mat?.name && mat.itemName !== mat.name)) && (
                          <div className="text-[10px] text-slate-600 mt-0.5">
                            {[mat?.itemName !== mat?.name ? mat?.itemName : '', mat?.specifications]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0 font-mono text-[9px] font-bold">
                        {mat?.materialCode && (
                          <span className="px-1.5 py-0.5 bg-white border border-slate-300 text-blue-800">
                            {mat.materialCode}
                          </span>
                        )}
                        {mat?.projectCode && (
                          <span className="px-1.5 py-0.5 bg-white border border-slate-300 text-slate-700">
                            {mat.projectCode}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="grid grid-cols-6 gap-1.5 text-[10px] pt-1 border-t border-slate-200 tabular-nums">
                      <div>
                        <span className="text-slate-500">Chủng loại: </span>
                        <span className="font-semibold text-slate-900">{mat?.category || '---'}</span>
                      </div>
                      <div>
                        <span className="text-slate-500">Chế độ: </span>
                        <span className="font-semibold text-slate-900">{mat?.inspectType || '100%'}</span>
                      </div>
                      <div>
                        <span className="text-slate-500">Giao: </span>
                        <span className="font-mono font-bold text-slate-900">
                          {mat?.deliveryQty ?? mat?.orderQty ?? 0} {mat?.unit || ''}
                        </span>
                      </div>
                      <div>
                        <span className="text-slate-500">Kiểm: </span>
                        <span className="font-mono font-bold text-blue-800">{mIns}</span>
                      </div>
                      <div>
                        <span className="text-slate-500">Đạt: </span>
                        <span className="font-mono font-bold text-emerald-700">
                          {mPas} ({mRate}%)
                        </span>
                      </div>
                      <div>
                        <span className="text-slate-500">Hỏng: </span>
                        <span className="font-mono font-bold text-red-700">{mFai}</span>
                      </div>
                    </div>
                  </div>

                  {/* Material sub-criteria */}
                  {matItems.length > 0 && (
                    <table className="w-full border-collapse text-[10.5px]">
                      <thead>
                        <tr className="bg-slate-50 text-[9px] font-bold uppercase text-slate-600">
                          <th className="border-b border-r border-slate-300 px-2 py-1 w-8 text-center">STT</th>
                          <th className="border-b border-r border-slate-300 px-2.5 py-1 text-left">
                            Nội dung tiêu chí kiểm tra & Ghi chú
                          </th>
                          <th className="border-b border-slate-300 px-2 py-1 w-28 text-center">Kết quả</th>
                        </tr>
                      </thead>
                      <tbody>
                        {matItems.map((sub: any, sIdx: number) => {
                          const stInfo = getCheckStyle(sub?.status);
                          const subImgs = Array.isArray(sub?.images) ? sub.images : [];
                          return (
                            <React.Fragment key={sub?.id || sIdx}>
                              <tr className="iso-avoid-break">
                                <td className="border-b border-r border-slate-200 px-2 py-1.5 text-center font-mono text-slate-600 align-top tabular-nums">
                                  {sIdx + 1}
                                </td>
                                <td className="border-b border-r border-slate-200 px-2.5 py-1.5 align-top">
                                  <div className="font-semibold text-slate-900">
                                    {sub?.label || sub?.name || `Tiêu chí #${sIdx + 1}`}
                                  </div>
                                  {sub?.category && (
                                    <div className="text-[9px] text-slate-500 uppercase mt-0.5">
                                      Nhóm: {sub.category}
                                    </div>
                                  )}
                                  {sub?.notes && (
                                    <div className="text-[10px] italic text-slate-700 mt-1 bg-slate-50 px-2 py-1 border-l-2 border-slate-400">
                                      {sub.notes}
                                    </div>
                                  )}
                                  {sub?.ncr && (
                                    <div className="text-[9px] font-bold text-red-800 mt-1">
                                      Liên kết NCR: #{String(sub.ncr.id || '').split('-').pop()} ({sub.ncr.status || 'OPEN'})
                                    </div>
                                  )}
                                </td>
                                <td className="border-b border-slate-200 px-2 py-1.5 text-center align-top">
                                  <span
                                    className={`inline-block px-1.5 py-0.5 text-[9px] font-bold uppercase border rounded-sm ${stInfo.badge}`}
                                  >
                                    {stInfo.label}
                                  </span>
                                </td>
                              </tr>
                              {subImgs.length > 0 && (
                                <tr className="iso-avoid-break">
                                  <td colSpan={3} className="border-b border-slate-200 bg-slate-50/60 p-2">
                                    <div className="grid grid-cols-3 gap-2">
                                      {subImgs.map((img: any, iIdx: number) => (
                                        <ReportImageFigure
                                          key={iIdx}
                                          rawImg={img}
                                          caption={`${sub?.label || 'Tiêu chí'} #${iIdx + 1}`}
                                          mediaMap={mediaMap}
                                          heightClass="h-28"
                                        />
                                      ))}
                                    </div>
                                  </td>
                                </tr>
                              )}
                            </React.Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  )}

                  {/* Material-level images */}
                  {matImgs.length > 0 && (
                    <div className="p-2.5 bg-slate-50/70 border-t border-slate-200 space-y-1.5">
                      <div className="text-[9px] font-bold uppercase tracking-wider text-slate-600">
                        Ảnh minh chứng vật tư ({matImgs.length} ảnh)
                      </div>
                      <div className="grid grid-cols-3 gap-2">
                        {matImgs.map((img: any, iIdx: number) => (
                          <ReportImageFigure
                            key={iIdx}
                            rawImg={img}
                            caption={`${mat?.name || 'Vật tư'} #${iIdx + 1}`}
                            mediaMap={mediaMap}
                            heightClass="h-28"
                          />
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 6. TOP-LEVEL CHECKLIST ITEMS (PQC / FQC / FSR / STEP / SPR / SITE / SQC_VT items) */}
      {items.length > 0 && (
        <section className="space-y-2">
          <div className="border-b-2 border-slate-800 pb-1 flex items-center justify-between">
            <h2 className="text-[12px] font-bold uppercase tracking-wider text-slate-900">
              Bảng Chi Tiết Kết Quả Kiểm Tra ({items.length} hạng mục)
            </h2>
          </div>
          <table className="w-full border-collapse text-[11px]">
            <thead>
              <tr className="bg-slate-100 text-[9.5px] font-bold uppercase text-slate-700">
                <th className="border border-slate-300 px-2 py-1.5 w-9 text-center">STT</th>
                <th className="border border-slate-300 px-2 py-1.5 w-[20%] text-left">Nhóm / Công đoạn</th>
                <th className="border border-slate-300 px-2.5 py-1.5 text-left">
                  Nội dung tiêu chí & Ghi chú kiểm tra
                </th>
                <th className="border border-slate-300 px-2 py-1.5 w-28 text-center">Kết quả</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item: any, idx: number) => {
                const stInfo = getCheckStyle(item?.status);
                const itemImgs = Array.isArray(item?.images) ? item.images : [];
                const isFail = String(item?.status || '').toUpperCase() === CheckStatus.FAIL;

                return (
                  <React.Fragment key={item?.id || idx}>
                    <tr className={`iso-avoid-break ${isFail ? 'bg-red-50/40' : ''}`}>
                      <td className="border border-slate-300 px-2 py-1.5 text-center font-mono text-slate-600 align-top tabular-nums">
                        {idx + 1}
                      </td>
                      <td className="border border-slate-300 px-2 py-1.5 text-[10px] font-semibold uppercase text-slate-700 align-top">
                        {item?.category || item?.stage || '---'}
                      </td>
                      <td className="border border-slate-300 px-2.5 py-1.5 align-top">
                        <div className="font-semibold text-slate-900 leading-snug">
                          {item?.label || item?.name || `Hạng mục #${idx + 1}`}
                        </div>
                        {item?.standard && (
                          <div className="text-[9.5px] text-slate-600 mt-0.5">
                            Tiêu chuẩn: {item.standard}
                          </div>
                        )}
                        {item?.notes && (
                          <div className="text-[10px] italic text-slate-700 mt-1 bg-slate-50 px-2 py-1 border-l-2 border-slate-400">
                            "{item.notes}"
                          </div>
                        )}
                        {item?.ncr && (
                          <div className="text-[9.5px] font-bold text-red-800 mt-1">
                            NCR liên quan: #{String(item.ncr.id || '').split('-').pop()} · Trạng thái: {item.ncr.status || 'OPEN'} · Mức độ: {item.ncr.severity || 'MINOR'}
                          </div>
                        )}
                      </td>
                      <td className="border border-slate-300 px-2 py-1.5 text-center align-top">
                        <span
                          className={`inline-block px-2 py-0.5 text-[9px] font-bold uppercase border rounded-sm ${stInfo.badge}`}
                        >
                          {stInfo.label}
                        </span>
                      </td>
                    </tr>
                    {itemImgs.length > 0 && (
                      <tr className="iso-avoid-break">
                        <td colSpan={4} className="border border-slate-300 bg-slate-50/60 p-2">
                          <div className="grid grid-cols-3 gap-2">
                            {itemImgs.map((img: any, imgIdx: number) => (
                              <ReportImageFigure
                                key={imgIdx}
                                rawImg={img}
                                caption={`Mục ${idx + 1} · Ảnh #${imgIdx + 1}`}
                                mediaMap={mediaMap}
                                heightClass="h-28"
                              />
                            ))}
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </section>
      )}

      {/* 7. OFFICIAL SUMMARY & PRODUCTION/SUPPLIER COMMENT */}
      {(inspection.summary || inspection.productionComment) && (
        <section className="iso-avoid-break space-y-2">
          <div className="border-b border-slate-300 pb-1">
            <h2 className="text-[11px] font-bold uppercase tracking-wider text-slate-900">
              Kết luận & Ý kiến xác nhận chính thức
            </h2>
          </div>
          <div className="space-y-2 text-[11px]">
            {inspection.summary && (
              <div className="border border-slate-300 bg-slate-50 p-2.5 rounded-sm">
                <div className="text-[9px] font-bold uppercase text-slate-600 mb-0.5">
                  Kết luận tổng hợp của QC:
                </div>
                <p className="text-slate-900 whitespace-pre-wrap leading-relaxed">
                  {inspection.summary}
                </p>
              </div>
            )}
            {inspection.productionComment && (
              <div className="border border-slate-300 bg-blue-50/30 p-2.5 rounded-sm">
                <div className="text-[9px] font-bold uppercase text-blue-900 mb-0.5">
                  Ý kiến Đại diện Sản xuất / Nhà cung cấp:
                </div>
                <p className="text-slate-900 whitespace-pre-wrap leading-relaxed">
                  {inspection.productionComment}
                </p>
              </div>
            )}
          </div>
        </section>
      )}

      {/* 8. LINKED NCR APPENDIX */}
      {linkedNcrs.length > 0 && (
        <section className="space-y-3 pt-1">
          <div className="border-b-2 border-red-800 pb-1 flex items-center justify-between">
            <h2 className="text-[12px] font-bold uppercase tracking-wider text-red-900">
              Phụ Lục: Hồ Sơ Không Phù Hợp (NCR) Liên Quan ({linkedNcrs.length})
            </h2>
            <span className="text-[9.5px] font-mono font-bold text-red-800 uppercase">
              ISO 9001 Corrective Action Record
            </span>
          </div>
          <div className="space-y-3">
            {linkedNcrs.map((ln, idx) => (
              <NcrDetailBlock
                key={ln.id || idx}
                ncr={ln}
                index={idx}
                mediaMap={mediaMap}
                standalone={false}
              />
            ))}
          </div>
        </section>
      )}

      {/* 9. ISO SIGN-OFF MATRIX */}
      <section className="iso-avoid-break pt-2 space-y-1.5">
        <div className="border-b border-slate-300 pb-1">
          <h2 className="text-[11px] font-bold uppercase tracking-wider text-slate-900">
            Xác nhận & Phê duyệt hồ sơ ISO
          </h2>
        </div>

        <div
          className={`grid ${
            isOneTier
              ? hasProdColumn
                ? 'grid-cols-3'
                : 'grid-cols-2'
              : hasProdColumn
              ? 'grid-cols-4'
              : 'grid-cols-3'
          } border border-slate-300 divide-x divide-slate-300 text-center`}
        >
          {/* QC Inspector */}
          <div className="p-2.5 flex flex-col justify-between">
            <div>
              <div className="text-[9.5px] font-bold uppercase text-slate-700">
                Người lập (QC)
              </div>
              <div className="text-[8.5px] text-slate-500">Kiểm tra & ghi nhận</div>
            </div>
            <div className="h-20 my-2 border border-dashed border-slate-300 bg-white flex items-center justify-center p-1">
              {qcSigSrc ? (
                <img src={qcSigSrc} alt="Chữ ký QC" className="max-h-full max-w-full object-contain" />
              ) : (
                <span className="text-[9px] text-slate-400 italic">Chưa ký</span>
              )}
            </div>
            <div className="space-y-0.5">
              <div className="text-[10.5px] font-bold uppercase text-slate-900">
                {inspection.inspectorName || '---'}
              </div>
              <div className="text-[8.5px] font-mono text-slate-500 tabular-nums">
                {formatPdfDate(inspection.qcDate || inspection.date || inspection.created_at, true)}
              </div>
            </div>
          </div>

          {/* L1 Team Lead (only 2-tier) */}
          {!isOneTier && (
            <div className="p-2.5 flex flex-col justify-between">
              <div>
                <div className="text-[9.5px] font-bold uppercase text-slate-700">
                  Xác nhận L1 (Tổ trưởng)
                </div>
                <div className="text-[8.5px] text-slate-500">Rà soát kỹ thuật</div>
              </div>
              <div className="h-20 my-2 border border-dashed border-slate-300 bg-white flex flex-col items-center justify-center p-1">
                {l1SigSrc ? (
                  <img src={l1SigSrc} alt="Chữ ký L1" className="max-h-full max-w-full object-contain" />
                ) : l2SigSrc ? (
                  <div className="text-center px-1">
                    <div className="text-[9px] font-bold uppercase text-amber-800">
                      L2 duyệt vượt cấp
                    </div>
                    {inspection.l2BypassReason && (
                      <div className="text-[8px] text-slate-600 mt-0.5 line-clamp-3">
                        Lý do: {inspection.l2BypassReason}
                      </div>
                    )}
                  </div>
                ) : (
                  <span className="text-[9px] text-slate-400 italic">Chưa xác nhận</span>
                )}
              </div>
              <div className="space-y-0.5">
                <div className="text-[10.5px] font-bold uppercase text-slate-900">
                  {inspection.teamLeadName || (l2SigSrc ? 'L2 duyệt vượt cấp' : '---')}
                </div>
                <div className="text-[8.5px] font-mono text-slate-500 tabular-nums">
                  {inspection.teamLeadDate ? formatPdfDate(inspection.teamLeadDate, true) : '---'}
                </div>
              </div>
            </div>
          )}

          {/* L2 Manager / QA */}
          <div className="p-2.5 flex flex-col justify-between">
            <div>
              <div className="text-[9.5px] font-bold uppercase text-slate-700">
                Phê duyệt {isOneTier ? 'QA / Quản lý' : 'L2 (Trưởng phòng/QA)'}
              </div>
              <div className="text-[8.5px] text-slate-500">Ban hành chính thức</div>
            </div>
            <div className="h-20 my-2 border border-dashed border-slate-300 bg-white flex items-center justify-center p-1">
              {l2SigSrc ? (
                <img src={l2SigSrc} alt="Chữ ký L2" className="max-h-full max-w-full object-contain" />
              ) : (
                <span className="text-[9px] text-slate-400 italic">Chưa phê duyệt</span>
              )}
            </div>
            <div className="space-y-0.5">
              <div className="text-[10.5px] font-bold uppercase text-slate-900">
                {inspection.managerName || '---'}
              </div>
              <div className="text-[8.5px] font-mono text-slate-500 tabular-nums">
                {inspection.managerDate ? formatPdfDate(inspection.managerDate, true) : '---'}
              </div>
            </div>
          </div>

          {/* Production / Supplier Representative */}
          {hasProdColumn && (
            <div className="p-2.5 flex flex-col justify-between">
              <div>
                <div className="text-[9.5px] font-bold uppercase text-slate-700">
                  Đại diện SX / NCC
                </div>
                <div className="text-[8.5px] text-slate-500">Xác nhận tiếp nhận</div>
              </div>
              <div className="h-20 my-2 border border-dashed border-slate-300 bg-white flex items-center justify-center p-1">
                {prodSigSrc ? (
                  <img src={prodSigSrc} alt="Chữ ký SX/NCC" className="max-h-full max-w-full object-contain" />
                ) : (
                  <span className="text-[9px] text-slate-400 italic">Chưa ký</span>
                )}
              </div>
              <div className="space-y-0.5">
                <div className="text-[10.5px] font-bold uppercase text-slate-900">
                  {inspection.productionName || '---'}
                </div>
                <div className="text-[8.5px] font-mono text-slate-500 tabular-nums">
                  {inspection.productionConfirmedDate
                    ? formatPdfDate(inspection.productionConfirmedDate, true)
                    : '---'}
                </div>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* 10. FOOTER */}
      <footer className="border-t border-slate-300 pt-2 flex items-center justify-between text-[9px] font-mono text-slate-500">
        <span>AA CORPORATION · QMS DIGITAL ISO 9001:2015</span>
        <span className="tabular-nums">Xuất lúc (GMT+7): {exportedLabel}</span>
      </footer>
    </div>
  );
};
