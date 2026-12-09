import { drive as createDriveClient, auth as googleAuth } from 'googleapis/build/src/apis/drive/index.js';
import { Readable } from 'stream';
import path from 'path';

export interface SystemDriveConfigStatus {
  configured: boolean;
  missing: string[];
  hasFolderId: boolean;
}

interface FolderCacheEntry {
  folderId: string;
  cachedAt: number;
}

const FOLDER_CACHE_TTL_MS = 4 * 60 * 60 * 1000;
const SHARED_DRIVE_FULL_TTL_MS = 5 * 60 * 1000;
const folderCache = new Map<string, FolderCacheEntry>();
const inflightFolderLookups = new Map<string, Promise<string>>();
const sharedDriveFullUntil = new Map<string, number>();

let cachedOAuthKey = '';
let cachedOAuthClient: any = null;

function readDriveEnv() {
  const clientId = String(process.env.GOOGLE_DRIVE_CLIENT_ID || '').trim();
  const clientSecret = String(
    process.env.GOOGLE_DRIVE_CLIENT_SECRET || process.env.GOOGLE_DRIVE_SECRET || ''
  ).trim();
  const refreshToken = String(process.env.GOOGLE_DRIVE_REFRESH_TOKEN || '').trim();
  const folderId = String(process.env.GOOGLE_DRIVE_FOLDER_ID || '').trim();
  const fallbackFolderId = String(process.env.GOOGLE_DRIVE_FALLBACK_FOLDER_ID || '').trim();
  const disableMyDriveFallback =
    String(process.env.GOOGLE_DRIVE_DISABLE_MYDRIVE_FALLBACK || '').trim().toLowerCase() === 'true';
  const redirectUri = String(
    process.env.GOOGLE_DRIVE_REDIRECT_URI || 'https://developers.google.com/oauthplayground'
  ).trim();
  return {
    clientId,
    clientSecret,
    refreshToken,
    folderId,
    fallbackFolderId,
    disableMyDriveFallback,
    redirectUri,
  };
}

export function getSystemDriveConfigStatus(): SystemDriveConfigStatus & {
  hasFallbackFolderId: boolean;
  primaryDriveBypassed: boolean;
} {
  const env = readDriveEnv();
  const missing: string[] = [];
  if (!env.clientId) missing.push('GOOGLE_DRIVE_CLIENT_ID');
  if (!env.clientSecret) missing.push('GOOGLE_DRIVE_CLIENT_SECRET');
  if (!env.refreshToken) missing.push('GOOGLE_DRIVE_REFRESH_TOKEN');
  const primaryDriveBypassed = Boolean(
    env.folderId && (sharedDriveFullUntil.get(env.folderId) || 0) > Date.now()
  );
  return {
    configured: missing.length === 0,
    missing,
    hasFolderId: Boolean(env.folderId),
    hasFallbackFolderId: Boolean(env.fallbackFolderId),
    primaryDriveBypassed,
  };
}

export function assertSystemDriveConfigured(): void {
  const status = getSystemDriveConfigStatus();
  if (!status.configured) {
    throw Object.assign(
      new Error(
        `Chưa cấu hình đầy đủ Google Drive OAuth hệ thống (thiếu: ${status.missing.join(', ')}). Không thể tải tệp lên Google Drive.`
      ),
      { statusCode: 503, missingEnv: status.missing }
    );
  }
}

function getSystemOAuth2Client() {
  assertSystemDriveConfigured();
  const env = readDriveEnv();
  const fingerprint = `${env.clientId}:${env.redirectUri}:${env.refreshToken.slice(-8)}`;
  if (!cachedOAuthClient || cachedOAuthKey !== fingerprint) {
    const oauth2Client = new googleAuth.OAuth2(
      env.clientId,
      env.clientSecret,
      env.redirectUri
    );
    oauth2Client.setCredentials({ refresh_token: env.refreshToken });
    cachedOAuthClient = oauth2Client;
    cachedOAuthKey = fingerprint;
  }
  return cachedOAuthClient;
}

export async function getSystemDriveAccessToken(): Promise<string | null> {
  const status = getSystemDriveConfigStatus();
  if (!status.configured) return null;
  try {
    const authClient = getSystemOAuth2Client();
    const tokenResp = await authClient.getAccessToken();
    const token = typeof tokenResp === 'string' ? tokenResp : tokenResp?.token;
    return token ? String(token).trim() : null;
  } catch (err: any) {
    console.warn('[SystemDriveOAuth] Failed getting access token:', err?.message || err);
    return null;
  }
}

function getGmt7DateString(): string {
  const gmt7Ms = Date.now() + 7 * 60 * 60 * 1000;
  const d = new Date(gmt7Ms);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function sanitizeFolderSegment(raw?: string, fallback: string = 'GENERAL'): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[\\/:*?"<>|']/g, '_')
    .slice(0, 64);
  return cleaned || fallback;
}

export function resolveDriveTargetSegments(params: {
  entityType?: string;
  ma_ct?: string;
  role?: string;
}): { primaryBucket: string; dateBucket: string } {
  const maCtClean = String(params.ma_ct || '').trim();
  const rawType = String(params.entityType || '').trim().toUpperCase();
  const normalizedEntityType =
    rawType === 'INSPECTION' || rawType === 'INSPECTION_IMAGE' || rawType === 'SIGNATURE'
      ? 'INSPECTION'
      : String(params.entityType || '').trim() || 'GENERAL';

  const primaryBucket = sanitizeFolderSegment(maCtClean || normalizedEntityType, 'GENERAL');
  const dateBucket = getGmt7DateString();
  return { primaryBucket, dateBucket };
}

export interface ClassifiedDriveError {
  statusCode: number;
  code: string;
  userMessage: string;
  rawMessage: string;
  isQuotaOrLimitError: boolean;
  isSharedDriveLimit: boolean;
}

export function classifyDriveUploadError(err: any): ClassifiedDriveError {
  const statusFromErr = Number(err?.statusCode || err?.code || err?.response?.status || 0);
  const reason = String(
    err?.response?.data?.error?.errors?.[0]?.reason || err?.errors?.[0]?.reason || ''
  ).trim();
  const rawMessage = String(
    err?.response?.data?.error?.message ||
      err?.errors?.[0]?.message ||
      err?.message ||
      'Lỗi kết nối Google Drive API'
  ).trim();
  const combined = `${reason} ${rawMessage}`.toLowerCase();

  const isSharedDriveLimit =
    combined.includes('file limit for this shared drive') ||
    combined.includes('shareddrivefilelimitexceeded') ||
    combined.includes('numchildreninnonrootlimitexceeded') ||
    combined.includes('teamdrivefilelimitexceeded');

  if (isSharedDriveLimit) {
    return {
      statusCode: 507,
      code: 'SHARED_DRIVE_FILE_LIMIT_EXCEEDED',
      userMessage:
        'Thư mục Shared Drive Google đã đạt giới hạn tối đa số lượng tệp/thư mục. Quản trị viên cần cấu hình GOOGLE_DRIVE_FOLDER_ID sang Shared Drive mới.',
      rawMessage,
      isQuotaOrLimitError: true,
      isSharedDriveLimit: true,
    };
  }

  const isStorageQuotaExceeded =
    combined.includes('storagequotaexceeded') ||
    combined.includes('drive storage quota has been exceeded') ||
    combined.includes('quota exceeded');

  if (isStorageQuotaExceeded) {
    return {
      statusCode: 507,
      code: 'DRIVE_QUOTA_EXCEEDED',
      userMessage:
        'Dung lượng lưu trữ Google Drive của hệ thống đã đầy. Vui lòng giải phóng dung lượng hoặc đổi thư mục lưu trữ.',
      rawMessage,
      isQuotaOrLimitError: true,
      isSharedDriveLimit: false,
    };
  }

  if (
    statusFromErr === 429 ||
    combined.includes('ratelimitexceeded') ||
    combined.includes('userratelimitexceeded') ||
    combined.includes('rate limit')
  ) {
    return {
      statusCode: 429,
      code: 'DRIVE_RATE_LIMITED',
      userMessage: 'Google Drive đang giới hạn tần suất tải tệp. Vui lòng thử lại sau vài giây.',
      rawMessage,
      isQuotaOrLimitError: false,
      isSharedDriveLimit: false,
    };
  }

  if (
    statusFromErr === 401 ||
    combined.includes('invalid_grant') ||
    combined.includes('unauthorized_client') ||
    combined.includes('access_denied') ||
    combined.includes('oauth')
  ) {
    return {
      statusCode: 503,
      code: 'DRIVE_OAUTH_ERROR',
      userMessage:
        'Phiên xác thực Google Drive OAuth hệ thống đã hết hạn hoặc bị thu hồi. Vui lòng kết nối lại Google Drive.',
      rawMessage,
      isQuotaOrLimitError: false,
      isSharedDriveLimit: false,
    };
  }

  if (
    statusFromErr === 403 ||
    statusFromErr === 404 ||
    combined.includes('filenotfound') ||
    combined.includes('not found') ||
    combined.includes('insufficient')
  ) {
    return {
      statusCode: 424,
      code: 'DRIVE_ACCESS_ERROR',
      userMessage: `Không thể truy cập thư mục Google Drive đích: ${rawMessage}`,
      rawMessage,
      isQuotaOrLimitError: false,
      isSharedDriveLimit: false,
    };
  }

  return {
    statusCode: 424,
    code: 'DRIVE_UPLOAD_FAILED',
    userMessage: `Không thể tải tệp lên Google Drive OAuth hệ thống: ${rawMessage}`,
    rawMessage,
    isQuotaOrLimitError: false,
    isSharedDriveLimit: false,
  };
}

export function resetDriveCacheForTesting(): void {
  folderCache.clear();
  inflightFolderLookups.clear();
  sharedDriveFullUntil.clear();
}

async function findOrCreateDriveFolder(
  drive: any,
  folderName: string,
  parentId?: string
): Promise<string> {
  const safeName = sanitizeFolderSegment(folderName, 'QMS_FOLDER');
  const cacheKey = `${parentId || 'root'}::${safeName}`;
  const existingCached = folderCache.get(cacheKey);
  if (existingCached && Date.now() - existingCached.cachedAt < FOLDER_CACHE_TTL_MS) {
    return existingCached.folderId;
  }

  const inflight = inflightFolderLookups.get(cacheKey);
  if (inflight) return inflight;

  const lookupPromise = (async () => {
    const escapedName = safeName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const parentClause = parentId ? `'${parentId.replace(/'/g, '')}' in parents and ` : `'root' in parents and `;
    const listRes = await drive.files.list({
      q: `${parentClause}name = '${escapedName}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
      spaces: 'drive',
      fields: 'files(id, name)',
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      corpora: parentId ? undefined : 'user',
      pageSize: 5,
    });

    const foundId = listRes.data?.files?.[0]?.id;
    if (foundId) {
      folderCache.set(cacheKey, { folderId: foundId, cachedAt: Date.now() });
      return foundId;
    }

    const createRes = await drive.files.create({
      requestBody: {
        name: safeName,
        mimeType: 'application/vnd.google-apps.folder',
        ...(parentId ? { parents: [parentId] } : {}),
      },
      fields: 'id',
      supportsAllDrives: true,
    });
    const createdId = createRes.data?.id;
    if (!createdId) {
      throw new Error(`Không thể tạo thư mục "${safeName}" trên Google Drive.`);
    }
    folderCache.set(cacheKey, { folderId: createdId, cachedAt: Date.now() });
    return createdId;
  })().finally(() => {
    inflightFolderLookups.delete(cacheKey);
  });

  inflightFolderLookups.set(cacheKey, lookupPromise);
  return lookupPromise;
}

export interface DriveUploadResult {
  fileId: string;
  name: string;
  storageKey: string;
  url: string;
  accessUrl: string;
  folderId: string;
  size: number;
  mimetype: string;
  usedFallback?: boolean;
  storageTarget?: 'PRIMARY' | 'FALLBACK_FOLDER' | 'MY_DRIVE';
}

async function performUploadToRoot(
  drive: any,
  candidateRootId: string | undefined,
  params: {
    buffer: Buffer;
    filename: string;
    mimeType: string;
    entityType?: string;
    ma_ct?: string;
    role?: string;
  }
): Promise<Omit<DriveUploadResult, 'usedFallback' | 'storageTarget'>> {
  const rootFolderId = candidateRootId || (await findOrCreateDriveFolder(drive, 'AA_QMS_Uploads'));
  const { primaryBucket, dateBucket } = resolveDriveTargetSegments(params);

  const bucketFolderId = await findOrCreateDriveFolder(drive, primaryBucket, rootFolderId);
  const targetFolderId = await findOrCreateDriveFolder(drive, dateBucket, bucketFolderId);

  const ext = path.extname(params.filename || '') || '';
  const base =
    path
      .basename(params.filename || 'file', ext)
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(0, 60) || 'asset';
  const roleTag = params.role
    ? `${String(params.role).toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 20)}_`
    : '';
  const driveFilename = `${Date.now()}_${roleTag}${base}${ext}`;
  const resolvedMime = String(params.mimeType || 'application/octet-stream').split(';')[0].trim();

  const uploadRes = await drive.files.create({
    requestBody: {
      name: driveFilename,
      parents: [targetFolderId],
      mimeType: resolvedMime,
    },
    media: {
      mimeType: resolvedMime,
      body: Readable.from(params.buffer),
    },
    fields: 'id, name, mimeType, size',
    supportsAllDrives: true,
  });

  const fileId = uploadRes.data?.id;
  if (!fileId) {
    throw new Error('Google Drive API không trả về File ID sau khi tải lên.');
  }

  const mediaUrl = `/api/media/image/${fileId}`;
  return {
    fileId,
    name: uploadRes.data?.name || driveFilename,
    storageKey: `gdrive/${fileId}`,
    url: mediaUrl,
    accessUrl: mediaUrl,
    folderId: targetFolderId,
    size: params.buffer.length,
    mimetype: resolvedMime,
  };
}

export async function uploadBufferWithDriveClient(
  drive: any,
  params: {
    buffer: Buffer;
    filename: string;
    mimeType: string;
    entityType?: string;
    ma_ct?: string;
    role?: string;
  },
  envOverride?: Partial<ReturnType<typeof readDriveEnv>>
): Promise<DriveUploadResult> {
  const env = { ...readDriveEnv(), ...(envOverride || {}) };
  const now = Date.now();
  const candidates: Array<{ label: 'PRIMARY' | 'FALLBACK_FOLDER' | 'MY_DRIVE'; rootFolderId?: string }> = [];

  if (env.folderId) {
    const primaryBypassed = (sharedDriveFullUntil.get(env.folderId) || 0) > now;
    if (!primaryBypassed) {
      candidates.push({ label: 'PRIMARY', rootFolderId: env.folderId });
    }
  }

  if (env.fallbackFolderId && env.fallbackFolderId !== env.folderId) {
    const fallbackBypassed = (sharedDriveFullUntil.get(env.fallbackFolderId) || 0) > now;
    if (!fallbackBypassed) {
      candidates.push({ label: 'FALLBACK_FOLDER', rootFolderId: env.fallbackFolderId });
    }
  }

  if (!env.disableMyDriveFallback) {
    candidates.push({ label: 'MY_DRIVE', rootFolderId: undefined });
  }

  if (candidates.length === 0) {
    const limitErr = classifyDriveUploadError(
      new Error('The file limit for this shared drive has been exceeded.')
    );
    throw Object.assign(new Error(limitErr.userMessage), {
      statusCode: limitErr.statusCode,
      code: limitErr.code,
      isQuotaOrLimitError: limitErr.isQuotaOrLimitError,
      isSharedDriveLimit: limitErr.isSharedDriveLimit,
    });
  }

  let lastClassified: ClassifiedDriveError | null = null;

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    try {
      const result = await performUploadToRoot(drive, candidate.rootFolderId, params);
      const usedFallback = candidate.label !== 'PRIMARY' && Boolean(env.folderId);
      if (usedFallback) {
        console.warn(
          `[SystemDriveOAuth] Primary Shared Drive unavailable/full; stored asset in ${candidate.label} folder ${result.folderId}`
        );
      }
      return {
        ...result,
        usedFallback,
        storageTarget: candidate.label,
      };
    } catch (err: any) {
      const classified = classifyDriveUploadError(err);
      lastClassified = classified;

      const hasMoreCandidates = i < candidates.length - 1;
      if (classified.isSharedDriveLimit && candidate.rootFolderId && hasMoreCandidates) {
        sharedDriveFullUntil.set(candidate.rootFolderId, Date.now() + SHARED_DRIVE_FULL_TTL_MS);
        console.warn(
          `[SystemDriveOAuth] Folder ${candidate.rootFolderId} (${candidate.label}) reached Shared Drive file limit; switching to fallback destination.`
        );
        continue;
      }

      console.error('[SystemDriveOAuth] Upload failed:', classified.rawMessage);
      throw Object.assign(new Error(classified.userMessage), {
        statusCode: classified.statusCode,
        code: classified.code,
        isQuotaOrLimitError: classified.isQuotaOrLimitError,
        isSharedDriveLimit: classified.isSharedDriveLimit,
      });
    }
  }

  const fallbackErr =
    lastClassified ||
    classifyDriveUploadError(new Error('Google Drive upload failed across all configured destinations.'));
  throw Object.assign(new Error(fallbackErr.userMessage), {
    statusCode: fallbackErr.statusCode,
    code: fallbackErr.code,
    isQuotaOrLimitError: fallbackErr.isQuotaOrLimitError,
    isSharedDriveLimit: fallbackErr.isSharedDriveLimit,
  });
}

export async function uploadBufferToSystemDrive(params: {
  buffer: Buffer;
  filename: string;
  mimeType: string;
  entityType?: string;
  ma_ct?: string;
  role?: string;
}): Promise<DriveUploadResult> {
  assertSystemDriveConfigured();
  const authClient = getSystemOAuth2Client();
  const drive = createDriveClient({ version: 'v3', auth: authClient });
  return uploadBufferWithDriveClient(drive, params);
}

export async function downloadDriveFileWithSystemOAuth(
  fileId: string
): Promise<{ ok: boolean; status: number; contentType: string; buf?: Buffer; error?: string }> {
  const cleanId = String(fileId || '').trim();
  if (!/^[a-zA-Z0-9_-]{10,120}$/.test(cleanId)) {
    return { ok: false, status: 400, contentType: '', error: 'Invalid Google Drive fileId' };
  }

  const token = await getSystemDriveAccessToken();
  if (!token) {
    return { ok: false, status: 503, contentType: '', error: 'System Google Drive OAuth unavailable' };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);
  try {
    const resp = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cleanId)}?alt=media&supportsAllDrives=true`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        },
        signal: controller.signal,
      }
    );

    if (!resp.ok) {
      return {
        ok: false,
        status: resp.status,
        contentType: resp.headers.get('content-type') || '',
        error: `Google Drive API returned ${resp.status}`,
      };
    }

    const contentType = (resp.headers.get('content-type') || 'application/octet-stream').toLowerCase();
    if (contentType.includes('text/html') || contentType.includes('application/xhtml+xml')) {
      return { ok: false, status: 502, contentType, error: 'Google Drive returned HTML instead of binary' };
    }

    const buf = Buffer.from(await resp.arrayBuffer());
    return { ok: true, status: 200, contentType, buf };
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      return { ok: false, status: 504, contentType: '', error: 'Google Drive download timed out' };
    }
    return { ok: false, status: 502, contentType: '', error: err?.message || 'Google Drive download failed' };
  } finally {
    clearTimeout(timeoutId);
  }
}
