import QRCode from 'qrcode';
import { CheckStatus, Inspection, NCR } from '../../types';
import { fetchNcrs } from '../../services/apiService';
import { getProxyImageUrl } from '../utils';
import { resolveDisplayTopLevelItems } from './materialChecklistHelpers';

export interface PdfReportTypeMeta {
  code: string;
  isoCode: string;
  titleVi: string;
  subtitleEn: string;
}

export const REPORT_TYPE_META: Record<string, PdfReportTypeMeta> = {
  IQC: {
    code: 'IQC',
    isoCode: 'QMS-IQC-01',
    titleVi: 'BÁO CÁO KIỂM TRA VẬT TƯ ĐẦU VÀO',
    subtitleEn: 'INCOMING QUALITY CONTROL REPORT',
  },
  PQC: {
    code: 'PQC',
    isoCode: 'QMS-PQC-02',
    titleVi: 'BÁO CÁO KIỂM TRA TRONG QUÁ TRÌNH SẢN XUẤT',
    subtitleEn: 'IN-PROCESS QUALITY CONTROL REPORT',
  },
  FQC: {
    code: 'FQC',
    isoCode: 'QMS-FQC-03',
    titleVi: 'BÁO CÁO KIỂM TRA THÀNH PHẨM',
    subtitleEn: 'FINAL QUALITY CONTROL REPORT',
  },
  FSR: {
    code: 'FSR',
    isoCode: 'QMS-FSR-04',
    titleVi: 'BÁO CÁO THẨM ĐỊNH HIỆN TRƯỜNG',
    subtitleEn: 'FIELD SERVICE / SITE REVIEW REPORT',
  },
  FRS: {
    code: 'FSR',
    isoCode: 'QMS-FSR-04',
    titleVi: 'BÁO CÁO THẨM ĐỊNH HIỆN TRƯỜNG',
    subtitleEn: 'FIELD SERVICE / SITE REVIEW REPORT',
  },
  STEP: {
    code: 'STEP',
    isoCode: 'QMS-STP-05',
    titleVi: 'BÁO CÁO KIỂM TRA CÔNG ĐOẠN SƠN / VECNI',
    subtitleEn: 'FINISHING STEP VECNI INSPECTION REPORT',
  },
  SPR: {
    code: 'SPR',
    isoCode: 'QMS-SPR-06',
    titleVi: 'BÁO CÁO THẨM ĐỊNH MẪU ĐẦU TIÊN',
    subtitleEn: 'SAMPLE / FIRST PIECE APPROVAL REPORT',
  },
  SITE: {
    code: 'SITE',
    isoCode: 'QMS-SIT-07',
    titleVi: 'BÁO CÁO KIỂM TRA LẮP ĐẶT HIỆN TRƯỜNG',
    subtitleEn: 'SITE INSTALLATION INSPECTION REPORT',
  },
  SQC_VT: {
    code: 'SQC_VT',
    isoCode: 'QMS-SQC-VT',
    titleVi: 'BÁO CÁO NGHIỆM THU GIA CÔNG NGOÀI - VẬT TƯ',
    subtitleEn: 'SUBCONTRACTOR MATERIAL INSPECTION REPORT',
  },
  SQC_MAT: {
    code: 'SQC_VT',
    isoCode: 'QMS-SQC-VT',
    titleVi: 'BÁO CÁO NGHIỆM THU GIA CÔNG NGOÀI - VẬT TƯ',
    subtitleEn: 'SUBCONTRACTOR MATERIAL INSPECTION REPORT',
  },
  SQC_BTP: {
    code: 'SQC_BTP',
    isoCode: 'QMS-SQC-BTP',
    titleVi: 'BÁO CÁO NGHIỆM THU GIA CÔNG NGOÀI - BÁN THÀNH PHẨM',
    subtitleEn: 'SUBCONTRACTOR SEMI-FINISHED INSPECTION REPORT',
  },
  SQC_TP: {
    code: 'SQC_TP',
    isoCode: 'QMS-SQC-TP',
    titleVi: 'BÁO CÁO NGHIỆM THU GIA CÔNG NGOÀI - THÀNH PHẨM',
    subtitleEn: 'SUBCONTRACTOR FINISHED GOODS INSPECTION REPORT',
  },
  NCR: {
    code: 'NCR',
    isoCode: 'QMS-NCR-08',
    titleVi: 'BÁO CÁO SỰ KHÔNG PHÙ HỢP (NCR)',
    subtitleEn: 'NON-CONFORMANCE REPORT (ISO 9001)',
  },
};

export function getReportTypeMeta(type?: string): PdfReportTypeMeta {
  const key = String(type || 'PQC').trim().toUpperCase();
  return (
    REPORT_TYPE_META[key] || {
      code: key || 'QMS',
      isoCode: `QMS-${key || 'RPT'}`,
      titleVi: `BÁO CÁO KIỂM TRA CHẤT LƯỢNG (${key || 'QMS'})`,
      subtitleEn: 'QUALITY MANAGEMENT INSPECTION REPORT',
    }
  );
}

/**
 * Extract the raw image source string from either string or object image payload.
 */
export function extractImageSource(img: any): string {
  if (!img) return '';
  if (typeof img === 'string') return img.trim();
  if (typeof img === 'object') {
    const candidate =
      img.url_hd ||
      img.url ||
      img.file_url ||
      img.fileUrl ||
      img.image_url ||
      img.drive_url ||
      img.url_thumbnail ||
      img.thumbnail ||
      img.id ||
      img.fileId ||
      '';
    return String(candidate || '').trim();
  }
  return '';
}

/**
 * Format timestamps / dates strictly in GMT+7 (Asia/Ho_Chi_Minh).
 */
export function formatPdfDate(val?: string | number | null, includeTime = false): string {
  if (val === undefined || val === null || val === '') return '---';
  const raw = String(val).trim();
  if (!raw) return '---';

  // Already dd/MM/yyyy
  if (!includeTime && /^\d{2}\/\d{2}\/\d{4}$/.test(raw)) {
    return raw;
  }

  // YYYY-MM-DD
  if (!includeTime && /^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const [y, m, d] = raw.split('-');
    return `${d}/${m}/${y}`;
  }

  let dateObj: Date | null = null;
  if (/^\d{10}$/.test(raw)) {
    dateObj = new Date(Number(raw) * 1000);
  } else if (/^\d{13}$/.test(raw)) {
    dateObj = new Date(Number(raw));
  } else {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      dateObj = parsed;
    }
  }

  if (!dateObj || Number.isNaN(dateObj.getTime())) {
    return raw;
  }

  try {
    return new Intl.DateTimeFormat('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      ...(includeTime ? { hour: '2-digit', minute: '2-digit', hour12: false } : {}),
    }).format(dateObj);
  } catch {
    return raw;
  }
}

export function buildPdfFilename(
  mode: 'inspection' | 'ncr',
  inspection?: Inspection,
  ncr?: NCR
): string {
  const sanitize = (v?: string | number) =>
    String(v || 'NA')
      .trim()
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'NA';

  if (mode === 'ncr' && ncr) {
    const dateFormatted = formatPdfDate(ncr.createdDate || ncr.created_at).replace(/\//g, '');
    const shortId = sanitize(String(ncr.id || '').split('-').pop() || ncr.id);
    return `NCR_${sanitize(ncr.ma_ct)}_${shortId}_${sanitize(dateFormatted)}.pdf`;
  }

  const ins = inspection;
  const typeMeta = getReportTypeMeta(ins?.type);
  const rawDate = formatPdfDate(ins?.date || ins?.created_at || ins?.createdAt);
  const dateStr = rawDate !== '---' ? rawDate.replace(/\//g, '') : 'NA';
  const refCode = sanitize(ins?.headcode || ins?.ma_nha_may || ins?.po_number || ins?.poNumber || ins?.id?.split('-').pop());
  return `${typeMeta.code}_Report_${sanitize(ins?.ma_ct)}_${refCode}_${dateStr}.pdf`;
}

export interface InspectionPdfStats {
  ipo: number;
  ins: number;
  pas: number;
  fai: number;
  passRate: string;
  failRate: string;
  itemTotal: number;
  itemPass: number;
  itemFail: number;
  itemCond: number;
}

export function computeInspectionStats(inspection: Inspection): InspectionPdfStats {
  let ins = Number(inspection.inspectedQuantity || 0);
  let pas = Number(inspection.passedQuantity || 0);
  let fai = Number(inspection.failedQuantity || 0);
  let ipo = Number(inspection.so_luong_ipo || 0);

  const mats = Array.isArray(inspection.materials) ? inspection.materials : [];
  if (ins === 0 && mats.length > 0) {
    ins = mats.reduce((acc, m) => acc + (Number(m?.inspectQty) || 0), 0);
    pas = mats.reduce((acc, m) => acc + (Number(m?.passQty) || 0), 0);
    fai = mats.reduce((acc, m) => acc + (Number(m?.failQty) || 0), 0);
  }
  if (ipo === 0 && mats.length > 0) {
    ipo = mats.reduce((acc, m) => acc + (Number(m?.orderQty) || Number(m?.deliveryQty) || 0), 0);
  }

  // Count checklist items across visible top-level items & material sub-items
  const topItems = resolveDisplayTopLevelItems(inspection);
  const matItems = mats.flatMap((m) => (Array.isArray(m?.items) ? m.items : []));
  const allItems = [...topItems, ...matItems];

  let itemPass = 0;
  let itemFail = 0;
  let itemCond = 0;
  for (const it of allItems) {
    const st = String(it?.status || '').toUpperCase();
    if (st === CheckStatus.PASS) itemPass++;
    else if (st === CheckStatus.FAIL) itemFail++;
    else if (st === CheckStatus.CONDITIONAL) itemCond++;
  }

  return {
    ipo,
    ins,
    pas,
    fai,
    passRate: ins > 0 ? ((pas / ins) * 100).toFixed(1) : '0.0',
    failRate: ins > 0 ? ((fai / ins) * 100).toFixed(1) : '0.0',
    itemTotal: allItems.length,
    itemPass,
    itemFail,
    itemCond,
  };
}

function normalizeNcrObject(raw: any, fallbackInspection?: Inspection): NCR {
  const imagesBefore = Array.isArray(raw?.imagesBefore)
    ? raw.imagesBefore
    : Array.isArray(raw?.images)
    ? raw.images
    : [];
  const imagesAfter = Array.isArray(raw?.imagesAfter) ? raw.imagesAfter : [];
  return {
    ...raw,
    id: String(raw?.id || '').trim() || `NCR-${Date.now()}`,
    status: String(raw?.status || 'OPEN').toUpperCase(),
    severity: String(raw?.severity || 'MINOR').toUpperCase(),
    defect_code: raw?.defect_code || raw?.defectCode || '',
    issueDescription: raw?.issueDescription || raw?.description || '',
    description: raw?.description || raw?.issueDescription || '',
    rootCause: raw?.rootCause || raw?.root_cause || '',
    root_cause: raw?.root_cause || raw?.rootCause || '',
    solution: raw?.solution || raw?.corrective_action || '',
    corrective_action: raw?.corrective_action || raw?.solution || '',
    responsiblePerson: raw?.responsiblePerson || raw?.responsible_person || '',
    responsible_person: raw?.responsible_person || raw?.responsiblePerson || '',
    deadline: raw?.deadline || '',
    createdBy: raw?.createdBy || raw?.created_by || raw?.inspectorName || fallbackInspection?.inspectorName || '',
    createdDate: raw?.createdDate || raw?.created_at || fallbackInspection?.date || '',
    closedBy: raw?.closedBy || raw?.closed_by || '',
    closedDate: raw?.closedDate || raw?.closed_date || raw?.closed_at || '',
    ma_ct: raw?.ma_ct || fallbackInspection?.ma_ct || '',
    ten_ct: raw?.ten_ct || fallbackInspection?.ten_ct || '',
    ten_hang_muc: raw?.ten_hang_muc || fallbackInspection?.ten_hang_muc || '',
    workshop: raw?.workshop || fallbackInspection?.workshop || '',
    po_number: raw?.po_number || fallbackInspection?.po_number || fallbackInspection?.poNumber || '',
    inspection_id: raw?.inspection_id || fallbackInspection?.id || '',
    imagesBefore,
    imagesAfter,
  };
}

/**
 * Hydrate & deduplicate ALL NCRs associated with an inspection
 * (including DB table records of all statuses OPEN..CLOSED + embedded item.ncr / mat.ncr).
 */
export async function collectAndMergeLinkedNcrs(
  inspection: Inspection,
  isGuest = false
): Promise<NCR[]> {
  const byId = new Map<string, NCR>();
  const byItemId = new Map<string, string>();

  const registerNcr = (raw: any, preferNew = false) => {
    if (!raw || typeof raw !== 'object') return;
    const norm = normalizeNcrObject(raw, inspection);
    const key = norm.id;
    const itemId = String(norm.item_id || raw.itemId || '').trim();

    if (byId.has(key)) {
      const existing = byId.get(key)!;
      byId.set(key, preferNew ? mergeNcrDetail(existing, norm) : mergeNcrDetail(norm, existing));
    } else if (itemId && byItemId.has(itemId)) {
      const mappedId = byItemId.get(itemId)!;
      const existing = byId.get(mappedId)!;
      const merged = preferNew ? mergeNcrDetail(existing, norm) : mergeNcrDetail(norm, existing);
      byId.set(mappedId, merged);
    } else {
      byId.set(key, norm);
      if (itemId) byItemId.set(itemId, key);
    }
  };

  // 1. Pre-hydrated linkedNcrs (e.g., from public QR share)
  if (Array.isArray(inspection.linkedNcrs)) {
    for (const n of inspection.linkedNcrs) registerNcr(n, true);
  }

  // 2. Fetch full NCR records from PostgreSQL API if authenticated
  if (!isGuest && inspection.id) {
    try {
      const res = await fetchNcrs({ inspectionId: inspection.id }, 1, 100);
      const rows = Array.isArray(res?.items) ? res.items : [];
      for (const row of rows) {
        registerNcr(row, true);
      }
    } catch (err) {
      console.warn('collectAndMergeLinkedNcrs fetch warning:', err);
    }
  }

  // 3. Embedded item.ncr & mat.ncr inside inspection JSON
  const scanItems = (items: any[]) => {
    for (const it of items) {
      if (it?.ncr && typeof it.ncr === 'object') {
        const hasContent = Boolean(
          it.ncr.id ||
            it.ncr.issueDescription ||
            it.ncr.description ||
            it.ncr.defectCode ||
            it.ncr.defect_code
        );
        if (hasContent) {
          registerNcr(
            {
              ...it.ncr,
              item_id: it.ncr.item_id || it.id,
              defect_code: it.ncr.defect_code || it.ncr.defectCode || '',
              imagesBefore:
                Array.isArray(it.ncr.imagesBefore) && it.ncr.imagesBefore.length > 0
                  ? it.ncr.imagesBefore
                  : Array.isArray(it.images)
                  ? it.images
                  : [],
            },
            false
          );
        }
      }
    }
  };

  if (Array.isArray(inspection.items)) scanItems(inspection.items);
  if (Array.isArray(inspection.materials)) {
    for (const mat of inspection.materials) {
      if ((mat as any)?.ncr && typeof (mat as any).ncr === 'object') {
        registerNcr(
          {
            ...(mat as any).ncr,
            item_id: (mat as any).ncr.item_id || mat.id,
          },
          false
        );
      }
      if (Array.isArray(mat?.items)) scanItems(mat.items);
    }
  }

  // 4. Fallback summary entries (openNcrs) if somehow neither DB nor embedded had them
  if (Array.isArray(inspection.openNcrs)) {
    for (const summaryNcr of inspection.openNcrs) {
      registerNcr(
        {
          id: summaryNcr.id,
          item_id: summaryNcr.itemId,
          defect_code: summaryNcr.defectCode,
          severity: summaryNcr.severity,
          status: summaryNcr.status,
          description: summaryNcr.description,
          issueDescription: summaryNcr.description,
        },
        false
      );
    }
  }

  return Array.from(byId.values());
}

function mergeNcrDetail(base: NCR, priority: NCR): NCR {
  return {
    ...base,
    ...priority,
    issueDescription: priority.issueDescription || base.issueDescription || priority.description || base.description || '',
    description: priority.description || base.description || priority.issueDescription || base.issueDescription || '',
    rootCause: priority.rootCause || base.rootCause || '',
    solution: priority.solution || base.solution || '',
    responsiblePerson: priority.responsiblePerson || base.responsiblePerson || '',
    deadline: priority.deadline || base.deadline || '',
    closedBy: priority.closedBy || base.closedBy || '',
    closedDate: priority.closedDate || base.closedDate || '',
    imagesBefore:
      priority.imagesBefore && priority.imagesBefore.length > 0
        ? priority.imagesBefore
        : base.imagesBefore || [],
    imagesAfter:
      priority.imagesAfter && priority.imagesAfter.length > 0
        ? priority.imagesAfter
        : base.imagesAfter || [],
  };
}

/**
 * Collect every image URL and signature URL needed to render a full PDF report.
 */
export function collectReportMediaUrls(
  mode: 'inspection' | 'ncr',
  inspection?: Inspection,
  ncr?: NCR,
  linkedNcrs: NCR[] = []
): { allUrls: string[]; signatureUrls: Set<string> } {
  const all = new Set<string>();
  const signatures = new Set<string>();

  const addPhoto = (raw: any) => {
    const src = extractImageSource(raw);
    if (src) all.add(src);
  };

  const addSig = (raw: any) => {
    const src = extractImageSource(raw);
    if (src) {
      all.add(src);
      signatures.add(src);
    }
  };

  if (mode === 'inspection' && inspection) {
    (inspection.images || []).forEach(addPhoto);
    const dnImages =
      inspection.deliveryNoteImages ||
      (inspection.deliveryNoteImage ? [inspection.deliveryNoteImage] : []);
    dnImages.forEach(addPhoto);

    const rpImages =
      inspection.reportImages || (inspection.reportImage ? [inspection.reportImage] : []);
    rpImages.forEach(addPhoto);

    resolveDisplayTopLevelItems(inspection).forEach((it) => {
      (it?.images || []).forEach(addPhoto);
    });

    (inspection.materials || []).forEach((mat) => {
      (mat?.images || []).forEach(addPhoto);
      (mat?.items || []).forEach((it: any) => {
        (it?.images || []).forEach(addPhoto);
      });
    });

    addSig(inspection.signature);
    addSig(inspection.teamLeadSignature);
    addSig(inspection.managerSignature);
    addSig(inspection.productionSignature || inspection.production_signature);
    addSig(inspection.pmSignature);

    for (const ln of linkedNcrs) {
      (ln.imagesBefore || []).forEach(addPhoto);
      (ln.imagesAfter || []).forEach(addPhoto);
    }
  }

  if (mode === 'ncr' && ncr) {
    (ncr.imagesBefore || []).forEach(addPhoto);
    (ncr.imagesAfter || []).forEach(addPhoto);
  }

  return { allUrls: Array.from(all), signatureUrls: signatures };
}

export interface ResolvedMediaEntry {
  dataUrl?: string;
  error?: string;
}

function getAuthToken(): string {
  try {
    return localStorage.getItem('aatn_qms_token') || sessionStorage.getItem('aatn_qms_token') || '';
  } catch {
    return '';
  }
}

function loadHtmlImage(src: string, crossOrigin?: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (crossOrigin) img.crossOrigin = crossOrigin;
    img.referrerPolicy = 'no-referrer';
    const timer = window.setTimeout(() => {
      reject(new Error('Image decode timeout'));
    }, 15000);
    img.onload = () => {
      window.clearTimeout(timer);
      resolve(img);
    };
    img.onerror = () => {
      window.clearTimeout(timer);
      reject(new Error('Image decode error'));
    };
    img.src = src;
  });
}

async function rasterizeBlobOrUrl(
  srcUrl: string,
  isSignature: boolean,
  signal?: AbortSignal
): Promise<string> {
  const maxDim = isSignature ? 520 : 1200;

  const drawToDataUrl = (bitmapOrImg: ImageBitmap | HTMLImageElement, width: number, height: number) => {
    const canvas = document.createElement('canvas');
    let w = width || 1;
    let h = height || 1;
    if (w > maxDim || h > maxDim) {
      if (w >= h) {
        h = Math.round((h * maxDim) / w);
        w = maxDim;
      } else {
        w = Math.round((w * maxDim) / h);
        h = maxDim;
      }
    }
    canvas.width = Math.max(1, w);
    canvas.height = Math.max(1, h);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D unavailable');

    if (!isSignature) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(bitmapOrImg, 0, 0, canvas.width, canvas.height);
    return isSignature ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', 0.88);
  };

  if (srcUrl.startsWith('data:image/')) {
    const img = await loadHtmlImage(srcUrl);
    return drawToDataUrl(img, img.naturalWidth || img.width, img.naturalHeight || img.height);
  }

  const proxyUrl = getProxyImageUrl(srcUrl);
  if (!proxyUrl) throw new Error('Empty image URL');

  // Use authenticated fetch for same-origin proxy/storage endpoints
  const isSameOrigin = proxyUrl.startsWith('/') || proxyUrl.startsWith(window.location.origin);
  const headers: Record<string, string> = {};
  if (isSameOrigin) {
    const token = getAuthToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }

  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), 18000);
  const onParentAbort = () => controller.abort();
  signal?.addEventListener('abort', onParentAbort, { once: true });

  try {
    const resp = await fetch(proxyUrl, {
      credentials: 'same-origin',
      headers,
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const blob = await resp.blob();
    if (!blob || blob.size === 0) {
      throw new Error('Empty image payload');
    }

    if (typeof createImageBitmap === 'function') {
      try {
        const bitmap = await createImageBitmap(blob);
        const result = drawToDataUrl(bitmap, bitmap.width, bitmap.height);
        bitmap.close();
        return result;
      } catch {
        // Fallback to ObjectURL + HTMLImageElement below
      }
    }

    const objUrl = URL.createObjectURL(blob);
    try {
      const img = await loadHtmlImage(objUrl);
      return drawToDataUrl(img, img.naturalWidth || img.width, img.naturalHeight || img.height);
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  } finally {
    window.clearTimeout(timeoutId);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

/**
 * Batch preload & rasterize all media URLs to self-contained Data URLs
 * so html2canvas never produces blank boxes or tainted canvas errors.
 */
export async function preloadImagesAsDataUrls(
  urls: string[],
  options: {
    signatureUrls?: Set<string>;
    onProgress?: (loaded: number, total: number) => void;
    signal?: AbortSignal;
  } = {}
): Promise<Map<string, ResolvedMediaEntry>> {
  const uniqueUrls = Array.from(new Set(urls.filter(Boolean)));
  const results = new Map<string, ResolvedMediaEntry>();
  const total = uniqueUrls.length;
  let loaded = 0;

  options.onProgress?.(0, total);
  if (total === 0) return results;

  const concurrency = 4;
  let cursor = 0;

  const worker = async () => {
    while (cursor < uniqueUrls.length) {
      if (options.signal?.aborted) return;
      const idx = cursor++;
      const url = uniqueUrls[idx];
      const isSig = Boolean(options.signatureUrls?.has(url));

      try {
        const dataUrl = await rasterizeBlobOrUrl(url, isSig, options.signal);
        results.set(url, { dataUrl });
      } catch (err: any) {
        results.set(url, { error: err?.message || 'Không tải được ảnh' });
      } finally {
        loaded++;
        options.onProgress?.(loaded, total);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, () => worker()));
  return results;
}

export async function generateInspectionQrDataUrl(inspectionId?: string): Promise<string> {
  if (!inspectionId) return '';
  try {
    const shareUrl = `${window.location.origin}/?share=${inspectionId}`;
    return await QRCode.toDataURL(shareUrl, {
      margin: 1,
      width: 220,
      color: { dark: '#0f172a', light: '#ffffff' },
    });
  } catch {
    return '';
  }
}
