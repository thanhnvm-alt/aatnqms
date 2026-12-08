import { 
  SubcontractorBooking, 
  Inspection, 
  SubcontractorInspection, 
  SubcontractorReinspectionCost, 
  DefectLibraryItem, 
  Supplier,
  User,
  Project,
  Role,
  RoleObject,
  FloorPlan,
  LayoutPin,
  ProjectDocument,
  Workshop,
  Material,
  RelatedSqcResponse,
  RelatedBookingsResponse,
  TraceabilityBundle
} from '../types.js';
import { splitPoTokens } from '../src/utils/poTokens.js';
import { encodeFilterArrayParam } from '../src/utils/filterParams.js';

const getAuthHeaders = (): Record<string, string> => {
  try {
    const token = localStorage.getItem('aatn_qms_token') || sessionStorage.getItem('aatn_qms_token');
    return token ? { 'Authorization': `Bearer ${token}` } : {};
  } catch {
    return {};
  }
};

export function sanitizeHttpErrorText(rawText: string, status: number, fallback?: string): string {
  const text = String(rawText || '').trim();
  const lower = text.toLowerCase();
  const looksLikeHtml =
    lower.includes('<!doctype') ||
    lower.includes('<html') ||
    lower.includes('<!--[if') ||
    lower.includes('<head>') ||
    lower.includes('<body');

  if (looksLikeHtml) {
    if (status === 502 || status === 503 || status === 504) {
      return `Máy chủ hoặc cổng kết nối tạm thời gián đoạn (HTTP ${status}). Vui lòng thử lại sau ít phút.`;
    }
    if (status === 413) {
      return 'Kích thước tệp tải lên vượt quá giới hạn cho phép của máy chủ.';
    }
    if (status === 507) {
      return 'Thư mục Google Drive hệ thống đã chạm giới hạn lưu trữ. Vui lòng liên hệ quản trị viên.';
    }
    return fallback || `Máy chủ trả về phản hồi không hợp lệ (HTTP ${status}). Vui lòng thử lại.`;
  }

  if (!text) return fallback || `Yêu cầu thất bại (HTTP ${status})`;
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error) return String(parsed.error);
      if (parsed?.message) return String(parsed.message);
    } catch {
      // Not raw JSON
    }
  }
  return text.length > 220 ? `${text.slice(0, 220)}...` : text;
}

export function isOptimisticLockConflictError(err: unknown): boolean {
  if (!err) return false;
  const anyErr = err as any;
  if (Number(anyErr?.status) === 409 || Number(anyErr?.statusCode) === 409) return true;
  const msg = String(anyErr?.message || err || '').toLowerCase();
  return msg.includes('optimistic lock') || msg.includes('xung đột dữ liệu') || msg.includes('(409)');
}

export function isAuthExpiredError(err: unknown): boolean {
  if (!err) return false;
  const anyErr = err as any;
  const status = Number(anyErr?.status ?? anyErr?.statusCode);
  if (status === 401) return true;
  const msg = String(anyErr?.message || err || '').toLowerCase();
  return (
    msg.includes('phiên đăng nhập không hợp lệ hoặc đã hết hạn') ||
    msg.includes('qms-auth-expired') ||
    msg.includes('status 401')
  );
}

export function isAuthTokenClientValid(token?: string | null): boolean {
  const raw = String(token || '').trim();
  if (!raw) return false;
  const parts = raw.split('.');
  if (parts.length !== 3) return false;
  try {
    const base64Url = parts[1];
    const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const jsonStr = decodeURIComponent(
      atob(padded)
        .split('')
        .map((c) => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
        .join('')
    );
    const payload = JSON.parse(jsonStr);
    if (!payload || typeof payload !== 'object') return false;
    if (typeof payload.exp === 'number' && payload.exp * 1000 <= Date.now() + 5000) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function hasValidStoredAuthToken(): boolean {
  try {
    const token = localStorage.getItem('aatn_qms_token') || sessionStorage.getItem('aatn_qms_token');
    return isAuthTokenClientValid(token);
  } catch {
    return false;
  }
}

async function apiFetch(url: string, options: RequestInit = {}, retries: number = 2): Promise<any> {
  const headers = {
    ...getAuthHeaders(),
    ...(options.headers || {}),
  };
  const fetchUrl = url.startsWith('http') ? url : url;
  const controller = !options.signal ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), 25000) : null;

  try {
    const response = await fetch(fetchUrl, {
      ...options,
      headers,
      signal: options.signal || controller?.signal,
    });
    if (timeoutId) clearTimeout(timeoutId);
    const contentType = response.headers.get('content-type') || '';

    if (!response.ok) {
      if (response.status === 429 && retries > 0) {
        console.warn(`[apiFetch] Rate limit 429 encountered for ${url}, retrying in 2s... (${retries} retries left)`);
        await new Promise((r) => setTimeout(r, 2000));
        return apiFetch(url, options, retries - 1);
      }

      let errorMsg = `Request failed with status ${response.status}`;
      if (contentType.includes('application/json')) {
        const errorData = await response.json().catch(() => ({ error: 'Unknown error' }));
        errorMsg = sanitizeHttpErrorText(String(errorData.error || errorData.message || ''), response.status, errorMsg);
      } else {
        const text = await response.text().catch(() => '');
        errorMsg = sanitizeHttpErrorText(text, response.status, errorMsg);
      }

      if (response.status === 401) {
        console.warn('Session expired or unauthorized.');
        try {
          if (!url.includes('/api/auth/login') && !url.includes('/api/auth/forgot-password') && !url.includes('/api/auth/reset-password') && !url.includes('/api/public/')) {
            try { localStorage.removeItem('aatn_qms_token'); } catch {}
            try { localStorage.removeItem('aatn_auth_storage'); } catch {}
            try { sessionStorage.removeItem('aatn_qms_token'); } catch {}
            try { sessionStorage.removeItem('aatn_auth_storage'); } catch {}
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('qms-auth-expired'));
            }
          }
        } catch {
          // Ignore storage error
        }
      }
      const err: any = new Error(errorMsg);
      err.status = response.status;
      throw err;
    }

    if (!contentType.includes('application/json')) {
      const text = await response.text();
      const lower = text.trim().toLowerCase();
      if (lower.includes('<!doctype') || lower.includes('<html') || lower.includes('<!--[if')) {
        const msg = sanitizeHttpErrorText(
          text,
          response.status || 502,
          `API returned HTML document instead of JSON (URL: ${url}).`
        );
        if (!url.includes('/api/system/audit-errors')) {
          void fetch('/api/system/audit-errors', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
            body: JSON.stringify({ method: options.method || 'GET', path: url, statusCode: 502, errorMessage: msg }),
          }).catch(() => {});
        }
        const err: any = new Error(msg);
        err.status = 502;
        throw err;
      }
      try {
        return JSON.parse(text);
      } catch (e) {
        throw new Error(`Invalid JSON response from ${url}: ${text.substring(0, 100)}`);
      }
    }

    return await response.json();
  } catch (err: any) {
    if (timeoutId) clearTimeout(timeoutId);
    if (err?.name === 'AbortError') {
      const timeoutErr: any = new Error(`Kết nối quá thời gian chờ cho ${url}`);
      timeoutErr.status = 408;
      throw timeoutErr;
    }
    const isGet = !options.method || options.method.toUpperCase() === 'GET';
    const isRateLimit = err?.status === 429 || err.message?.includes('429') || err.message?.includes('Rate exceeded');
    if ((isGet || isRateLimit) && retries > 0 && (err.name === 'TypeError' || err.message?.includes('Failed to fetch') || err.message?.includes('NetworkError') || isRateLimit)) {
      console.warn(`[apiFetch] Issue for ${url} (${err.message}), retrying in 2s...`);
      await new Promise((r) => setTimeout(r, 2000));
      return apiFetch(url, options, retries - 1);
    }
    if (!err?.status && !url.includes('/api/system/audit-errors')) {
      void fetch('/api/system/audit-errors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
        body: JSON.stringify({
          method: options.method || 'GET',
          path: url,
          statusCode: 503,
          errorMessage: err?.message || 'Network/Fetch failure',
        }),
      }).catch(() => {});
    }
    throw err;
  }
}

// --- AUTHENTICATION API ---
export const verifyUserCredentials = async (username: string, password: string): Promise<any> => {
  return apiFetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
};

export const fetchCurrentSessionUser = async (): Promise<User | null> => {
  const res = await apiFetch('/api/auth/me', { cache: 'no-store' }, 0);
  return res?.user || null;
};

export const changePassword = async (newPassword: string, currentPassword?: string): Promise<any> => {
  return apiFetch('/api/auth/change-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ newPassword, ...(currentPassword ? { currentPassword } : {}) }),
  });
};

export const forgotPassword = async (email: string): Promise<any> => {
  return apiFetch('/api/auth/forgot-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  });
};

export const resetPassword = async (identifier: string, newPassword: string): Promise<any> => {
  return apiFetch('/api/auth/reset-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier, newPassword }),
  });
};

// --- SUBCONTRACTOR BOOKINGS & INSPECTIONS ---
export const fetchSubcontractorBookings = async (filters: any = {}): Promise<{ bookings: SubcontractorBooking[] }> => {
  const params = new URLSearchParams(filters);
  return apiFetch(`/api/subcontractor-bookings?${params.toString()}`);
};

export const fetchSubcontractorBookingById = async (id: string): Promise<SubcontractorBooking | null> => {
  return apiFetch(`/api/subcontractor-bookings/${id}`).catch(() => null);
};

export const createSubcontractorBooking = async (data: any): Promise<SubcontractorBooking> => {
  return apiFetch('/api/subcontractor-bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
};

export const deleteSubcontractorBooking = async (id: string): Promise<{ success: boolean }> => {
  return apiFetch(`/api/subcontractor-bookings/${id}`, {
    method: 'DELETE',
  });
};

export const updateSubcontractorBooking = async (id: string, updates: Partial<SubcontractorBooking>): Promise<SubcontractorBooking> => {
  return apiFetch(`/api/subcontractor-bookings/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(updates),
  });
};

export const reconcileSubcontractorBookingsApi = async () => {
  return apiFetch('/api/subcontractor-bookings/reconcile', {
    method: 'POST',
  });
};

export const manualOverrideBookingStatusApi = async (
  id: string,
  payload: {
    result: 'PASS' | 'FAIL';
    reason: string;
    sqcCode?: string;
    version?: number;
  }
): Promise<SubcontractorBooking> => {
  return apiFetch(`/api/subcontractor-bookings/${encodeURIComponent(id)}/manual-status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
};

export const fetchSubcontractorInspections = async (): Promise<{ inspections: SubcontractorInspection[] }> => {
  return apiFetch('/api/subcontractor-inspections');
};

export const fetchSubcontractorReinspectionCosts = async (): Promise<{ costs: SubcontractorReinspectionCost[] }> => {
  return apiFetch('/api/subcontractor-reinspection-costs');
};

export const fetchRelatedSqcForBooking = async (
  bookingIdOrCode: string,
  signal?: AbortSignal
): Promise<RelatedSqcResponse> => {
  return apiFetch(`/api/subcontractor-bookings/${encodeURIComponent(bookingIdOrCode)}/related-sqc`, {
    signal,
  });
};

export const fetchRelatedBookingsForInspection = async (
  inspectionId: string,
  signal?: AbortSignal
): Promise<RelatedBookingsResponse> => {
  return apiFetch(`/api/inspections/${encodeURIComponent(inspectionId)}/related-bookings`, {
    signal,
  });
};

export const fetchInspectionTraceability = async (
  inspectionId: string,
  signal?: AbortSignal
): Promise<TraceabilityBundle> => {
  return apiFetch(`/api/inspections/${encodeURIComponent(inspectionId)}/traceability`, {
    signal,
  });
};

export const fetchPublicInspectionTraceability = async (
  inspectionId: string,
  signal?: AbortSignal
): Promise<TraceabilityBundle> => {
  return apiFetch(`/api/public/inspections/${encodeURIComponent(inspectionId)}/traceability`, {
    signal,
  });
};

export const fetchTraceabilityByCodes = async (
  params: { ipo?: string; po?: string; pr?: string; q?: string; inspectionId?: string },
  signal?: AbortSignal
): Promise<TraceabilityBundle> => {
  const qs = buildCleanQuery(params);
  return apiFetch(`/api/traceability${qs ? `?${qs}` : ''}`, { signal });
};

// --- SUPPLIERS API ---
export const findSupplierByName = async (name: string): Promise<{ supplier: Supplier | null }> => {
  return apiFetch(`/api/suppliers/find-by-name?name=${encodeURIComponent(name)}`);
};

export const fetchSuppliers = async (search: string = '', page: number = 1, limit: number = 20, sortBy: string = 'reports'): Promise<{ items: Supplier[], total: number }> => {
  const params = new URLSearchParams({ search, page: page.toString(), limit: limit.toString(), sortBy });
  return apiFetch(`/api/suppliers?${params.toString()}`);
};

export const saveSupplier = async (data: Partial<Supplier>): Promise<{ success: boolean, supplier: Supplier }> => {
  return apiFetch('/api/suppliers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
};

export const syncSuppliersFromBookingsApi = async (): Promise<{ success: boolean; updatedCount: number }> => {
  return apiFetch('/api/suppliers/sync-from-bookings', {
    method: 'POST',
  });
};


export const deleteSupplier = async (id: string): Promise<{ success: boolean }> => {
  return apiFetch(`/api/suppliers/${id}`, {
    method: 'DELETE',
  });
};

export const fetchSupplierStats = async (name: string): Promise<any> => {
  return apiFetch(`/api/suppliers/stats?name=${encodeURIComponent(name)}`);
};

export const fetchSupplierInspections = async (name: string): Promise<any> => {
  return apiFetch(`/api/suppliers/inspections?name=${encodeURIComponent(name)}`);
};

export const fetchSupplierMaterials = async (name: string): Promise<any> => {
  return apiFetch(`/api/suppliers/materials?name=${encodeURIComponent(name)}`);
};

// --- PO / PR & MATERIAL AUTO-LOOKUP ---
export const lookupPoMaterials = async (
  q: string,
  options?: { exact?: boolean }
): Promise<{ items: any[] }> => {
  const params = new URLSearchParams({ q });
  if (options?.exact) {
    params.set('exact', '1');
  }
  return apiFetch(`/api/po-materials/lookup?${params.toString()}`);
};

// --- INSPECTIONS API ---
// [Update - Danh Sách Phiếu] - [v3.1.0] - Chuẩn hóa truyền query params và để lỗi API hiển thị đúng Error Boundary
const buildCleanQuery = (filters: any = {}, extra: Record<string, string> = {}) => {
  const params = new URLSearchParams();
  Object.entries({ ...(filters || {}), ...extra }).forEach(([k, v]) => {
    if (Array.isArray(v)) {
      const encoded = encodeFilterArrayParam(v);
      if (encoded) params.set(k, encoded);
    } else if (v !== undefined && v !== null && String(v).trim() !== '') {
      params.set(k, String(v));
    }
  });
  return params.toString();
};

export const fetchInspections = async (filters: any = {}, page: number = 1, limit: number = 200): Promise<{ data: Inspection[], items?: Inspection[], total: number }> => {
  const qs = buildCleanQuery(filters, { page: page.toString(), limit: limit.toString() });
  return apiFetch(`/api/inspections?${qs}`);
};

export const fetchInspectionsDates = async (filters: any = {}): Promise<{ date: string, count?: number }[]> => {
  const qs = buildCleanQuery(filters);
  return apiFetch(`/api/inspections/dates${qs ? `?${qs}` : ''}`);
};

export const fetchInspectionsProjects = async (filters: any = {}): Promise<{ ma_ct: string, ten_ct: string, count: number }[]> => {
  const qs = buildCleanQuery(filters);
  return apiFetch(`/api/inspections/projects${qs ? `?${qs}` : ''}`);
};

export interface InspectionFilterOptionsResponse {
  stages: string[];
  workshops: { value: string; label: string; count: number }[];
  inspectors: { value: string; count: number }[];
  projects: { ma_ct: string; ten_ct: string; count: number }[];
  types: string[];
  statuses: string[];
}

export const fetchInspectionsFilterOptions = async (refresh = false): Promise<InspectionFilterOptionsResponse> => {
  return apiFetch(`/api/inspections/filter-options${refresh ? '?refresh=1' : ''}`);
};

export const fetchInspectionById = async (id: string, options?: { noCache?: boolean }): Promise<Inspection | null> => {
  const cleanId = encodeURIComponent(id);
  const qs = options?.noCache ? `?_t=${Date.now()}` : '';
  const fetchInit: RequestInit = options?.noCache ? { cache: 'no-store' } : {};
  const res = await apiFetch(`/api/inspections/${cleanId}${qs}`, fetchInit).catch(async () => {
    const listRes = await apiFetch(`/api/inspections?search=${cleanId}`);
    const items = Array.isArray(listRes) ? listRes : (listRes?.data || listRes?.items || []);
    return items[0] || null;
  });
  return res?.inspection || res?.data || res || null;
};

export const fetchPublicInspectionById = async (id: string): Promise<Inspection | null> => {
  const res = await apiFetch(`/api/public/inspections/${encodeURIComponent(id)}`).catch(() => null);
  return res?.inspection || res?.data || res || null;
};

export const inferUploadMetaFromPath = (path: string): { type: string; role: string } => {
  const lower = path.toLowerCase();
  if (lower.endsWith('.signature') || lower === 'signature') return { type: 'INSPECTION', role: 'SIGNATURE_QC' };
  if (lower.includes('managersignature')) return { type: 'INSPECTION', role: 'SIGNATURE_MANAGER' };
  if (lower.includes('teamleadsignature')) return { type: 'INSPECTION', role: 'SIGNATURE_TEAMLEAD' };
  if (lower.includes('productionsignature')) return { type: 'INSPECTION', role: 'SIGNATURE_PRODUCTION' };
  if (lower.includes('pmsignature')) return { type: 'INSPECTION', role: 'SIGNATURE_PM' };
  if (lower.includes('receiversignature')) return { type: 'INSPECTION', role: 'SIGNATURE_RECEIVER' };
  if (lower.includes('imagesbefore')) return { type: 'NCR', role: 'NCR_BEFORE' };
  if (lower.includes('imagesafter')) return { type: 'NCR', role: 'NCR_AFTER' };
  if (lower.includes('deliverynoteimages')) return { type: 'INSPECTION', role: 'DELIVERY' };
  if (lower.includes('reportimages')) return { type: 'INSPECTION', role: 'REPORT' };
  if (lower.includes('drawingimages')) return { type: 'INSPECTION', role: 'DRAWING' };
  if (lower.includes('materials')) return { type: 'INSPECTION', role: lower.includes('items') ? 'ITEM' : 'MATERIAL' };
  if (lower.includes('items')) return { type: 'INSPECTION', role: 'ITEM' };
  return { type: 'INSPECTION', role: 'MAIN' };
};

export const preprocessInspectionPayloadForStorage = async (
  inspection: Inspection,
  onProgress?: (pct: number) => void
): Promise<Inspection> => {
  const cloned = JSON.parse(JSON.stringify(inspection));

  // Ensure stage is always synced when form sets inspectionStage (PQC, FQC, FSR, STEP, SPR)
  if ((!cloned.stage || !String(cloned.stage).trim()) && cloned.inspectionStage) {
    cloned.stage = String(cloned.inspectionStage).trim();
  }

  interface PendingDataUriTask {
    parent: any;
    key: string | number;
    dataUri: string;
    path: string;
  }

  const tasks: PendingDataUriTask[] = [];
  const collectDataUris = (node: any, path: string, depth: number = 0) => {
    if (!node || typeof node !== 'object' || depth > 12) return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const val = node[i];
        if (typeof val === 'string' && val.trim().startsWith('data:')) {
          tasks.push({ parent: node, key: i, dataUri: val.trim(), path: `${path}[${i}]` });
        } else if (val && typeof val === 'object') {
          collectDataUris(val, `${path}[${i}]`, depth + 1);
        }
      }
      return;
    }
    for (const [k, val] of Object.entries(node)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const nextPath = path ? `${path}.${k}` : k;
      if (typeof val === 'string' && val.trim().startsWith('data:')) {
        tasks.push({ parent: node, key: k, dataUri: val.trim(), path: nextPath });
      } else if (val && typeof val === 'object') {
        collectDataUris(val, nextPath, depth + 1);
      }
    }
  };

  collectDataUris(cloned, '');

  if (tasks.length > 0) {
    const entityId = String(cloned.id || 'new');
    const ma_ct =
      String(cloned.ma_ct || (cloned as any).projectCode || cloned.ma_nha_may || '').trim() ||
      undefined;
    let completed = 0;
    let uploadedCount = 0;
    const failures: string[] = [];

    await runWithConcurrency(tasks, 3, async (task) => {
      const meta = inferUploadMetaFromPath(task.path);
      try {
        const uploadedUrl = await uploadQMSImage(task.dataUri, {
          entityId,
          ma_ct,
          type: meta.type,
          role: meta.role,
        });
        task.parent[task.key] = uploadedUrl;
        uploadedCount++;
      } catch (err: any) {
        failures.push(`${task.path}: ${sanitizeHttpErrorText(String(err?.message || ''), Number(err?.status || 500), 'Lỗi tải ảnh lên Google Drive')}`);
      } finally {
        completed++;
        onProgress?.(Math.round((completed / tasks.length) * 100));
      }
    });

    if (failures.length > 0) {
      const preservedHint =
        uploadedCount > 0
          ? `${uploadedCount} ảnh/chữ ký đã tải thành công vẫn được giữ lại. `
          : 'Các ảnh/chữ ký đã tải trước đó vẫn được giữ lại. ';
      const partialErr: any = new Error(
        `Không thể tải ${failures.length} ảnh/chữ ký lên Google Drive. ${preservedHint}Vui lòng kiểm tra kết nối và thử lại.\n${failures.slice(0, 3).join('\n')}`
      );
      partialErr.partialPayload = cloned;
      throw partialErr;
    }
  }

  return cloned;
};

export const saveInspectionToSheet = async (inspection: Inspection): Promise<{ success: boolean, inspection: Inspection }> => {
  const processed = await preprocessInspectionPayloadForStorage(inspection);
  return apiFetch('/api/inspections', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(processed),
  });
};

export const deleteInspectionFromSheet = async (id: string): Promise<{ success: boolean }> => {
  return apiFetch(`/api/inspections/${id}`, {
    method: 'DELETE',
  });
};

export const deleteInspection = async (id: string): Promise<{ success: boolean }> => {
  return apiFetch(`/api/inspections/${id}`, {
    method: 'DELETE',
  });
};

export const fetchDeletedInspections = async (): Promise<Inspection[]> => {
  return apiFetch('/api/inspections/deleted').catch(() => []);
};

export const restoreInspection = async (id: string): Promise<{ success: boolean }> => {
  return apiFetch(`/api/inspections/${id}/restore`, {
    method: 'POST',
  });
};

export const permanentDeleteInspection = async (id: string): Promise<{ success: boolean }> => {
  return apiFetch(`/api/inspections/${id}/permanent`, {
    method: 'DELETE',
  });
};

export const fetchDashboardStats = async (filters: any = {}): Promise<any> => {
  const params = new URLSearchParams();
  Object.entries(filters || {}).forEach(([k, v]) => {
    if (Array.isArray(v)) {
      const encoded = encodeFilterArrayParam(v);
      if (encoded) params.set(k, encoded);
    } else if (v !== undefined && v !== null) {
      const str = String(v).trim();
      if (str !== '' && str !== 'ALL') {
        params.set(k, str);
      }
    }
  });
  const qs = params.toString();
  return apiFetch(`/api/dashboard/stats${qs ? `?${qs}` : ''}`);
};

// --- IPO API ---
export const fetchIpoData = async (page: number = 1, limit: number = 50, factoryOrder?: string, maTender?: string) => {
  const params = new URLSearchParams();
  params.append('page', page.toString());
  params.append('limit', limit.toString());
  if (factoryOrder) params.append('factoryOrder', factoryOrder);
  if (maTender) params.append('maTender', maTender);
  return apiFetch(`/api/ipo?${params.toString()}`);
};

export const fetchIpoByFactoryOrder = async (factoryOrder: string) => {
  return apiFetch(`/api/ipo?factoryOrder=${encodeURIComponent(factoryOrder)}`);
};

export const fetchIpoDetailExtended = async (idFactoryOrder: string) => apiFetch(`/api/ipo/detail/${idFactoryOrder}`);

export const saveIpoDetailExtended = async (detail: any) => apiFetch('/api/ipo/detail', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(detail),
});

export const saveIpoDrawingRecord = async (drawing: any) => apiFetch('/api/ipo/drawings', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(drawing),
});

export const saveIpoMaterialRecord = async (material: any) => apiFetch('/api/ipo/materials', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(material),
});

export const saveIpoSampleRecord = async (sample: any) => apiFetch('/api/ipo/samples', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(sample),
});

export const updateIpoSampleRecord = async (id: string, sample: any) => apiFetch(`/api/ipo/samples/${id}`, {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(sample),
});

export const deleteIpoSampleRecord = async (id: string) => apiFetch(`/api/ipo/samples/${id}`, { method: 'DELETE' });

// --- UPLOAD & STORAGE (SIGNED URL ADAPTER) ---
interface UploadStorageMeta {
  entityType?: string;
  type?: string;
  entityId?: string;
  ma_ct?: string;
  role?: string;
}

function normalizeUploadMeta(metadata?: any): UploadStorageMeta {
  if (!metadata) return {};
  if (typeof metadata === 'string') return { role: metadata };
  if (typeof metadata === 'object') {
    return {
      entityType: metadata.entityType || metadata.type || 'GENERAL',
      entityId: metadata.entityId,
      ma_ct: metadata.ma_ct || metadata.maCt || metadata.projectCode || metadata.project_code,
      role: metadata.role,
    };
  }
  return {};
}

export const getSignedDownloadUrl = async (keyOrUrl: string, ttlSeconds: number = 3600): Promise<string> => {
  const params = new URLSearchParams({ key: keyOrUrl, ttlSeconds: String(ttlSeconds) });
  const res = await apiFetch(`/api/storage/signed-download-url?${params.toString()}`);
  return String(res?.url || keyOrUrl);
};

const UPLOAD_TIMEOUT_MS = 90000;
const UPLOAD_MAX_RETRIES = 2;
const UPLOAD_CONCURRENCY_LIMIT = 3;
const AUTO_COMPRESS_MIN_BYTES = 300 * 1024;
const AUTO_COMPRESS_TARGET_BYTES = 500 * 1024;
const AUTO_COMPRESS_MAX_WIDTH = 1600;
const SIGNATURE_COMPRESS_MIN_BYTES = 12 * 1024;
const SIGNATURE_MAX_WIDTH = 420;
const SIGNATURE_MAX_HEIGHT = 140;
const MAX_PREUPLOAD_CACHE_ENTRIES = 60;

const completedDataUriUploadCache = new Map<string, string>();
const inflightDataUriUploadMap = new Map<string, Promise<string>>();

export function isSignatureUploadMeta(meta: UploadStorageMeta): boolean {
  const roleUpper = String(meta.role || '').toUpperCase();
  const typeUpper = String(meta.entityType || meta.type || '').toUpperCase();
  return roleUpper.includes('SIGNATURE') || typeUpper === 'SIGNATURE';
}

function hashStringFast(str: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${str.length}_${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
}

export function buildDataUriUploadCacheKey(dataUri: string, meta: UploadStorageMeta): string {
  const rawType = String(meta.entityType || meta.type || 'GENERAL').trim().toUpperCase();
  const normalizedType =
    rawType === 'INSPECTION' || rawType === 'INSPECTION_IMAGE' || rawType === 'SIGNATURE'
      ? 'INSPECTION'
      : rawType;
  const maCt = String(meta.ma_ct || '').trim().toUpperCase();
  const role = String(meta.role || '').trim().toUpperCase();
  const bucketScope = maCt || normalizedType;
  return `${bucketScope}::${role}::${hashStringFast(dataUri)}`;
}

export function resetUploadCachesForTesting(): void {
  completedDataUriUploadCache.clear();
  inflightDataUriUploadMap.clear();
}

function setCompletedUploadCache(key: string, url: string): void {
  if (completedDataUriUploadCache.has(key)) {
    completedDataUriUploadCache.delete(key);
  } else if (completedDataUriUploadCache.size >= MAX_PREUPLOAD_CACHE_ENTRIES) {
    const oldestKey = completedDataUriUploadCache.keys().next().value;
    if (oldestKey !== undefined) {
      completedDataUriUploadCache.delete(oldestKey);
    }
  }
  completedDataUriUploadCache.set(key, url);
}

async function dataUriToBlob(dataUri: string): Promise<Blob> {
  const commaIdx = dataUri.indexOf(',');
  if (commaIdx > 0) {
    const header = dataUri.slice(5, commaIdx);
    const body = dataUri.slice(commaIdx + 1);
    if (header.includes(';base64')) {
      try {
        const mime = header.split(';')[0] || 'application/octet-stream';
        const binaryStr = atob(body);
        const len = binaryStr.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
          bytes[i] = binaryStr.charCodeAt(i);
        }
        return new Blob([bytes], { type: mime });
      } catch {
        // Fallback to fetch if base64 decode fails
      }
    }
  }
  const res = await fetch(dataUri);
  return res.blob();
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  const effectiveLimit = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  const runners = Array.from({ length: effectiveLimit }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

async function compressSignatureBlobIfNeeded(
  file: File | Blob,
  filename: string,
  origType: string
): Promise<{ blob: Blob; filename: string; contentType: string }> {
  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    file.size <= SIGNATURE_COMPRESS_MIN_BYTES ||
    !(origType === 'image/png' || origType === 'image/jpeg' || origType === 'image/webp')
  ) {
    return { blob: file, filename, contentType: origType };
  }

  try {
    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = (e) => reject(e);
        el.src = objectUrl;
      });
      const srcW = img.naturalWidth || img.width;
      const srcH = img.naturalHeight || img.height;
      if (!srcW || !srcH) {
        return { blob: file, filename, contentType: origType };
      }

      const ratio = Math.min(1, SIGNATURE_MAX_WIDTH / srcW, SIGNATURE_MAX_HEIGHT / srcH);
      const targetW = Math.max(1, Math.round(srcW * ratio));
      const targetH = Math.max(1, Math.round(srcH * ratio));

      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        return { blob: file, filename, contentType: origType };
      }
      ctx.clearRect(0, 0, targetW, targetH);
      ctx.drawImage(img, 0, 0, targetW, targetH);

      const outBlob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/png')
      );
      if (outBlob && outBlob.size > 0 && outBlob.size < file.size) {
        const baseName = filename.replace(/\.[^.]+$/, '') || `signature_${Date.now()}`;
        return {
          blob: outBlob,
          filename: `${baseName}.png`,
          contentType: 'image/png',
        };
      }
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  } catch {
    // Fallback cleanly to original binary
  }

  return { blob: file, filename, contentType: origType };
}

async function compressImageBlobIfNeeded(
  file: File | Blob,
  filename: string,
  meta: UploadStorageMeta
): Promise<{ blob: Blob; filename: string; contentType: string }> {
  const origType = file.type || 'application/octet-stream';
  const isSignature = isSignatureUploadMeta(meta);
  if (isSignature) {
    return compressSignatureBlobIfNeeded(file, filename, origType);
  }
  const isCompressibleRaster =
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    (origType === 'image/jpeg' || origType === 'image/jpg' || origType === 'image/png' || origType === 'image/webp') &&
    file.size > AUTO_COMPRESS_MIN_BYTES;

  if (!isCompressibleRaster) {
    return { blob: file, filename, contentType: origType };
  }

  try {
    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = (e) => reject(e);
        el.src = objectUrl;
      });

      let width = img.naturalWidth || img.width;
      let height = img.naturalHeight || img.height;
      if (!width || !height) {
        return { blob: file, filename, contentType: origType };
      }

      if (width > AUTO_COMPRESS_MAX_WIDTH) {
        height = Math.round((height * AUTO_COMPRESS_MAX_WIDTH) / width);
        width = AUTO_COMPRESS_MAX_WIDTH;
      } else if (height > AUTO_COMPRESS_MAX_WIDTH) {
        width = Math.round((width * AUTO_COMPRESS_MAX_WIDTH) / height);
        height = AUTO_COMPRESS_MAX_WIDTH;
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        return { blob: file, filename, contentType: origType };
      }
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);

      let quality = 0.78;
      let outBlob: Blob | null = null;
      while (quality >= 0.4) {
        outBlob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob((b) => resolve(b), 'image/jpeg', quality)
        );
        if (outBlob && outBlob.size <= AUTO_COMPRESS_TARGET_BYTES) break;
        quality -= 0.12;
      }

      if (outBlob && outBlob.size > 0 && outBlob.size < file.size) {
        const baseName = filename.replace(/\.[^.]+$/, '') || `upload_${Date.now()}`;
        return {
          blob: outBlob,
          filename: `${baseName}.jpg`,
          contentType: 'image/jpeg',
        };
      }
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  } catch {
    // Fallback safely to original binary if canvas fails (e.g. HEIC/corrupt image)
  }

  return { blob: file, filename, contentType: origType };
}

export function isRetryableUploadError(err: any): boolean {
  const status = Number(err?.status || 0);
  const msg = String(err?.message || '');
  if (
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 409 ||
    status === 413 ||
    status === 422 ||
    status === 424 ||
    status === 507
  ) {
    return false;
  }
  const isRateLimitMsg = /rate\s*limit|tần suất/i.test(msg);
  if (
    !isRateLimitMsg &&
    /file limit|storage limit|shared drive|storagequota|quota exceeded|giới hạn tối đa|giới hạn lưu trữ|chạm giới hạn|đạt giới hạn|dung lượng|oauth|chưa cấu hình|hết hạn|thu hồi|đường dẫn lưu trữ tạm/i.test(
      msg
    )
  ) {
    return false;
  }
  if (err?.name === 'AbortError' || status === 408 || status === 429 || status >= 500) return true;
  if (
    err?.name === 'TypeError' ||
    msg.includes('Failed to fetch') ||
    msg.includes('NetworkError') ||
    msg.includes('Load failed')
  ) {
    return true;
  }
  return false;
}

function validateUploadedDriveUrl(rawUrl: string): string {
  const url = String(rawUrl || '').trim();
  if (!url) throw new Error('Server không trả về URL hình ảnh sau khi tải lên Google Drive');
  const isDriveMediaUrl =
    url.startsWith('/api/media/image/') ||
    url.includes('drive.google.com') ||
    url.includes('lh3.googleusercontent.com');
  if (url.includes('/api/storage/files/') || !isDriveMediaUrl) {
    const warnMsg = `Cảnh báo: Máy chủ tải lên trả về đường dẫn lưu trữ tạm (${url}) thay vì Google Drive. Vui lòng cập nhật/Publish lại ứng dụng trước khi lưu ảnh.`;
    const warnErr: any = new Error(warnMsg);
    warnErr.status = 424;
    throw warnErr;
  }
  return url;
}

async function postDirectUploadSingleAttempt(
  uploadBlob: Blob,
  safeFilename: string,
  contentType: string,
  meta: UploadStorageMeta,
  onProgress?: (pct: number) => void
): Promise<string | null> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);

  try {
    onProgress?.(25);
    const params = new URLSearchParams({
      filename: safeFilename,
      entityType: meta.entityType || meta.type || 'GENERAL',
    });
    if (meta.entityId) params.set('entityId', String(meta.entityId));
    if (meta.ma_ct) params.set('ma_ct', String(meta.ma_ct));
    if (meta.role) params.set('role', String(meta.role));

    const resp = await fetch(`/api/storage/upload-direct?${params.toString()}`, {
      method: 'POST',
      headers: {
        ...getAuthHeaders(),
        'Content-Type': contentType,
      },
      body: uploadBlob,
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (resp.status === 404) {
      // Older backend without /api/storage/upload-direct -> fall back transparently to 2-step Signed URL
      return null;
    }

    const respContentType = resp.headers.get('content-type') || '';
    if (!resp.ok) {
      let errMsg = `Lỗi tải tệp lên Google Drive (HTTP ${resp.status})`;
      if (respContentType.includes('application/json')) {
        const errData = await resp.json().catch(() => ({}));
        errMsg = sanitizeHttpErrorText(String(errData.error || errData.message || ''), resp.status, errMsg);
      } else {
        const text = await resp.text().catch(() => '');
        errMsg = sanitizeHttpErrorText(text, resp.status, errMsg);
      }
      if (resp.status === 401 && typeof window !== 'undefined') {
        try {
          window.dispatchEvent(new CustomEvent('qms-auth-expired'));
        } catch {}
      }
      const httpErr: any = new Error(errMsg);
      httpErr.status = resp.status;
      throw httpErr;
    }

    onProgress?.(100);
    const data = await resp.json().catch(() => ({}));
    return validateUploadedDriveUrl(String(data.url || data.accessUrl || ''));
  } catch (err: any) {
    clearTimeout(timeoutId);
    if (err?.name === 'AbortError') {
      const timeoutErr: any = new Error('Tải ảnh lên Google Drive quá thời gian chờ (90s)');
      timeoutErr.name = 'AbortError';
      timeoutErr.status = 408;
      throw timeoutErr;
    }
    throw err;
  }
}

async function postUploadFileSingleAttempt(
  uploadBlob: Blob,
  safeFilename: string,
  contentType: string,
  meta: UploadStorageMeta,
  onProgress?: (pct: number) => void
): Promise<string> {
  if (isSignatureUploadMeta(meta)) {
    const directUrl = await postDirectUploadSingleAttempt(
      uploadBlob,
      safeFilename,
      contentType,
      meta,
      onProgress
    );
    if (directUrl) return directUrl;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);

  try {
    onProgress?.(10);
    // Step 1: Request short-lived HMAC Signed Upload URL from server
    const grant = await apiFetch('/api/storage/signed-upload-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: safeFilename,
        contentType,
        entityType: meta.entityType || meta.type || 'GENERAL',
        entityId: meta.entityId,
        ma_ct: meta.ma_ct,
        role: meta.role,
      }),
      signal: controller.signal,
    });

    if (!grant?.uploadUrl) {
      throw new Error('Máy chủ không cấp được Signed Upload URL.');
    }

    onProgress?.(35);
    // Step 2: PUT binary content to Signed URL -> server uploads directly to Google Drive via System OAuth
    const putResp = await fetch(grant.uploadUrl, {
      method: grant.method || 'PUT',
      headers: { 'Content-Type': contentType },
      body: uploadBlob,
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    const respContentType = putResp.headers.get('content-type') || '';
    if (!putResp.ok) {
      let errMsg = `Lỗi tải tệp lên Google Drive (HTTP ${putResp.status})`;
      if (respContentType.includes('application/json')) {
        const errData = await putResp.json().catch(() => ({}));
        errMsg = sanitizeHttpErrorText(
          String(errData.error || errData.message || ''),
          putResp.status,
          errMsg
        );
      } else {
        const text = await putResp.text().catch(() => '');
        errMsg = sanitizeHttpErrorText(text, putResp.status, errMsg);
      }
      const httpErr: any = new Error(errMsg);
      httpErr.status = putResp.status;
      throw httpErr;
    }

    onProgress?.(100);
    const data = await putResp.json().catch(() => ({}));
    return validateUploadedDriveUrl(String(data.url || grant.accessUrl || ''));
  } catch (err: any) {
    clearTimeout(timeoutId);
    if (err?.name === 'AbortError') {
      const timeoutErr: any = new Error('Tải ảnh lên Google Drive quá thời gian chờ (90s)');
      timeoutErr.name = 'AbortError';
      timeoutErr.status = 408;
      throw timeoutErr;
    }
    throw err;
  }
}

async function postUploadFile(
  file: File | Blob,
  filename?: string,
  metadata?: any,
  onProgress?: (pct: number) => void,
  options?: { suppressAuditError?: boolean }
): Promise<string> {
  const meta = normalizeUploadMeta(metadata);
  const rawFilename = filename || (file instanceof File ? file.name : '') || `upload_${Date.now()}.png`;
  const prepared = await compressImageBlobIfNeeded(file, rawFilename, meta);

  let lastErr: any = null;
  for (let attempt = 0; attempt <= UPLOAD_MAX_RETRIES; attempt++) {
    try {
      return await postUploadFileSingleAttempt(
        prepared.blob,
        prepared.filename,
        prepared.contentType,
        meta,
        onProgress
      );
    } catch (err: any) {
      lastErr = err;
      const canRetry = attempt < UPLOAD_MAX_RETRIES && isRetryableUploadError(err);
      if (!canRetry) break;
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }

  const finalStatus = Number(lastErr?.status || 500);
  const finalMessage = String(lastErr?.message || 'Lỗi tải ảnh lên Google Drive');
  if (!options?.suppressAuditError) {
    void fetch('/api/system/audit-errors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({
        method: isSignatureUploadMeta(meta) ? 'POST' : 'PUT',
        path: isSignatureUploadMeta(meta) ? '/api/storage/upload-direct' : '/api/storage/upload',
        statusCode: finalStatus,
        errorMessage: finalMessage,
      }),
    }).catch(() => {});
  }
  throw lastErr || new Error(finalMessage);
}

async function uploadDataUriWithDedupe(
  dataUri: string,
  metadata?: any,
  onProgress?: (pct: number) => void,
  options?: { suppressAuditError?: boolean }
): Promise<string> {
  const meta = normalizeUploadMeta(metadata);
  const cacheKey = buildDataUriUploadCacheKey(dataUri, meta);

  const cachedUrl = completedDataUriUploadCache.get(cacheKey);
  if (cachedUrl) {
    onProgress?.(100);
    return cachedUrl;
  }

  const existingInflight = inflightDataUriUploadMap.get(cacheKey);
  if (existingInflight) {
    const resolved = await existingInflight;
    onProgress?.(100);
    return resolved;
  }

  const uploadPromise = (async () => {
    const blob = await dataUriToBlob(dataUri);
    const rawExt = (blob.type.split('/')[1] || 'png').split(';')[0].split('+')[0];
    const ext = rawExt === 'jpeg' ? 'jpg' : rawExt;
    const url = await postUploadFile(blob, `upload_${Date.now()}.${ext}`, meta, onProgress, options);
    setCompletedUploadCache(cacheKey, url);
    return url;
  })().finally(() => {
    inflightDataUriUploadMap.delete(cacheKey);
  });

  inflightDataUriUploadMap.set(cacheKey, uploadPromise);
  return uploadPromise;
}

export const prewarmSignatureUpload = async (
  dataUri: string,
  metadata?: any
): Promise<string | null> => {
  const trimmed = String(dataUri || '').trim();
  if (!trimmed.startsWith('data:')) return trimmed || null;
  try {
    return await uploadDataUriWithDedupe(trimmed, metadata, undefined, { suppressAuditError: true });
  } catch {
    return null;
  }
};

export interface BatchImageUploadResult {
  uploadedUrls: string[];
  failed: Array<{ name: string; error: string }>;
}

export const uploadQMSImagesBatch = async (
  files: FileList | File[],
  metadata?: any,
  onProgress?: (pct: number) => void,
  concurrency: number = UPLOAD_CONCURRENCY_LIMIT
): Promise<BatchImageUploadResult> => {
  const fileList = Array.from(files || []);
  const results: Array<string | null> = new Array(fileList.length).fill(null);
  const failed: Array<{ name: string; error: string }> = [];
  let finished = 0;

  await runWithConcurrency(fileList, concurrency, async (file, idx) => {
    try {
      const url = await uploadQMSImage(file, metadata, undefined, undefined, (singlePct) => {
        if (fileList.length === 1) onProgress?.(singlePct);
      });
      results[idx] = url;
    } catch (err: any) {
      failed.push({
        name: file.name || `Ảnh #${idx + 1}`,
        error: err?.message || 'Không thể tải ảnh lên Google Drive',
      });
    } finally {
      finished++;
      onProgress?.(Math.round((finished / fileList.length) * 100));
    }
  });

  return {
    uploadedUrls: results.filter((u): u is string => Boolean(u)),
    failed,
  };
};

export const uploadQMSImage = async (
  fileOrDataUrl: File | Blob | string,
  metadata?: any,
  _arg3?: any,
  _arg4?: any,
  onProgress?: (pct: number) => void
): Promise<string> => {
  if (typeof fileOrDataUrl === 'string') {
    const trimmed = fileOrDataUrl.trim();
    if (
      trimmed.startsWith('http://') ||
      trimmed.startsWith('https://') ||
      trimmed.startsWith('/uploads/') ||
      trimmed.startsWith('/api/storage/files/') ||
      trimmed.startsWith('/api/media/image/') ||
      trimmed.startsWith('/api/image/') ||
      trimmed.startsWith('/display-image/') ||
      trimmed.startsWith('/media/stream/')
    ) {
      return trimmed;
    }
    if (trimmed.startsWith('data:')) {
      return uploadDataUriWithDedupe(trimmed, metadata, onProgress);
    }
    return trimmed;
  }

  return postUploadFile(fileOrDataUrl, fileOrDataUrl instanceof File ? fileOrDataUrl.name : undefined, metadata, onProgress);
};

export const uploadFileToStorage = async (file: File | Blob | string, customName?: string, metadata?: any): Promise<string> => {
  if (typeof file === 'string') {
    if (file.trim().startsWith('data:')) {
      return uploadDataUriWithDedupe(file.trim(), metadata);
    }
    return uploadQMSImage(file, metadata);
  }
  return postUploadFile(file, customName || (file instanceof File ? file.name : undefined), metadata);
};

// --- PLANS & MATERIALS & PROJECTS ---
export const fetchPlans = async (search: string = '', page: number = 1, limit: number = 50): Promise<{ items: any[]; total: number }> => {
  const params = new URLSearchParams({ search, page: String(page), limit: String(limit) });
  const res = await apiFetch(`/api/plans?${params.toString()}`).catch(() => ({ items: [], total: 0 }));
  if (Array.isArray(res)) return { items: res, total: res.length };
  return { items: res?.items || [], total: Number(res?.total || (res?.items?.length ?? 0)) };
};

export const fetchPlansByProject = async (projectId: string): Promise<any[]> => {
  const res = await apiFetch(`/api/plans?projectId=${encodeURIComponent(projectId)}`).catch(() => []);
  return Array.isArray(res) ? res : (res?.items || []);
};

export const fetchMaterials = async (
  search: string = '',
  page: number = 1,
  limit: number = 50,
  options?: { codes?: string[] }
): Promise<any> => {
  const params = new URLSearchParams({ search, page: page.toString(), limit: limit.toString() });
  if (options?.codes && options.codes.length > 0) {
    params.set('codes', options.codes.join(','));
  }
  return apiFetch(`/api/materials?${params.toString()}`);
};

export const fetchMaterialsByPoCodes = async (rawPoOrList: string | string[]): Promise<{ items: Material[]; total: number }> => {
  const tokens = splitPoTokens(rawPoOrList);
  if (tokens.length === 0) return { items: [], total: 0 };
  return fetchMaterials('', 1, 200, { codes: tokens });
};

export const saveMaterial = async (material: any) => {
  return apiFetch(material.id ? `/api/materials/${material.id}` : '/api/materials', {
    method: material.id ? 'PUT' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(material),
  });
};

export const deleteMaterial = async (id: string) => {
  return apiFetch(`/api/materials/${id}`, { method: 'DELETE' });
};

export const fetchProjects = async (search: string = '', page: number = 1, limit: number = 1000): Promise<{ items: Project[]; total: number }> => {
  const params = new URLSearchParams({ search, page: String(page), limit: String(limit) });
  const res = await apiFetch(`/api/projects?${params.toString()}`);
  if (Array.isArray(res)) return { items: res, total: res.length };
  return { items: res?.items || [], total: Number(res?.total || (res?.items?.length ?? 0)) };
};

export const fetchProjectByCode = async (code: string): Promise<Project | null> => apiFetch(`/api/projects/${encodeURIComponent(code)}`).catch(() => null);

export const updateProject = async (project: Partial<Project>): Promise<Project> => apiFetch(`/api/projects/${encodeURIComponent(String(project.id || project.ma_ct || ''))}`, {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(project),
});

// --- NCRs API ---
export const fetchNcrs = async (filters: any = {}, page: number = 1, limit: number = 50): Promise<{ items: any[], total: number }> => {
  const params = new URLSearchParams();
  Object.entries(filters || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null) {
      const str = String(v).trim();
      if (str !== '' && str !== 'ALL') {
        params.set(k, str);
      }
    }
  });
  params.set('page', page.toString());
  params.set('limit', limit.toString());
  return apiFetch(`/api/ncrs?${params.toString()}`);
};

export const fetchNcrById = async (id: string): Promise<any> => apiFetch(`/api/ncrs/${id}`).catch(() => null);

export const deleteNcr = async (id: string): Promise<{ success: boolean }> => apiFetch(`/api/ncrs/${id}`, { method: 'DELETE' });

export const saveNcrMapped = async (ncr: any): Promise<any> => apiFetch('/api/ncrs', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(ncr),
});

// --- DEFECT LIBRARY ---
export const fetchDefects = async (filters: { status?: string } = {}): Promise<{ items: any[]; total: number }> => {
  const params = new URLSearchParams();
  if (filters?.status && filters.status !== 'ALL') {
    params.set('status', filters.status);
  }
  const qs = params.toString();
  const res = await apiFetch(`/api/defects${qs ? `?${qs}` : ''}`).catch(() => ({ items: [], total: 0 }));
  if (Array.isArray(res)) return { items: res, total: res.length };
  return { items: res?.items || [], total: Number(res?.total || (res?.items?.length ?? 0)) };
};

export const fetchDefectLibrary = async (): Promise<DefectLibraryItem[]> => apiFetch('/api/defect-library').catch(() => []);

export const saveDefectLibraryItem = async (item: any): Promise<DefectLibraryItem> => apiFetch('/api/defect-library', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(item),
});

export const deleteDefectLibraryItem = async (id: string): Promise<{ success: boolean }> => apiFetch(`/api/defect-library/${id}`, { method: 'DELETE' });

// --- USERS & ROLES ---
export const fetchUsers = async (): Promise<User[]> => apiFetch('/api/users').then(res => res.users || res || []);

export const fetchUserById = async (id: string): Promise<User> => apiFetch(`/api/users/${encodeURIComponent(id)}`);

export const saveUser = async (user: Partial<User>): Promise<{ success: boolean, user: User }> => apiFetch('/api/users', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(user),
});

export const importUsersBatch = async (users: any[]): Promise<{ count: number }> => apiFetch('/api/users/import', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ users }),
});

export const deleteUser = async (id: string): Promise<{ success: boolean }> => apiFetch(`/api/users/${id}`, { method: 'DELETE' });

export const fetchRoles = async (): Promise<any[]> => apiFetch('/api/roles').catch(() => []);

export const saveRole = async (role: Partial<RoleObject> | Role): Promise<RoleObject> => apiFetch('/api/roles', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(role),
});

export const deleteRole = async (id: string): Promise<{ success: boolean }> => apiFetch(`/api/roles/${id}`, { method: 'DELETE' });

// --- FLOOR PLANS & PINS ---
export const fetchFloorPlans = async (projectId: string): Promise<FloorPlan[]> => apiFetch(`/api/floor-plans?projectId=${encodeURIComponent(projectId)}`).catch(() => []);

export const saveFloorPlan = async (plan: Partial<FloorPlan>): Promise<FloorPlan> => apiFetch('/api/floor-plans', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(plan),
});

export const deleteFloorPlan = async (id: string): Promise<{ success: boolean }> => apiFetch(`/api/floor-plans/${id}`, { method: 'DELETE' });

export const fetchLayoutPins = async (floorPlanId: string): Promise<LayoutPin[]> => apiFetch(`/api/layout-pins?floorPlanId=${encodeURIComponent(floorPlanId)}`).catch(() => []);

export const saveLayoutPin = async (pin: Partial<LayoutPin>): Promise<LayoutPin> => apiFetch('/api/layout-pins', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(pin),
});

// --- PROJECT DOCUMENTS ---
export const fetchProjectDocuments = async (projectId: string): Promise<ProjectDocument[]> => apiFetch(`/api/projects/${projectId}/documents`).catch(() => []);

export const saveProjectDocument = async (doc: Partial<ProjectDocument>): Promise<ProjectDocument> => apiFetch('/api/projects/documents', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(doc),
});

export const deleteProjectDocument = async (id: string): Promise<{ success: boolean }> => apiFetch(`/api/projects/documents/${id}`, { method: 'DELETE' });

// --- WORKSHOPS & TEMPLATES ---
export const fetchWorkshops = async (): Promise<Workshop[]> => apiFetch('/api/workshops').catch(() => []);

export const saveWorkshop = async (ws: Partial<Workshop>): Promise<Workshop> => apiFetch('/api/workshops', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(ws),
});

export const deleteWorkshop = async (id: string): Promise<{ success: boolean }> => apiFetch(`/api/workshops/${id}`, { method: 'DELETE' });

export const fetchTemplates = async (): Promise<Record<string, any[]>> => apiFetch('/api/templates').catch(() => ({}));

export const saveTemplate = async (id: string, items: any[]): Promise<{ success: boolean }> => apiFetch(`/api/templates/${id}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ items }),
});

// --- NOTIFICATIONS ---
export const fetchNotifications = async (userId?: string, page: number = 1, limit: number = 50): Promise<any[]> => {
  const params = new URLSearchParams();
  if (userId) params.append('userId', userId);
  params.append('page', String(page));
  params.append('limit', String(limit));
  return apiFetch(`/api/notifications?${params.toString()}`).catch(() => []);
};

export const markNotificationAsRead = async (id: string, userId?: string): Promise<{ success: boolean }> => apiFetch(`/api/notifications/${id}/read`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ userId }),
});

export const markAllNotificationsAsRead = async (userId?: string): Promise<{ success: boolean }> => apiFetch('/api/notifications/read-all', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ userId }),
});

export const createNotification = async (params: any): Promise<any> => apiFetch('/api/notifications', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(params),
});

// --- IMPORT / EXPORT HELPERS ---
const importFileHelper = async (url: string, file: File): Promise<any> => {
  const formData = new FormData();
  formData.append('file', file);
  const response = await fetch(url, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: formData,
  });
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({ error: 'Import failed' }));
    throw new Error(errorData.error || 'Import failed');
  }
  return response.json();
};

export interface ExportFileResult {
  filename: string;
  rowCount?: number;
  durationMs?: number;
}

const exportFileHelper = async (url: string, filenamePrefix: string, format: string = 'xlsx'): Promise<ExportFileResult> => {
  const response = await fetch(url, {
    headers: getAuthHeaders(),
  });
  if (!response.ok) {
    const errPayload = await response.json().catch(() => null);
    throw new Error(errPayload?.error || `Xuất tệp thất bại (HTTP ${response.status})`);
  }
  const rowCountHeader = response.headers.get('X-Export-Row-Count');
  const durationHeader = response.headers.get('X-Export-Duration-Ms');
  const disposition = response.headers.get('Content-Disposition') || '';
  const matchName = disposition.match(/filename="?([^";]+)"?/i);
  const filename = matchName?.[1] || `${filenamePrefix}_${Date.now()}.${format}`;

  const blob = await response.blob();
  const downloadUrl = window.URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = downloadUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.URL.revokeObjectURL(downloadUrl);

  return {
    filename,
    rowCount: rowCountHeader !== null ? Number(rowCountHeader) : undefined,
    durationMs: durationHeader !== null ? Number(durationHeader) : undefined,
  };
};

export const exportDefectLibrary = async (format: string = 'xlsx') => exportFileHelper(`/api/export/defects?format=${format}`, 'AATN_Defect_Library', format);
export const importDefectLibraryFile = async (file: File) => importFileHelper('/api/import/defects', file);

export const exportNcrs = async (format: string = 'xlsx') => exportFileHelper(`/api/export/ncrs?format=${format}`, 'AATN_NCR_List', format);
export const importNcrsFile = async (file: File) => importFileHelper('/api/import/ncrs', file);

export const exportMaterials = async (format: string = 'xlsx') => exportFileHelper(`/api/export/materials?format=${format}`, 'AATN_Materials', format);
export const importMaterialsFile = async (file: File) => importFileHelper('/api/import/materials', file);

export const exportSuppliers = async (format: string = 'xlsx') => exportFileHelper(`/api/export/suppliers?format=${format}`, 'AATN_Suppliers', format);
export const importSuppliersFile = async (file: File) => importFileHelper('/api/import/suppliers', file);

export const exportInspections = async (filters: any = {}, format: string = 'csv'): Promise<ExportFileResult> => {
  const params = new URLSearchParams();
  Object.entries(filters || {}).forEach(([k, v]) => {
    if (Array.isArray(v)) {
      const encoded = encodeFilterArrayParam(v);
      if (encoded) params.set(k, encoded);
    } else if (v !== undefined && v !== null && String(v).trim() !== '') {
      params.set(k, String(v));
    }
  });
  params.set('format', format);
  return exportFileHelper(`/api/export/inspections?${params.toString()}`, 'AATN_Inspections', format);
};
export const importInspectionsFile = async (file: File) => importFileHelper('/api/import/inspections', file);

export const exportIpoData = async (filters: any = {}, format: string = 'csv') => {
  const params = new URLSearchParams({ ...filters, format });
  return exportFileHelper(`/api/export/ipo?${params.toString()}`, 'AATN_IPO_Data', format);
};
export const importIpoFile = async (file: File) => importFileHelper('/api/import/ipo', file);

export const checkApiConnection = async (): Promise<{ ok: boolean }> => {
  try {
    const response = await fetch('/api/health');
    return { ok: response.ok };
  } catch (e) {
    return { ok: false };
  }
};

// --- TOOL MANAGEMENT ---
export const fetchToolCatalogs = async () => apiFetch('/api/tool-catalogs');
export const saveToolCatalog = async (catalog: any) => apiFetch('/api/tool-catalogs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(catalog) });
export const deleteToolCatalog = async (id: string) => apiFetch(`/api/tool-catalogs/${id}`, { method: 'DELETE' });

export const fetchToolAssets = async () => apiFetch('/api/tool-assets');
export const fetchToolAssetsByCatalog = async (catalogId: string) => apiFetch(`/api/tool-catalogs/${catalogId}/assets`);
export const saveToolAsset = async (asset: any) => apiFetch('/api/tool-assets', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(asset) });
export const deleteToolAsset = async (id: string) => apiFetch(`/api/tool-assets/${id}`, { method: 'DELETE' });

export const fetchToolTransfers = async (assetId: string) => apiFetch(`/api/tool-assets/${assetId}/transfers`);
export const saveToolTransfer = async (transfer: any) => apiFetch('/api/tool-transfers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(transfer) });

export const fetchToolCalibrations = async (assetId: string) => apiFetch(`/api/tool-assets/${assetId}/calibrations`);
export const saveToolCalibration = async (calib: any) => apiFetch('/api/tool-calibrations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(calib) });

// --- AUDIT LOGS & USER ACTIVITY & ORGANIZATION ---
export const fetchInspectionAuditLogs = async (id: string) => apiFetch(`/api/inspections/${id}/audit-logs`);
export const fetchDepartments = async () => apiFetch('/api/departments');
export const saveDepartment = async (dept: any) => apiFetch('/api/departments', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(dept),
});
export const deleteDepartment = async (id: string) => apiFetch(`/api/departments/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const fetchDivisions = async () => apiFetch('/api/divisions');
export const saveDivision = async (div: any) => apiFetch('/api/divisions', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(div),
});
export const deleteDivision = async (id: string) => apiFetch(`/api/divisions/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const fetchTeams = async () => apiFetch('/api/teams');
export const saveTeam = async (team: any) => apiFetch('/api/teams', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(team),
});
export const deleteTeam = async (id: string) => apiFetch(`/api/teams/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const syncDepartmentsAdmin = async () => apiFetch('/api/admin/sync-departments', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
});
export const fetchUserActivity = async (userId: string) => apiFetch(`/api/users/${userId}/activity`);

// --- SYSTEM AUDIT & 12-MODULE DIAGNOSTICS ---
export interface ApiErrorLogEntry {
  id: string;
  moduleId: string;
  moduleName: string;
  method: string;
  path: string;
  statusCode: number;
  errorMessage: string;
  userId?: string | null;
  durationMs: number;
  timestamp: number;
  details?: any;
}

export interface ModuleProbeResult {
  moduleId: string;
  moduleName: string;
  endpoint: string;
  table: string;
  status: 'OK' | 'ERROR';
  httpStatus: number;
  rowCount: number;
  latencyMs: number;
  message: string;
}

export interface SystemAuditErrorsResponse {
  items: ApiErrorLogEntry[];
  total: number;
  summary: Array<{ module_id: string; status_code: number; cnt: number }>;
  modules: Array<{ moduleId: string; moduleName: string }>;
}

export const fetchSystemAuditErrors = async (filters: {
  limit?: number;
  moduleId?: string;
  statusGroup?: string;
  search?: string;
} = {}): Promise<SystemAuditErrorsResponse> => {
  const params = new URLSearchParams();
  params.set('limit', String(filters.limit || 50));
  if (filters.moduleId && filters.moduleId !== 'ALL') params.set('moduleId', filters.moduleId);
  if (filters.statusGroup && filters.statusGroup !== 'ALL') params.set('statusGroup', filters.statusGroup);
  if (filters.search && filters.search.trim()) params.set('search', filters.search.trim());
  return apiFetch(`/api/system/audit-errors?${params.toString()}`);
};

export const probeAllModules = async (): Promise<{ checkedAt: number; results: ModuleProbeResult[] }> => {
  return apiFetch('/api/system/probe-modules', { method: 'POST' });
};

export const clearSystemAuditErrors = async (): Promise<{ success: boolean }> => {
  return apiFetch('/api/system/audit-errors', { method: 'DELETE' });
};

export const manualAssignInspectionBooking = async (inspectionId: string, bookingId: string, bookingCode: string): Promise<any> => {
  return apiFetch(`/api/inspections/${inspectionId}/manual-booking`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bookingId, bookingCode })
  });
};
