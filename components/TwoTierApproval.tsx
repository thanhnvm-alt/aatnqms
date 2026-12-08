import React, { useState, useEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import {
  Inspection,
  InspectionStatus,
  User,
  RoleObject,
  hasInspectionApprovalPermission,
  isOneTierInspectionType,
} from '../types';
import { ShieldCheck, CheckSquare, X, RefreshCw, AlertCircle, AlertTriangle, Sparkles, Ban, FastForward, Lock, Clock, History, ChevronDown, ChevronUp, CheckCircle2 } from 'lucide-react';
import { SignaturePad } from './SignaturePad';
import { getProxyImageUrl } from '../src/utils';
import { fetchRoles, fetchInspectionAuditLogs, fetchUsers, uploadQMSImage, fetchInspectionById, isOptimisticLockConflictError } from '../services/apiService';
import { ConfirmDialog } from '../src/components/qms';

interface TwoTierApprovalProps {
  inspection: Inspection;
  user: User;
  onApprove: (id: string, signature: string, extraInfo?: any) => Promise<void>;
  onInspectionSync?: (latest: Inspection) => void;
}

export const TwoTierApproval: React.FC<TwoTierApprovalProps> = ({ inspection, user, onApprove, onInspectionSync }) => {
  const isGuest = String(user?.role || '').toUpperCase() === 'GUEST' || user?.id === 'guest';
  const [roles, setRoles] = useState<RoleObject[]>([]);
  const [showModal, setShowModal] = useState<false | 'SIGN1' | 'SIGN2'>(false);
  const [signature, setSignature] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [isSyncingVersion, setIsSyncingVersion] = useState(false);
  const [users, setUsers] = useState<User[]>([]);
  const [auditLogs, setAuditLogs] = useState<any[]>([]);
  const [isAuditLoading, setIsAuditLoading] = useState(false);
  const [isAuditCollapsed, setIsAuditCollapsed] = useState(true);
  const [showLockConfirm, setShowLockConfirm] = useState(false);
  const [showRejectModal, setShowRejectModal] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectTargetStatus, setRejectTargetStatus] = useState<'REJECTED' | 'VERIFIED'>('REJECTED');
  const [bypassReason, setBypassReason] = useState('');
  const [actionError, setActionError] = useState('');
  const [actionSuccess, setActionSuccess] = useState('');
  const [actionConflict, setActionConflict] = useState(false);
  const [modalError, setModalError] = useState('');
  const [modalConflict, setModalConflict] = useState(false);
  const [rejectError, setRejectError] = useState('');
  const [rejectConflict, setRejectConflict] = useState(false);
  const [syncNotice, setSyncNotice] = useState('');

  useEffect(() => {
    setActionSuccess('');
    setActionError('');
  }, [inspection.id]);

  useEffect(() => {
    if (!inspection.id || isGuest) return;
    let active = true;
    setIsAuditLoading(true);
    fetchInspectionAuditLogs(inspection.id)
      .then(data => {
        if (active && Array.isArray(data)) {
          setAuditLogs(data);
        }
      })
      .catch(err => console.error('Failed to load audit logs:', err))
      .finally(() => {
        if (active) setIsAuditLoading(false);
      });
    return () => { active = false; };
  }, [inspection.id, isGuest]);

  const getChangedFields = (oldVal: any, newVal: any) => {
    if (!oldVal || !newVal) return null;
    const changes: { field: string; from: any; to: any }[] = [];
    const keys = new Set([...Object.keys(oldVal), ...Object.keys(newVal)]);
    
    const ignoredKeys = new Set(['updatedAt', 'updated_at', 'created_at', 'id', 'signature', 'teamLeadSignature', 'managerSignature', 'qcDate', 'teamLeadDate', 'managerDate']);
    
    for (const key of keys) {
      if (ignoredKeys.has(key)) continue;
      
      const vOld = oldVal[key];
      const vNew = newVal[key];
      
      if (JSON.stringify(vOld) !== JSON.stringify(vNew)) {
        let fromText = vOld === undefined || vOld === null ? 'Trống' : String(vOld);
        let toText = vNew === undefined || vNew === null ? 'Trống' : String(vNew);
        
        if (key === 'items' && Array.isArray(vOld) && Array.isArray(vNew)) {
          fromText = `${vOld.length} hạng mục`;
          toText = `${vNew.length} hạng mục`;
        } else if (key.toLowerCase().includes('signature')) {
          fromText = vOld ? 'Đã ký' : 'Chưa ký';
          toText = vNew ? 'Đã ký' : 'Chưa ký';
        }
        
        let fieldLabel = key;
        const keyMap: Record<string, string> = {
          status: 'Trạng thái',
          inspectorName: 'Người kiểm tra',
          inspector_name: 'Người kiểm tra',
          ten_ct: 'Tên công trình/dự án',
          ma_ct: 'Mã công trình/dự án',
          ten_hang_muc: 'Tên hạng mục',
          ma_nha_may: 'Mã nhà máy',
          workshop: 'Xưởng',
          line: 'Chuyền',
          managerName: 'Trưởng phòng duyệt',
          teamLeadName: 'Tổ trưởng duyệt',
          l2BypassReason: 'Lý do duyệt vượt cấp L2',
          summary: 'Kết luận/Ý kiến',
          ngay_kiem_tra: 'Ngày kiểm tra',
          po_number: 'Số PO',
          quantities: 'Số lượng',
          pass: 'Đạt',
          fail: 'Không đạt',
          note: 'Ghi chú',
        };
        
        if (keyMap[key]) {
          fieldLabel = keyMap[key];
        }
        
        changes.push({
          field: fieldLabel,
          from: fromText,
          to: toText
        });
      }
    }
    return changes.length > 0 ? changes : null;
  };

  const resolveAuditActorName = (log: any): string => {
    const serverName = String(log?.user_name || '').trim();
    if (serverName) return serverName;
    const uid = String(log?.user_id || '').trim();
    if (!uid || uid.toLowerCase() === 'system') return 'Hệ thống';
    const uidLower = uid.toLowerCase();
    const matched = users.find(
      (u) =>
        String(u.id || '').trim().toLowerCase() === uidLower ||
        String(u.username || '').trim().toLowerCase() === uidLower ||
        String(u.msnv || '').trim().toLowerCase() === uidLower
    );
    if (matched?.name) return matched.name;
    if (/^user_[a-z0-9_]+$/i.test(uid)) return 'Nhân sự hệ thống';
    return uid;
  };

  const renderAuditTrail = () => {
    if (isGuest) return null;
    return (
      <div className="mt-6 border-t border-slate-100 dark:border-slate-800 pt-4">
        <button
          type="button"
          onClick={() => setIsAuditCollapsed(!isAuditCollapsed)}
          className="w-full min-h-[44px] flex items-center justify-between py-2 text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 transition-colors focus:outline-none"
        >
          <div className="flex items-center gap-2">
            <History className="w-4 h-4 text-slate-400" />
            <span className="text-[11px] font-black uppercase tracking-widest font-mono">
              Nhật ký truy vết hồ sơ (ISO Audit Trail)
            </span>
            {auditLogs.length > 0 && (
              <span className="bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 px-1.5 py-0.5 rounded-full text-[9px] font-mono font-bold">
                {auditLogs.length}
              </span>
            )}
          </div>
          {isAuditCollapsed ? (
            <ChevronDown className="w-4 h-4" />
          ) : (
            <ChevronUp className="w-4 h-4" />
          )}
        </button>

        {!isAuditCollapsed && (
          <div className="mt-4 space-y-3 max-h-[300px] overflow-y-auto no-scrollbar pr-1 animate-in fade-in duration-200">
            {isAuditLoading ? (
              <div className="flex items-center justify-center py-6 text-slate-400">
                <RefreshCw className="w-4 h-4 animate-spin mr-2" />
                <span className="text-xs font-medium font-mono uppercase">Đang tải nhật ký...</span>
              </div>
            ) : auditLogs.length === 0 ? (
              <div className="text-center py-6 text-slate-400 dark:text-slate-500 text-xs font-mono uppercase">
                Không có dữ liệu chỉnh sửa được ghi nhận
              </div>
            ) : (
              <div className="relative border-l-2 border-slate-100 dark:border-slate-800 ml-2.5 pl-4 space-y-4 py-1">
                {auditLogs.map((log) => {
                  const logDate = formatDateTime(log.timestamp);
                  const changes = getChangedFields(log.old_value, log.new_value);
                  const actorFullName = resolveAuditActorName(log);

                  let actionLabel = log.action;
                  let actionColor = 'text-slate-600 dark:text-slate-400 bg-slate-100 dark:bg-slate-800';

                  if (log.action === 'CREATE_INSPECTION') {
                    actionLabel = 'Khởi tạo phiếu';
                    actionColor = 'text-blue-700 bg-blue-50 dark:bg-blue-900/20 dark:text-blue-400';
                  } else if (log.action === 'SUBMIT_INSPECTION') {
                    actionLabel = 'Gửi duyệt';
                    actionColor = 'text-orange-700 bg-orange-50 dark:bg-orange-900/20 dark:text-orange-400';
                  } else if (log.action === 'UPDATE_INSPECTION') {
                    actionLabel = 'Chỉnh sửa';
                    actionColor = 'text-amber-700 bg-amber-50 dark:bg-amber-900/20 dark:text-amber-400';
                  } else if (log.action === 'DELETE_INSPECTION' || log.action === 'SOFT_DELETE_INSPECTION') {
                    actionLabel = 'Xóa phiếu';
                    actionColor = 'text-red-700 bg-red-50 dark:bg-red-900/20 dark:text-red-400';
                  } else if (log.action === 'NORMALIZE_APPROVED_TO_VERIFIED') {
                    actionLabel = 'Chuẩn hóa trạng thái L1 (VERIFIED)';
                    actionColor = 'text-cyan-700 bg-cyan-50 dark:bg-cyan-900/20 dark:text-cyan-400';
                  } else if (log.action === 'NORMALIZE_VERIFIED_WITH_L2_TO_APPROVED') {
                    actionLabel = 'Chuẩn hóa trạng thái L2 (APPROVED)';
                    actionColor = 'text-emerald-700 bg-emerald-50 dark:bg-emerald-900/20 dark:text-emerald-400';
                  } else if (log.action === 'CLEAR_STALE_SIGNATURES_ON_RETURNED_STATUS') {
                    actionLabel = 'Gỡ chữ ký cũ theo trạng thái';
                    actionColor = 'text-amber-700 bg-amber-50 dark:bg-amber-900/20 dark:text-amber-400';
                  } else if (log.action === 'RETURN_TO_VERIFIED') {
                    actionLabel = 'Trả về L1 (VERIFIED)';
                    actionColor = 'text-cyan-700 bg-cyan-50 dark:bg-cyan-900/20 dark:text-cyan-400';
                  } else if (log.action === 'VERIFY_INSPECTION') {
                    actionLabel = 'Xác nhận L1 (VERIFIED)';
                    actionColor = 'text-cyan-700 bg-cyan-50 dark:bg-cyan-900/20 dark:text-cyan-400';
                  } else if (log.action === 'LOCK_INSPECTION') {
                    actionLabel = 'Khóa hồ sơ ISO (LOCKED)';
                    actionColor = 'text-slate-800 bg-slate-200 dark:bg-slate-800 dark:text-emerald-400';
                  } else if (log.action.includes('APPROVE') || log.action.includes('SIGN')) {
                    actionLabel = 'Phê duyệt L2 (APPROVED)';
                    actionColor = 'text-emerald-700 bg-emerald-50 dark:bg-emerald-900/20 dark:text-emerald-400';
                  } else if (log.action.includes('REJECT')) {
                    actionLabel = 'Từ chối / Trả lại';
                    actionColor = 'text-rose-700 bg-rose-50 dark:bg-rose-900/20 dark:text-rose-400';
                  }

                  return (
                    <div key={log.id} className="relative group/item text-xs text-left">
                      <div className="absolute -left-[21px] top-1 w-2.5 h-2.5 rounded-full bg-slate-200 dark:bg-slate-700 border-2 border-white dark:border-slate-900 group-hover/item:bg-blue-500 transition-colors" />

                      <div className="flex flex-wrap items-center gap-2 mb-1">
                        <span className={`px-2 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider ${actionColor}`}>
                          {actionLabel}
                        </span>
                        <span className="font-black text-slate-800 dark:text-slate-200 tracking-tight">
                          {actorFullName}
                        </span>
                        <span className="text-[10px] text-slate-400 dark:text-slate-500 font-mono">
                          {logDate}
                        </span>
                      </div>
                      
                      {changes ? (
                        <div className="mt-1.5 ml-1 p-2 bg-slate-50/50 dark:bg-slate-950/40 border border-slate-100/70 dark:border-slate-800/60 rounded-xl space-y-1.5">
                          {changes.map((change, idx) => (
                            <div key={idx} className="flex flex-col sm:flex-row sm:items-center gap-1 text-[11px] font-medium leading-relaxed">
                              <span className="text-slate-400 dark:text-slate-500 font-bold uppercase tracking-wider text-[9px] min-w-[100px]">
                                • {change.field}:
                              </span>
                              <div className="flex items-center gap-1 flex-wrap">
                                <span className="bg-red-50 dark:bg-red-950/20 text-red-700 dark:text-red-400 px-1 py-0.2 rounded font-mono break-all line-through decoration-red-400">
                                  {change.from}
                                </span>
                                <span className="text-slate-400 text-[10px]">&rarr;</span>
                                <span className="bg-emerald-50 dark:bg-emerald-950/20 text-emerald-700 dark:text-emerald-400 px-1 py-0.2 rounded font-mono break-all font-semibold">
                                  {change.to}
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        log.action === 'UPDATE_INSPECTION' && (
                          <p className="text-[10px] text-slate-400 italic ml-1 mt-0.5">Không ghi nhận thay đổi giá trị thuộc tính chính</p>
                        )
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  useEffect(() => {
    if (isGuest) return;
    let active = true;
    fetchRoles()
      .then(data => {
        if (active && data) {
          setRoles(Array.isArray(data) ? data.map((r: any) => typeof r === 'string' ? { id: r, name: r, permissions: [] } : r) : []);
        }
      })
      .catch(err => console.error('Failed to load roles in TwoTierApproval:', err));
    return () => { active = false; };
  }, [isGuest]);

  useEffect(() => {
    if (isGuest) return;
    let active = true;
    fetchUsers()
      .then(data => {
        if (active && Array.isArray(data)) {
          setUsers(data);
        }
      })
      .catch(err => console.error('Failed to load users in TwoTierApproval:', err));
    return () => { active = false; };
  }, [user.id, isGuest]);

  const effectiveUser = useMemo<User>(() => {
    const selfInDb = users.find(u => u.id === user.id || u.username === user.username);
    if (!selfInDb) return user;
    return {
      ...selfInDb,
      ...user,
      to_qc: user.to_qc || selfInDb.to_qc,
      team_id: (user as any).team_id || (selfInDb as any).team_id,
      la_to_truong: user.la_to_truong !== undefined ? !!user.la_to_truong : !!selfInDb.la_to_truong,
      userPermissions:
        Array.isArray((user as any).userPermissions) && (user as any).userPermissions.length > 0
          ? (user as any).userPermissions
          : (selfInDb as any).userPermissions || (selfInDb as any).user_permissions || [],
      allowedModules:
        Array.isArray(user.allowedModules) && user.allowedModules.length > 0
          ? user.allowedModules
          : selfInDb.allowedModules || (selfInDb as any).allowed_modules || [],
      signature_template: user.signature_template || selfInDb.signature_template,
    };
  }, [user, users]);

  // Kiểm tra thẩm quyền Tổ QC (CHỈ áp dụng cho xác nhận cấp L1)
  const isAuthorizedTeam = useMemo(() => {
    const rUpper = String(effectiveUser.role || '').toUpperCase();
    const posUpper = String(effectiveUser.position || '').toUpperCase();
    if (
      rUpper === 'ADMIN' ||
      rUpper === 'MANAGER' ||
      rUpper === 'QA' ||
      rUpper === 'QUẢN LÝ' ||
      posUpper.includes('TRƯỞNG PHÒNG') ||
      posUpper.includes('TRUONG PHONG') ||
      posUpper.includes('GIÁM ĐỐC') ||
      posUpper.includes('GIAM DOC')
    ) {
      return true;
    }

    if (!effectiveUser.la_to_truong) {
      return true;
    }

    const normClean = (s?: string) => (s ? String(s).normalize('NFC').trim().toLowerCase() : '');

    const searchTargets = [
      inspection.inspectorName,
      (inspection as any).inspector_name,
      (inspection as any).inspector,
      (inspection as any).created_by,
      (inspection as any).createdBy,
    ].filter((s): s is string => typeof s === 'string' && s.trim().length > 0);

    let creatorUser: User | undefined;
    for (const target of searchTargets) {
      const clean = normClean(target);
      if (!clean) continue;
      creatorUser = users.find(u => {
        const uid = normClean(u.id);
        const uname = normClean(u.username);
        const umsnv = normClean(u.msnv);
        const ufullname = normClean(u.name);
        return (
          uid === clean ||
          uname === clean ||
          umsnv === clean ||
          ufullname === clean ||
          (ufullname.length > 2 && (clean.includes(ufullname) || ufullname.includes(clean)))
        );
      });
      if (creatorUser) break;
    }

    if (
      creatorUser &&
      (creatorUser.id === effectiveUser.id ||
        creatorUser.username === effectiveUser.username ||
        normClean(creatorUser.name) === normClean(effectiveUser.name))
    ) {
      return true;
    }

    if (
      effectiveUser.team_id &&
      creatorUser?.team_id &&
      String(effectiveUser.team_id).trim() === String(creatorUser.team_id).trim()
    ) {
      return true;
    }

    const normTeam = (s?: string) => {
      if (!s) return '';
      return String(s)
        .normalize('NFC')
        .trim()
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]/g, '');
    };

    const userTeamNorm = normTeam(effectiveUser.to_qc);
    const creatorTeamNorm = normTeam(creatorUser?.to_qc);

    if (userTeamNorm && creatorTeamNorm) {
      if (
        userTeamNorm === creatorTeamNorm ||
        userTeamNorm.includes(creatorTeamNorm) ||
        creatorTeamNorm.includes(userTeamNorm)
      ) {
        return true;
      }
    }

    const userDeptNorm = normTeam(effectiveUser.phong_ban || (effectiveUser as any).phongBan || effectiveUser.bo_phan);
    const creatorDeptNorm = normTeam(creatorUser?.phong_ban || (creatorUser as any)?.phongBan || creatorUser?.bo_phan);
    if (userDeptNorm && creatorDeptNorm && (userDeptNorm === creatorDeptNorm || userDeptNorm.includes(creatorDeptNorm))) {
      return true;
    }

    const inspTeamNorm = normTeam((inspection as any).to_qc || inspection.workshop);
    if (
      userTeamNorm &&
      inspTeamNorm &&
      (userTeamNorm === inspTeamNorm || userTeamNorm.includes(inspTeamNorm) || inspTeamNorm.includes(userTeamNorm))
    ) {
      return true;
    }

    if (!creatorUser || !creatorUser.to_qc || !effectiveUser.to_qc) {
      return true;
    }

    return false;
  }, [effectiveUser, inspection, users]);

  const hasSignPermission = (action: 'SIGN1' | 'SIGN2'): boolean => {
    if (isGuest) return false;
    return hasInspectionApprovalPermission(effectiveUser, roles, inspection.type || 'PQC', action);
  };

  const formatDateTime = (dateVal: any) => {
    if (!dateVal) return '';
    let d: Date;
    
    // If numeric string or number (unix epoch in seconds or ms)
    if (!isNaN(Number(dateVal)) && String(dateVal).length >= 10 && String(dateVal).length <= 13) {
      const num = Number(dateVal);
      // Heuristic: if <= 2 * 10^9, it's probably seconds, else milliseconds
      d = new Date(num <= 2000000000 ? num * 1000 : num);
    } else {
      d = new Date(dateVal);
    }

    if (isNaN(d.getTime())) return String(dateVal);

    const day = String(d.getDate()).padStart(2, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const year = d.getFullYear();
    const hours = String(d.getHours()).padStart(2, '0');
    const minutes = String(d.getMinutes()).padStart(2, '0');
    const seconds = String(d.getSeconds()).padStart(2, '0');

    return `${day}/${month}/${year} - ${hours}:${minutes}:${seconds}`;
  };

  const currentStatusUpper = String(inspection.status || 'PENDING').trim().toUpperCase();
  const is1Level = isOneTierInspectionType(inspection.type);
  const isDraftState = currentStatusUpper === 'DRAFT';
  const isRejectedState = currentStatusUpper === 'REJECTED';
  const isDraftOrRejected = isDraftState || isRejectedState;
  const isLockedFinal = currentStatusUpper === 'LOCKED';
  const isVerifiedState = currentStatusUpper === 'VERIFIED';
  const isApprovedState = currentStatusUpper === 'APPROVED' || currentStatusUpper === 'COMPLETED';

  const hasTeamLeadSig = Boolean(inspection.teamLeadSignature && String(inspection.teamLeadSignature).trim());
  const hasManagerSig = Boolean(inspection.managerSignature && String(inspection.managerSignature).trim());
  const canSignL1 = hasSignPermission('SIGN1');
  const canSignL2 = hasSignPermission('SIGN2');
  const isAdminUser = String(effectiveUser.role || '').toUpperCase() === 'ADMIN';

  const openNcrInfo = useMemo(() => {
    if (Array.isArray(inspection.openNcrs)) {
      return {
        count: typeof inspection.openNcrCount === 'number' ? inspection.openNcrCount : inspection.openNcrs.length,
        list: inspection.openNcrs,
      };
    }
    const list: Array<{ id: string; itemId?: string; defectCode?: string; status: string; description?: string }> = [];
    const scan = (entries: any[], getId: (e: any) => string) => {
      for (const entry of entries) {
        const ncr = entry?.ncr;
        if (!ncr || typeof ncr !== 'object') continue;
        const hasBody = Boolean(ncr.description || ncr.issueDescription || ncr.defectCode || ncr.defect_code);
        if (!hasBody) continue;
        const st = String(ncr.status || 'OPEN').trim().toUpperCase();
        if (st === 'CLOSED') continue;
        list.push({
          id: String(ncr.id || getId(entry) || `ncr_${list.length + 1}`),
          itemId: getId(entry) || undefined,
          defectCode: ncr.defectCode || ncr.defect_code || undefined,
          status: st,
          description: ncr.description || ncr.issueDescription || undefined,
        });
      }
    };
    if (Array.isArray(inspection.items)) scan(inspection.items, (it) => String(it?.id || ''));
    if (Array.isArray(inspection.materials)) scan(inspection.materials, (m) => String(m?.id || m?.materialCode || ''));
    return { count: list.length, list };
  }, [inspection.openNcrs, inspection.openNcrCount, inspection.items, inspection.materials]);

  type SyncTargetMode = 'SIGN1' | 'SIGN2' | 'LOCK' | 'REJECT' | 'RELOAD';

  const evaluateLatestEligibility = (
    latest: Inspection,
    mode: SyncTargetMode
  ): { ok: boolean; reason?: string } => {
    const latestStatus = String(latest.status || '').trim().toUpperCase();
    const latestHasL1 = Boolean(latest.teamLeadSignature && String(latest.teamLeadSignature).trim());
    const latestHasL2 = Boolean(latest.managerSignature && String(latest.managerSignature).trim());

    if (latestStatus === 'LOCKED') {
      return {
        ok: false,
        reason: 'Hồ sơ đã được khóa vĩnh viễn (LOCKED) bởi người dùng khác. Đã cập nhật trạng thái mới nhất.',
      };
    }
    if (latestStatus === 'DRAFT' && mode !== 'RELOAD') {
      return {
        ok: false,
        reason: 'Phiếu đang ở trạng thái Nháp (DRAFT) và chưa được gửi duyệt. Vui lòng gửi duyệt trước khi thao tác.',
      };
    }
    if (mode === 'SIGN1') {
      if (latestHasL1 || latestStatus === 'VERIFIED' || latestStatus === 'APPROVED' || latestStatus === 'COMPLETED') {
        return {
          ok: false,
          reason: 'Phiếu đã được xác nhận cấp L1 hoặc phê duyệt bởi người dùng khác. Đã cập nhật bản mới nhất.',
        };
      }
      if (latestStatus === 'REJECTED') {
        return {
          ok: false,
          reason: 'Phiếu vừa bị từ chối/trả lại bởi người dùng khác. Vui lòng kiểm tra lại nội dung mới nhất.',
        };
      }
    } else if (mode === 'SIGN2') {
      if (latestHasL2 || latestStatus === 'APPROVED' || latestStatus === 'COMPLETED') {
        return {
          ok: false,
          reason: 'Phiếu đã được phê duyệt cấp L2 bởi người dùng khác. Đã cập nhật bản mới nhất.',
        };
      }
      if (latestStatus === 'REJECTED') {
        return {
          ok: false,
          reason: 'Phiếu vừa bị từ chối/trả lại bởi người dùng khác. Đã cập nhật bản mới nhất.',
        };
      }
    } else if (mode === 'LOCK') {
      if (latestStatus === 'REJECTED') {
        return {
          ok: false,
          reason: 'Phiếu vừa bị trả lại (REJECTED), không thể khóa hồ sơ ISO.',
        };
      }
      if (!latestHasL2 && !['APPROVED', 'COMPLETED'].includes(latestStatus)) {
        return {
          ok: false,
          reason: 'Trạng thái mới nhất trên máy chủ chưa đủ điều kiện khóa hồ sơ ISO. Đã cập nhật bản mới nhất.',
        };
      }
    } else if (mode === 'REJECT') {
      if (latestStatus === 'REJECTED') {
        return {
          ok: false,
          reason: 'Phiếu đã ở trạng thái Từ chối (REJECTED) bởi người dùng khác. Đã cập nhật bản mới nhất.',
        };
      }
    }
    return { ok: true };
  };

  const syncLatestInspectionFromServer = async (
    mode: SyncTargetMode
  ): Promise<{ ok: boolean; latest?: Inspection; reason?: string }> => {
    if (!inspection.id || isGuest) {
      return { ok: true, latest: inspection };
    }
    setIsSyncingVersion(true);
    try {
      const [latest] = await Promise.all([
        fetchInspectionById(inspection.id, { noCache: true }),
        fetchInspectionAuditLogs(inspection.id)
          .then((logs) => {
            if (Array.isArray(logs)) setAuditLogs(logs);
          })
          .catch(() => {}),
      ]);

      if (!latest || !latest.id) {
        return { ok: true, latest: inspection };
      }

      onInspectionSync?.(latest);
      const eligibility = evaluateLatestEligibility(latest, mode);
      return { ok: eligibility.ok, latest, reason: eligibility.reason };
    } catch {
      return { ok: true, latest: inspection };
    } finally {
      setIsSyncingVersion(false);
    }
  };

  const openSigningModal = async (mode: 'SIGN1' | 'SIGN2') => {
    setModalError('');
    setModalConflict(false);
    setActionError('');
    setActionSuccess('');
    setActionConflict(false);
    setSyncNotice('');
    setBypassReason('');
    setSignature(effectiveUser.signature_template || '');
    setShowModal(mode);

    const syncRes = await syncLatestInspectionFromServer(mode);
    if (!syncRes.ok && syncRes.reason) {
      setModalError(syncRes.reason);
      setModalConflict(false);
    }
  };

  const handleReloadLatestForConflict = async (context: 'SIGN' | 'LOCK' | 'REJECT') => {
    setSyncNotice('');
    const mode: SyncTargetMode =
      context === 'SIGN' ? (showModal || 'SIGN1') : context === 'LOCK' ? 'LOCK' : 'REJECT';
    const syncRes = await syncLatestInspectionFromServer(mode);

    if (context === 'SIGN') {
      if (syncRes.ok) {
        setModalError('');
        setModalConflict(false);
        setSyncNotice('Đã tải phiên bản mới nhất — chữ ký của bạn được giữ nguyên, hãy bấm XÁC NHẬN CHỮ KÝ để tiếp tục.');
      } else {
        setModalConflict(false);
        setModalError(syncRes.reason || 'Hồ sơ đã thay đổi trạng thái không thể ký tiếp.');
      }
    } else if (context === 'LOCK') {
      if (syncRes.ok) {
        setActionError('');
        setActionConflict(false);
        setSyncNotice('Đã tải phiên bản mới nhất — bạn có thể bấm Khóa hồ sơ ISO để tiếp tục.');
      } else {
        setActionConflict(false);
        setActionError(syncRes.reason || 'Hồ sơ đã thay đổi trạng thái.');
      }
    } else if (context === 'REJECT') {
      if (syncRes.ok) {
        setRejectError('');
        setRejectConflict(false);
        setSyncNotice('Đã tải phiên bản mới nhất — nội dung từ chối của bạn được giữ nguyên, hãy bấm Xác nhận từ chối.');
      } else {
        setRejectConflict(false);
        setRejectError(syncRes.reason || 'Hồ sơ đã thay đổi trạng thái.');
      }
    }
  };

  const handleSigningSubmit = async () => {
    setModalError('');
    setModalConflict(false);
    setActionError('');
    setActionSuccess('');
    setActionConflict(false);
    setSyncNotice('');
    if (!signature) {
      setModalError('Vui lòng ký tên trước khi xác nhận.');
      return;
    }
    if (showModal === 'SIGN1' && !isAuthorizedTeam) {
      setModalError('Không thuộc thẩm quyền quản lý: Bạn không thuộc Tổ QC quản lý của người lập phiếu này.');
      return;
    }
    if (showModal === 'SIGN2' && !canSignL2) {
      setModalError('Bạn không có quyền phê duyệt báo cáo cấp L2 (SIGN2).');
      return;
    }
    const mode = showModal === 'SIGN1' ? 'SIGN1' : 'SIGN2';
    setIsProcessing(true);
    try {
      // 1. Tự động đồng bộ phiên bản mới nhất trước khi ký
      const syncRes = await syncLatestInspectionFromServer(mode);
      if (!syncRes.ok) {
        setModalError(syncRes.reason || 'Hồ sơ đã thay đổi trạng thái trên máy chủ.');
        setModalConflict(false);
        return;
      }
      const baseRecord = syncRes.latest || inspection;
      const baseIs1Tier = isOneTierInspectionType(baseRecord.type);
      const baseHasL1 = Boolean(baseRecord.teamLeadSignature && String(baseRecord.teamLeadSignature).trim());
      const baseIsVerified = String(baseRecord.status || '').trim().toUpperCase() === 'VERIFIED';
      const needsBypass = mode === 'SIGN2' && !baseIs1Tier && !baseHasL1 && !baseIsVerified;

      if (needsBypass && !bypassReason.trim()) {
        setModalError('L1 Tổ trưởng chưa ký: Vui lòng nhập lý do duyệt vượt cấp L2 để ghi nhận Audit Trail.');
        return;
      }

      let resolvedSig = signature;
      if (resolvedSig.startsWith('data:')) {
        resolvedSig = await uploadQMSImage(resolvedSig, {
          entityType: 'INSPECTION',
          entityId: baseRecord.id || 'new',
          ma_ct: baseRecord.ma_ct || (baseRecord as any).projectCode || baseRecord.ma_nha_may || undefined,
          role: mode === 'SIGN1' ? 'SIGNATURE_TEAMLEAD' : 'SIGNATURE_MANAGER',
        });
        setSignature(resolvedSig);
      }
      const nowISO = new Date().toISOString();
      if (mode === 'SIGN1') {
        await onApprove(baseRecord.id, '', {
          teamLeadSignature: resolvedSig,
          teamLeadName: effectiveUser.name,
          teamLeadDate: nowISO,
          status: InspectionStatus.VERIFIED,
          updatedAt: nowISO,
          version: baseRecord.version,
          __baseInspection: baseRecord,
        });
        setActionSuccess('Đã ký xác nhận L1 (VERIFIED). Thông báo đã được gửi đến cấp phê duyệt L2.');
      } else {
        await onApprove(baseRecord.id, resolvedSig, {
          managerSignature: resolvedSig,
          managerName: effectiveUser.name,
          managerDate: nowISO,
          status: InspectionStatus.APPROVED,
          ...(needsBypass ? { l2BypassReason: bypassReason.trim() } : {}),
          updatedAt: nowISO,
          version: baseRecord.version,
          __baseInspection: baseRecord,
        });
        setActionSuccess(
          needsBypass
            ? 'Đã phê duyệt vượt cấp L2 (APPROVED). Bạn có thể kiểm tra và bấm Khóa hồ sơ ISO ngay bên dưới.'
            : 'Đã ký phê duyệt L2 (APPROVED). Bạn có thể kiểm tra và bấm Khóa hồ sơ ISO ngay bên dưới.'
        );
      }
      setShowModal(false);
      setSignature('');
      setBypassReason('');
      setSyncNotice('');
    } catch (e) {
      const isConflict = isOptimisticLockConflictError(e);
      setModalConflict(isConflict);
      setModalError('Lỗi khi ký duyệt: ' + (e instanceof Error ? e.message : 'Thất bại'));
    } finally {
      setIsProcessing(false);
    }
  };

  const handleLockFinal = async () => {
    setActionError('');
    setActionSuccess('');
    setActionConflict(false);
    setSyncNotice('');
    const syncRes = await syncLatestInspectionFromServer('LOCK');
    if (!syncRes.ok) {
      setActionError(syncRes.reason || 'Không thể khóa hồ sơ ở trạng thái hiện tại.');
      return;
    }
    const latest = syncRes.latest || inspection;
    const latestHasL2 = Boolean(latest.managerSignature && String(latest.managerSignature).trim());
    if (!latestHasL2) {
      setActionError('Không thể khóa hồ sơ ISO (LOCKED) khi chưa có chữ ký phê duyệt cấp L2.');
      return;
    }
    setShowLockConfirm(true);
  };

  const confirmLockFinal = async () => {
    setShowLockConfirm(false);
    setActionError('');
    setActionSuccess('');
    setActionConflict(false);
    setSyncNotice('');
    setIsProcessing(true);
    try {
      const syncRes = await syncLatestInspectionFromServer('LOCK');
      if (!syncRes.ok) {
        setActionError(syncRes.reason || 'Hồ sơ đã thay đổi trạng thái trên máy chủ.');
        return;
      }
      const baseRecord = syncRes.latest || inspection;
      await onApprove(baseRecord.id, '', {
        status: InspectionStatus.LOCKED,
        updatedAt: new Date().toISOString(),
        version: baseRecord.version,
        __baseInspection: baseRecord,
      });
      setActionSuccess('Đã khóa hồ sơ ISO (LOCKED). Hồ sơ đã được đóng băng vĩnh viễn.');
    } catch (e) {
      const isConflict = isOptimisticLockConflictError(e);
      setActionConflict(isConflict);
      setActionError('Lỗi khi khóa hồ sơ: ' + (e instanceof Error ? e.message : 'Thất bại'));
    } finally {
      setIsProcessing(false);
    }
  };

  const canReturnToVerified = isApprovedState && !is1Level && hasTeamLeadSig && (canSignL2 || isAdminUser);

  const handleReject = async () => {
    setActionError('');
    setActionSuccess('');
    setActionConflict(false);
    setRejectError('');
    setRejectConflict(false);
    setSyncNotice('');
    if (isDraftOrRejected) {
      setActionError('Không thể từ chối phiếu ở trạng thái Nháp hoặc đã Từ chối.');
      return;
    }
    if (!canSignL2 && !isAuthorizedTeam) {
      setActionError('Không thuộc thẩm quyền quản lý: Bạn không thuộc Tổ QC quản lý của người lập phiếu này.');
      return;
    }
    setRejectReason('');
    setRejectTargetStatus('REJECTED');
    setShowRejectModal(true);

    const syncRes = await syncLatestInspectionFromServer('REJECT');
    if (!syncRes.ok && syncRes.reason) {
      setRejectError(syncRes.reason);
      setRejectConflict(false);
    }
  };

  const submitReject = async () => {
    setRejectError('');
    setRejectConflict(false);
    setSyncNotice('');
    if (!rejectReason.trim()) {
      setRejectError('Vui lòng nhập lý do trả lại / từ chối hợp lệ.');
      return;
    }
    setIsProcessing(true);
    try {
      const syncRes = await syncLatestInspectionFromServer('REJECT');
      if (!syncRes.ok) {
        setRejectError(syncRes.reason || 'Hồ sơ đã thay đổi trạng thái trên máy chủ.');
        return;
      }
      const baseRecord = syncRes.latest || inspection;
      const baseStatusUpper = String(baseRecord.status || '').trim().toUpperCase();
      const baseIs1Tier = isOneTierInspectionType(baseRecord.type);
      const baseHasL1 = Boolean(baseRecord.teamLeadSignature && String(baseRecord.teamLeadSignature).trim());
      const canBaseReturnVerified =
        (baseStatusUpper === 'APPROVED' || baseStatusUpper === 'COMPLETED') &&
        !baseIs1Tier &&
        baseHasL1 &&
        (canSignL2 || isAdminUser);

      if (rejectTargetStatus === 'VERIFIED' && !canBaseReturnVerified) {
        setRejectError('Chỉ có thể trả phiếu 2 cấp đã xác nhận L1 từ APPROVED về VERIFIED. Vui lòng chọn Từ chối về REJECTED.');
        setRejectTargetStatus('REJECTED');
        return;
      }

      if (rejectTargetStatus === 'VERIFIED') {
        await onApprove(baseRecord.id, '', {
          status: InspectionStatus.VERIFIED,
          managerSignature: '',
          managerName: '',
          managerDate: undefined,
          date_manager: undefined,
          l2BypassReason: '',
          summary: (baseRecord.summary || '') + '\n\n[TRẢ VỀ VERIFIED - GỠ DUYỆT L2]: ' + rejectReason.trim(),
          updatedAt: new Date().toISOString(),
          version: baseRecord.version,
          __baseInspection: baseRecord,
        });
        setShowRejectModal(false);
        setRejectReason('');
        setSyncNotice('');
        setActionSuccess('Đã trả hồ sơ về trạng thái VERIFIED (giữ xác nhận L1, gỡ phê duyệt L2).');
      } else {
        await onApprove(baseRecord.id, '', {
          status: InspectionStatus.REJECTED,
          teamLeadSignature: '',
          teamLeadName: '',
          teamLeadDate: undefined,
          date_teamlead: undefined,
          managerSignature: '',
          managerName: '',
          managerDate: undefined,
          date_manager: undefined,
          l2BypassReason: '',
          summary: (baseRecord.summary || '') + '\n\n[LÝ DO TỪ CHỐI]: ' + rejectReason.trim(),
          updatedAt: new Date().toISOString(),
          version: baseRecord.version,
          __baseInspection: baseRecord,
        });
        setShowRejectModal(false);
        setRejectReason('');
        setSyncNotice('');
        setActionSuccess('Đã trả lại / từ chối hồ sơ (REJECTED) và gỡ toàn bộ chữ ký duyệt trước đó.');
      }
    } catch (e) {
      const isConflict = isOptimisticLockConflictError(e);
      setRejectConflict(isConflict);
      setRejectError('Lỗi từ chối phiếu: ' + (e instanceof Error ? e.message : 'Thất bại'));
    } finally {
      setIsProcessing(false);
    }
  };

  const showSign1Button =
    !is1Level &&
    !isDraftOrRejected &&
    canSignL1 &&
    !hasTeamLeadSig &&
    !hasManagerSig &&
    !isVerifiedState &&
    !isApprovedState &&
    !isLockedFinal;
  const showSign2Button =
    !isDraftOrRejected &&
    canSignL2 &&
    !hasManagerSig &&
    !isLockedFinal;
  const showLockButton = isApprovedState && hasManagerSig && (canSignL2 || isAdminUser);
  const canRejectCurrent =
    !isDraftOrRejected &&
    (canSignL1 || canSignL2) &&
    !isLockedFinal &&
    (!isApprovedState || canSignL2 || isAdminUser);
  const canClickReject = isApprovedState ? (canSignL2 || isAdminUser) : (canSignL2 || isAuthorizedTeam);
  const requiresBypassReason = showModal === 'SIGN2' && !is1Level && !hasTeamLeadSig && !isVerifiedState;

  // ISO Immutability Lock (Frozen only at final LOCKED state)
  if (isLockedFinal) {
    return (
        <div className="bg-slate-50 dark:bg-[#0f172a] p-5 md:p-6 rounded-3xl border-2 border-emerald-500/20 dark:border-emerald-500/10 shadow-2xl space-y-6 relative overflow-hidden">
            <div className="absolute top-0 right-0 w-32 h-32 bg-emerald-500/5 rounded-full -mr-16 -mt-16 blur-2xl"></div>
            <div className="absolute bottom-0 left-0 w-24 h-24 bg-blue-500/5 rounded-full -ml-12 -mb-12 blur-xl"></div>
            
            <div className="flex flex-col md:flex-row items-center justify-between gap-4 border-b border-slate-100 dark:border-slate-800 pb-5">
                <div className="flex items-center gap-4">
                    <div className="w-14 h-14 bg-emerald-500/10 rounded-2xl flex items-center justify-center border border-emerald-500/20">
                        <ShieldCheck className="w-8 h-8 text-emerald-600 animate-pulse" />
                    </div>
                    <div>
                        <h3 className="text-lg font-black text-slate-800 dark:text-slate-100 uppercase tracking-tight">Hồ sơ đã được phê duyệt & khóa</h3>
                        <div className="flex items-center gap-2 mt-0.5">
                            <span className="flex h-2 w-2 rounded-full bg-emerald-500"></span>
                            <p className="text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-widest">TRẠNG THÁI: ISO IMMUTABLE LOCKED</p>
                        </div>
                    </div>
                </div>
                <div className="px-4 py-2 bg-slate-900 text-white rounded-xl text-[10px] font-black uppercase tracking-widest flex items-center gap-2 shadow-lg">
                    <Lock className="w-3.5 h-3.5 text-emerald-400" />
                    BẢO MẬT ISO-QMS
                </div>
            </div>

            {actionSuccess && (
              <div className="p-3 bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900/50 rounded-xl text-xs text-emerald-700 dark:text-emerald-300 font-semibold flex items-center justify-between gap-2">
                <div className="flex items-start gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{actionSuccess}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setActionSuccess('')}
                  aria-label="Đóng thông báo"
                  className="min-w-[32px] min-h-[32px] flex items-center justify-center rounded-lg hover:bg-emerald-100 dark:hover:bg-emerald-900/40 shrink-0"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            <div className={`grid grid-cols-1 ${(inspection.type === 'IQC' || inspection.type === 'SITE') ? 'md:grid-cols-2' : 'md:grid-cols-3'} gap-6`}>
                <div className="space-y-3 bg-white dark:bg-slate-900/50 p-4 rounded-2xl border border-slate-100 dark:border-slate-800 shadow-sm relative overflow-hidden">
                    <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest block">NGƯỜI LẬP PHIẾU (QC)</p>
                    <div className="h-24 bg-slate-50 dark:bg-slate-800 rounded-xl relative overflow-hidden flex items-center justify-center border border-slate-100 dark:border-slate-800 border-dashed">
                        {inspection.signature && (
                            <>
                            <img src={getProxyImageUrl(inspection.signature)} alt="Inspector" className="h-full object-contain mix-blend-multiply dark:mix-blend-normal relative z-10" referrerPolicy="no-referrer" />
                            <div className="absolute inset-0 flex items-center justify-center pointer-events-none opacity-[0.25]">
                                <div className="border border-red-600/50 rounded px-2 py-1 flex flex-col items-center transform -rotate-12 bg-red-50/5">
                                    <span className="text-[8px] font-black text-red-600 uppercase tracking-widest">NGƯỜI KÝ</span>
                                    <span className="text-[7px] font-bold text-red-700">{formatDateTime(inspection.qcDate || inspection.date || inspection.createdAt)}</span>
                                </div>
                            </div>
                            </>
                        )}
                    </div>
                    <p className="text-center font-black uppercase text-xs text-slate-800 dark:text-slate-200 truncate mt-2">{inspection.inspectorName}</p>
                </div>

                {!(inspection.type === 'IQC' || inspection.type === 'SITE') && (
                    <div className="space-y-3 bg-white dark:bg-slate-900/50 p-4 rounded-2xl border border-slate-100 dark:border-slate-800 shadow-sm relative overflow-hidden">
                        <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest block">XÁC NHẬN L1 (TỔ TRƯỞNG)</p>
                        <div className="h-24 bg-slate-50 dark:bg-slate-800 rounded-xl relative overflow-hidden flex items-center justify-center border border-slate-100 dark:border-slate-800 border-dashed px-2">
                            {inspection.teamLeadSignature ? (
                                <>
                                <img src={getProxyImageUrl(inspection.teamLeadSignature)} alt="TeamLead" className="h-full object-contain mix-blend-multiply dark:mix-blend-normal relative z-10" referrerPolicy="no-referrer" />
                                <div className="absolute inset-0 flex items-center justify-center pointer-events-none opacity-[0.25]">
                                    <div className="border border-red-600/50 rounded px-2 py-1 flex flex-col items-center transform rotate-12 bg-red-50/5">
                                    <span className="text-[8px] font-black text-red-600 uppercase tracking-widest">VERIFIED L1</span>
                                    <span className="text-[7px] font-bold text-red-700">{formatDateTime(inspection.teamLeadDate) || 'N/A'}</span>
                                </div>
                            </div>
                            </>
                        ) : inspection.managerSignature ? (
                          <div className="text-center px-2.5 py-1.5 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-lg">
                            <span className="text-[10px] text-amber-700 dark:text-amber-300 font-bold uppercase flex items-center justify-center gap-1">
                              <FastForward className="w-3.5 h-3.5 shrink-0" /> L2 duyệt vượt cấp
                            </span>
                            {inspection.l2BypassReason && (
                              <p className="text-[10px] text-amber-800 dark:text-amber-200 mt-0.5 line-clamp-2 font-medium">
                                Lý do: {inspection.l2BypassReason}
                              </p>
                            )}
                          </div>
                        ) : <span className="text-[10px] font-black text-slate-300">N/A</span>}
                    </div>
                    <p className="text-center font-black uppercase text-xs text-slate-800 dark:text-slate-200 truncate mt-2">
                      {inspection.teamLeadName || (inspection.managerSignature ? 'L2 duyệt vượt cấp' : 'Chưa xác nhận')}
                    </p>
                </div>
            )}

            <div className="space-y-3 bg-white dark:bg-slate-900/50 p-4 rounded-2xl border border-slate-100 dark:border-slate-800 shadow-sm shadow-emerald-500/5 relative overflow-hidden">
                <p className="text-[10px] font-black text-emerald-600 uppercase tracking-widest block">PHÊ DUYỆT L2 (GIÁM ĐỐC)</p>
                <div className="h-24 bg-slate-50 dark:bg-slate-800 rounded-xl relative overflow-hidden flex items-center justify-center border border-emerald-500/20 border-dashed">
                    {inspection.managerSignature && (
                        <>
                        <img src={getProxyImageUrl(inspection.managerSignature)} alt="Manager" className="h-full object-contain mix-blend-multiply dark:mix-blend-normal relative z-10" referrerPolicy="no-referrer" />
                        <div className="absolute inset-0 flex items-center justify-center pointer-events-none opacity-[0.25]">
                            <div className="border border-red-600/50 rounded px-2 py-1 flex flex-col items-center transform -rotate-6 bg-red-50/5">
                                <span className="text-[8px] font-black text-red-600 uppercase tracking-widest">APPROVED L2</span>
                                <span className="text-[7px] font-bold text-red-700">{formatDateTime(inspection.managerDate) || 'N/A'}</span>
                            </div>
                        </div>
                        </>
                    )}
                    </div>
                    <p className="text-center font-black uppercase text-xs text-emerald-700 dark:text-emerald-400 truncate mt-2 font-bold">{inspection.managerName}</p>
                </div>
            </div>

            <div className="pt-4 flex flex-col sm:flex-row items-center justify-between gap-4 border-t border-slate-100 dark:border-slate-800">
                <div className="flex items-center gap-3 text-slate-400">
                   <Clock className="w-4 h-4" />
                   <span className="text-[10px] font-medium uppercase tracking-tight">Cập Nhật Cuối: {formatDateTime(inspection.updatedAt || inspection.date)}</span>
                </div>
                <div className="flex items-center gap-2 text-emerald-600 dark:text-emerald-400 font-bold text-[10px] uppercase tracking-widest italic group">
                    <Lock className="w-3 h-3 group-hover:rotate-12 transition-transform" />
                    Nội dung đã đóng băng theo tiêu chuẩn ISO
                </div>
            </div>
            {renderAuditTrail()}
        </div>
    );
  }

  return (
    <section className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-700 shadow-sm space-y-6">
      <div className="flex flex-wrap justify-between items-center gap-3 border-b border-slate-100 dark:border-slate-800 pb-3">
        <h3 className="text-blue-700 dark:text-blue-400 font-black text-[11px] uppercase tracking-[0.2em] flex items-center gap-2">
          <ShieldCheck className="w-5 h-5 text-emerald-500 shrink-0" /> PHÊ DUYỆT ISO HAI TẦNG CHUẨN
        </h3>
        
        <div className="flex flex-wrap items-center gap-2">
          {showLockButton && (
            <button
              onClick={handleLockFinal}
              disabled={isProcessing}
              className="min-h-[44px] lg:min-h-[36px] px-3.5 py-2 rounded-xl text-[10px] font-black uppercase tracking-wider bg-slate-900 hover:bg-slate-800 text-white shadow-sm flex items-center gap-1.5 transition-colors"
            >
              <Lock className="w-3.5 h-3.5 text-emerald-400" /> Khóa hồ sơ ISO (LOCKED)
            </button>
          )}
          {/* Rejected Button for managers / Leads */}
          {canRejectCurrent && (
            <button 
              type="button"
              onClick={handleReject}
              disabled={isProcessing || !canClickReject}
              className={`min-h-[44px] lg:min-h-[36px] px-3.5 py-2 rounded-xl text-[10px] font-black uppercase tracking-wider transition-colors flex items-center gap-1.5 border ${
                canClickReject
                  ? 'bg-red-50 hover:bg-red-100 text-red-600 dark:bg-red-950/20 dark:text-red-400 border-red-100 dark:border-red-900/50 cursor-pointer' 
                  : 'bg-slate-100 text-slate-400 dark:bg-slate-800 dark:text-slate-600 border-slate-200 dark:border-slate-800 cursor-not-allowed'
              }`}
              title={!canClickReject ? "Không thuộc thẩm quyền quản lý của Tổ QC" : ""}
            >
              <Ban className="w-3.5 h-3.5" /> Trả lại / Từ chối
            </button>
          )}
        </div>
      </div>

      {isDraftState && (
        <div className="p-3 bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 rounded-xl text-xs text-slate-700 dark:text-slate-200 font-semibold flex items-start gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-slate-500" />
          <span>Phiếu đang ở trạng thái Nháp (DRAFT) — cần Gửi duyệt trước khi ký xác nhận L1/L2.</span>
        </div>
      )}

      {isRejectedState && (
        <div className="p-3 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 rounded-xl text-xs text-red-700 dark:text-red-300 font-semibold flex items-start gap-2">
          <Ban className="w-4 h-4 shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
          <span>Phiếu đang bị Từ chối (REJECTED) — cần người lập chỉnh sửa và gửi duyệt lại trước khi ký L1/L2.</span>
        </div>
      )}

      {openNcrInfo.count > 0 && (
        <div className="p-3 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-xl text-xs text-amber-800 dark:text-amber-200 font-semibold flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
          <div>
            <span>
              Cảnh báo NCR mở: Phiếu hiện còn <span className="font-mono tabular-nums font-bold">{openNcrInfo.count}</span> NCR chưa đóng (status khác CLOSED). Vui lòng rà soát trước khi phê duyệt L2 hoặc Khóa hồ sơ ISO.
            </span>
          </div>
        </div>
      )}

      {actionError && (
        <div className="p-3 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 rounded-xl text-xs text-red-600 dark:text-red-400 font-semibold space-y-2">
          <div className="flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{actionError}</span>
          </div>
          {actionConflict && (
            <div className="pl-6">
              <button
                type="button"
                onClick={() => handleReloadLatestForConflict('LOCK')}
                disabled={isSyncingVersion || isProcessing}
                className="min-h-[44px] sm:min-h-[36px] px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-red-300 dark:border-red-800 text-red-700 dark:text-red-300 text-xs font-bold hover:bg-red-100/70 dark:hover:bg-red-900/40 inline-flex items-center gap-1.5 transition-colors disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isSyncingVersion ? 'animate-spin' : ''}`} />
                <span>Tải bản mới nhất</span>
              </button>
            </div>
          )}
        </div>
      )}

      {actionSuccess && (
        <div className="p-3 bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900/50 rounded-xl text-xs text-emerald-700 dark:text-emerald-300 font-semibold flex items-center justify-between gap-2">
          <div className="flex items-start gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{actionSuccess}</span>
          </div>
          <button
            type="button"
            onClick={() => setActionSuccess('')}
            aria-label="Đóng thông báo"
            className="min-w-[32px] min-h-[32px] flex items-center justify-center rounded-lg hover:bg-emerald-100 dark:hover:bg-emerald-900/40 shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {!showModal && !showRejectModal && syncNotice && (
        <div className="p-3 bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900/50 rounded-xl text-xs text-emerald-700 dark:text-emerald-300 font-semibold flex items-start gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{syncNotice}</span>
        </div>
      )}

      <div className={`grid grid-cols-1 ${(inspection.type === 'IQC' || inspection.type === 'SITE') ? 'md:grid-cols-2' : 'md:grid-cols-3'} gap-6`}>
        {/* CỘT 1: Người lập phiện */}
        <div className="space-y-3 flex flex-col justify-between h-full bg-slate-50/50 dark:bg-slate-800/10 p-4 rounded-2xl border border-slate-100 dark:border-slate-800">
          <div>
            <p className="text-[10px] font-black text-slate-400 dark:text-slate-500 uppercase tracking-widest block">QC Inspector (Người Lập)</p>
            <p className="text-[9px] text-slate-400 block italic mt-0.5">Khởi tạo phiếu ban đầu</p>
          </div>
          <div className="bg-white dark:bg-slate-900 p-3 rounded-xl h-24 flex items-center justify-center overflow-hidden border border-slate-100 dark:border-slate-800 shadow-inner my-2 relative">
            {/* Improved Watermark Stamp for Inspector */}
            {inspection.signature && (
              <div className="absolute inset-0 flex items-center justify-center pointer-events-none select-none opacity-[0.3]">
                <div className="border-[2px] border-red-700 rounded-md px-3 py-1.5 flex flex-col items-center transform -rotate-12 bg-red-50/10 shadow-md">
                  <span className="text-[9px] font-black text-red-700 uppercase tracking-[0.2em] mb-1 border-b border-red-700/30 w-full text-center pb-1 leading-none">
                    NGƯỜI KÝ
                  </span>
                  <span className="text-[8px] font-black text-red-800 uppercase my-0.5 text-center px-1 leading-tight">
                    {inspection.inspectorName}
                  </span>
                  <div className="flex flex-col items-center gap-0.5 mt-0.5">
                    <span className="text-[8px] font-black text-red-700 tabular-nums leading-none">
                      {(formatDateTime(inspection.qcDate || inspection.date || inspection.createdAt).split(' - ')[0]) || ' '}
                    </span>
                    <span className="text-[7px] font-bold text-red-700/80 tabular-nums leading-none">
                      {(formatDateTime(inspection.qcDate || inspection.date || inspection.createdAt).split(' - ')[1]) || ' '}
                    </span>
                  </div>
                </div>
              </div>
            )}
            {inspection.signature ? (
              <img src={getProxyImageUrl(inspection.signature)} className="h-full object-contain relative z-10 mix-blend-multiply" referrerPolicy="no-referrer" alt="Inspector Sig" />
            ) : (
              <div className="text-[10px] font-mono text-slate-300">N/A</div>
            )}
          </div>
          <div>
            <div className="text-center font-black uppercase text-xs text-slate-800 dark:text-slate-200 truncate">{inspection.inspectorName || 'No Name'}</div>
          </div>
        </div>

        {/* CỘT 2: Tổ trưởng QC - Level 1 */}
        {!(inspection.type === 'IQC' || inspection.type === 'SITE') && (
          <div className="space-y-3 flex flex-col justify-between h-full bg-slate-50/50 dark:bg-slate-800/10 p-4 rounded-2xl border border-slate-100 dark:border-slate-800">
            <div>
              <p className="text-[10px] font-black text-slate-400 dark:text-slate-500 uppercase tracking-widest block">Tổ Trưởng QC (Xác Nhận Hiện Trường - L1)</p>
              <p className="text-[9px] text-slate-400 block italic mt-0.5">Kiểm soát trực tiếp hiện trường</p>
            </div>
            
            <div className="bg-white dark:bg-slate-900 p-3 rounded-xl h-24 flex items-center justify-center overflow-hidden border border-slate-100 dark:border-slate-800 shadow-inner my-2 relative">
              {/* Improved Watermark Stamp for L1 */}
              {inspection.teamLeadSignature && (
                <div className="absolute inset-0 flex items-center justify-center pointer-events-none select-none opacity-[0.3]">
                  <div className="border-[2px] border-red-700 rounded-md px-3 py-1.5 flex flex-col items-center transform rotate-12 bg-red-50/10 shadow-md">
                    <span className="text-[9px] font-black text-red-700 uppercase tracking-[0.15em] mb-1 border-b border-red-700/30 w-full text-center pb-1 leading-none">
                      XÁC NHẬN L1
                    </span>
                    <span className="text-[8px] font-black text-red-800 uppercase my-0.5 text-center px-1 leading-tight">
                      {inspection.teamLeadName}
                    </span>
                    <div className="flex flex-col items-center gap-0.5 mt-0.5">
                      <span className="text-[8px] font-black text-red-700 tabular-nums leading-none">
                        {inspection.teamLeadDate ? formatDateTime(inspection.teamLeadDate).split(' - ')[0] : ' '}
                      </span>
                      <span className="text-[7px] font-bold text-red-700/80 tabular-nums leading-none">
                        {inspection.teamLeadDate ? formatDateTime(inspection.teamLeadDate).split(' - ')[1] : ' '}
                      </span>
                    </div>
                  </div>
                </div>
              )}
              {inspection.teamLeadSignature ? (
                <img src={getProxyImageUrl(inspection.teamLeadSignature)} className="h-full object-contain relative z-10 mix-blend-multiply" referrerPolicy="no-referrer" alt="Team Lead Sig" />
              ) : inspection.managerSignature ? (
                <div className="text-center px-3 py-2 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-xl max-w-full">
                  <span className="text-[10px] text-amber-700 dark:text-amber-300 font-bold tracking-wide uppercase flex items-center justify-center gap-1.5">
                    <FastForward className="w-3.5 h-3.5 shrink-0" /> L2 duyệt vượt cấp
                  </span>
                  {inspection.l2BypassReason && (
                    <p className="text-[10px] text-amber-800 dark:text-amber-200 mt-1 line-clamp-2 font-medium leading-snug">
                      Lý do: {inspection.l2BypassReason}
                    </p>
                  )}
                </div>
              ) : (
                <div className="text-center">
                  {showSign1Button ? (
                    isAuthorizedTeam ? (
                      <button 
                        type="button"
                        onClick={() => openSigningModal('SIGN1')}
                        className="min-h-[44px] lg:min-h-[38px] px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-[10px] font-black uppercase tracking-wider shadow-md transition-all active:scale-95 flex items-center gap-1.5 focus:outline-none whitespace-nowrap"
                      >
                        <CheckSquare className="w-3.5 h-3.5" /> Ký xác nhận L1
                      </button>
                    ) : (
                      <div className="text-center px-2 py-1.5 bg-red-50/50 dark:bg-red-950/10 rounded-xl max-w-[190px] border border-dashed border-red-200 dark:border-red-900/30">
                        <span className="text-[8px] text-red-500 dark:text-red-400 font-black tracking-tight uppercase flex items-center justify-center gap-1 leading-tight">
                          <Ban className="w-2.5 h-2.5 shrink-0" /> Không thuộc thẩm quyền quản lý
                        </span>
                        <p className="text-[7.5px] text-slate-400 mt-0.5 uppercase tracking-normal leading-none font-bold">Yêu cầu Tổ QC của: {inspection.inspectorName}</p>
                      </div>
                    )
                  ) : isDraftState ? (
                    <span className="text-xs text-slate-500 dark:text-slate-400 font-semibold">Chưa gửi duyệt</span>
                  ) : isRejectedState ? (
                    <span className="text-xs text-red-500 dark:text-red-400 font-semibold">Đã trả lại chỉnh sửa</span>
                  ) : (
                    <span className="text-[10px] text-orange-600 dark:text-orange-400 font-bold tracking-wider uppercase">CHỜ TỔ TRƯỞNG DUYỆT</span>
                  )}
                </div>
              )}
            </div>

            <div>
              {inspection.teamLeadSignature ? (
                <>
                  <div className="text-center font-black uppercase text-xs text-slate-800 dark:text-slate-200 truncate">{inspection.teamLeadName}</div>
                </>
              ) : inspection.managerSignature ? (
                <div className="text-center text-xs font-semibold text-amber-700 dark:text-amber-300">L2 duyệt vượt cấp</div>
              ) : (
                <div className="text-center text-xs italic text-slate-400">Chưa xác nhận</div>
              )}
            </div>
          </div>
        )}

        {/* CỘT 3: Trưởng Phòng / Giám Đốc - Level 2 */}
        <div className="space-y-3 flex flex-col justify-between h-full bg-slate-50/50 dark:bg-slate-800/10 p-4 rounded-2xl border border-slate-100 dark:border-slate-800">
          <div>
            <p className="text-[10px] font-black text-slate-400 dark:text-slate-500 uppercase tracking-widest block font-sans">
              {(inspection.type === 'IQC' || inspection.type === 'SITE') ? 'Trưởng Bộ Phận Phê Duyệt (Đóng Phiếu)' : 'Trưởng Phòng QA/QC (Phê Duyệt Đóng Phiếu - L2)'}
            </p>
            <p className="text-[9px] text-slate-400 block italic mt-0.5">Xác nhận đóng hồ sơ vĩnh viễn</p>
          </div>

          <div className="bg-white dark:bg-slate-900 p-3 rounded-xl h-24 flex items-center justify-center overflow-hidden border border-slate-100 dark:border-slate-800 shadow-inner my-2 relative">
            {/* Improved Watermark Stamp for L2 */}
            {inspection.managerSignature && (
              <div className="absolute inset-0 flex items-center justify-center pointer-events-none select-none opacity-[0.3]">
                <div className="border-[2px] border-red-700 rounded-md px-3 py-1.5 flex flex-col items-center transform -rotate-6 bg-red-50/10 shadow-md">
                  <span className="text-[9px] font-black text-red-700 uppercase tracking-[0.15em] mb-1 border-b border-red-700/30 w-full text-center pb-1 leading-none">
                    PHÊ DUYỆT L2
                  </span>
                  <span className="text-[8px] font-black text-red-800 uppercase my-0.5 text-center px-1 leading-tight">
                    {inspection.managerName}
                  </span>
                  <div className="flex flex-col items-center gap-0.5 mt-0.5">
                    <span className="text-[8px] font-black text-red-700 tabular-nums leading-none">
                      {inspection.managerDate ? formatDateTime(inspection.managerDate).split(' - ')[0] : ' '}
                    </span>
                    <span className="text-[7px] font-bold text-red-700/80 tabular-nums leading-none">
                      {inspection.managerDate ? formatDateTime(inspection.managerDate).split(' - ')[1] : ' '}
                    </span>
                  </div>
                </div>
              </div>
            )}
            {inspection.managerSignature ? (
              <img src={getProxyImageUrl(inspection.managerSignature)} className="h-full object-contain relative z-10 mix-blend-multiply" referrerPolicy="no-referrer" alt="Manager Sig" />
            ) : (
              <div className="text-center">
                {showSign2Button ? (
                  <button 
                    type="button"
                    onClick={() => openSigningModal('SIGN2')}
                    className="min-h-[44px] lg:min-h-[38px] px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-[10px] font-black uppercase tracking-wider shadow-md transition-all active:scale-95 flex items-center gap-1.5 focus:outline-none whitespace-nowrap"
                  >
                    <ShieldCheck className="w-3.5 h-3.5" /> Ký phê duyệt L2
                  </button>
                ) : isDraftState ? (
                  <span className="text-xs text-slate-500 dark:text-slate-400 font-semibold">Chưa gửi duyệt</span>
                ) : isRejectedState ? (
                  <span className="text-xs text-red-500 dark:text-red-400 font-semibold">Đã trả lại chỉnh sửa</span>
                ) : isVerifiedState && !hasManagerSig ? (
                  <span className="text-[10px] text-cyan-600 dark:text-cyan-400 font-bold tracking-wider uppercase block px-2">
                    ĐÃ DUYỆT L1 • CHỜ TRƯỞNG PHÒNG DUYỆT L2
                  </span>
                ) : (
                  <span className="text-[10px] text-slate-400 font-bold tracking-wider">CHỜ TRƯỞNG PHÒNG DUYỆT</span>
                )}
              </div>
            )}
          </div>

          <div>
            {inspection.managerSignature ? (
              <>
                <div className="text-center font-black uppercase text-xs text-slate-800 dark:text-slate-200 truncate">{inspection.managerName}</div>
              </>
            ) : (
              <div className="text-center text-xs italic text-slate-400">Chưa phê duyệt</div>
            )}
          </div>
        </div>
      </div>

      {/* Signature drawing Modal */}
      {showModal && (typeof document !== 'undefined' ? createPortal(
        <div className="fixed inset-0 z-[240] bg-slate-900/80 backdrop-blur-md flex items-center justify-center p-2 sm:p-4 pt-[max(0.5rem,env(safe-area-inset-top))] pb-[max(0.5rem,env(safe-area-inset-bottom))] overflow-hidden">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-lg w-full max-h-[calc(100dvh-1rem)] sm:max-h-[calc(100dvh-2rem)] flex flex-col overflow-hidden scale-in duration-200 shadow-2xl border border-slate-100 dark:border-slate-800">
            <header className="flex justify-between items-center gap-2 px-4 py-2 sm:py-2.5 border-b border-slate-100 dark:border-slate-800 bg-white dark:bg-slate-900 shrink-0">
              <div className="min-w-0 pr-2">
                <h4 className="text-sm font-black text-slate-900 dark:text-slate-100 uppercase tracking-tight flex items-center gap-2">
                  <Sparkles className="w-4 h-4 sm:w-5 sm:h-5 text-blue-500 shrink-0" />
                  <span className="truncate">Ký xác nhận ({showModal === 'SIGN1' ? 'L1 - Tổ Trưởng' : 'L2 - Trưởng Phòng'})</span>
                </h4>
                <p className="text-[9px] text-slate-400 dark:text-slate-500 uppercase tracking-wider mt-0.5 truncate">Xác nhận bằng chữ ký thực để ghi nhận bảo mật</p>
              </div>
              <button 
                type="button"
                onClick={() => setShowModal(false)}
                aria-label="Đóng"
                className="min-w-[44px] min-h-[44px] sm:min-w-[32px] sm:min-h-[32px] -my-1.5 sm:-my-0.5 -mr-1.5 flex items-center justify-center hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl shrink-0 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </header>

            <div className="flex-1 min-h-0 overflow-y-auto no-scrollbar p-3.5 sm:p-5 space-y-3.5">
              {modalError && (
                <div className="p-3 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 rounded-xl text-xs text-red-600 dark:text-red-400 font-semibold space-y-2.5">
                  <div className="flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{modalError}</span>
                  </div>
                  {modalConflict && (
                    <div className="pl-6">
                      <button
                        type="button"
                        onClick={() => handleReloadLatestForConflict('SIGN')}
                        disabled={isSyncingVersion || isProcessing}
                        className="min-h-[44px] sm:min-h-[36px] px-3.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-red-300 dark:border-red-800 text-red-700 dark:text-red-300 text-xs font-bold hover:bg-red-100/70 dark:hover:bg-red-900/40 inline-flex items-center gap-1.5 transition-colors disabled:opacity-50 cursor-pointer"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${isSyncingVersion ? 'animate-spin' : ''}`} />
                        <span>Tải bản mới để ký tiếp</span>
                      </button>
                    </div>
                  )}
                </div>
              )}

              {syncNotice && !modalError && (
                <div className="p-3 bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900/50 rounded-xl text-xs text-emerald-700 dark:text-emerald-300 font-semibold flex items-start gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{syncNotice}</span>
                </div>
              )}

              {showModal === 'SIGN2' && openNcrInfo.count > 0 && (
                <div className="p-3 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-xl text-xs text-amber-800 dark:text-amber-200 font-semibold flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                  <span>
                    Phiếu vẫn còn <span className="font-mono tabular-nums font-bold">{openNcrInfo.count}</span> NCR chưa đóng. Bạn vẫn có thể ký phê duyệt nếu đã kiểm tra điều kiện chấp nhận.
                  </span>
                </div>
              )}

              {requiresBypassReason && (
                <div className="p-3 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-xl space-y-2">
                  <div className="flex items-start gap-2 text-xs text-amber-800 dark:text-amber-200 font-semibold">
                    <FastForward className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                    <span>Duyệt vượt cấp L2 (Tổ trưởng L1 chưa ký). Vui lòng nhập lý do bắt buộc để lưu vào Audit Trail.</span>
                  </div>
                  <label className="text-[10px] font-black text-amber-800 dark:text-amber-200 uppercase tracking-wider block">
                    Lý do duyệt vượt cấp (L1 chưa ký) *
                  </label>
                  <textarea
                    value={bypassReason}
                    onChange={(e) => setBypassReason(e.target.value)}
                    rows={2}
                    placeholder="Ví dụ: Tổ trưởng L1 đi công tác hiện trường, Trưởng phòng kiểm tra trực tiếp và phê duyệt..."
                    className="w-full p-2.5 bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-700 rounded-lg text-sm text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-amber-400"
                  />
                </div>
              )}

              <div className="border border-slate-200 dark:border-slate-700 rounded-2xl overflow-hidden bg-slate-50 dark:bg-slate-950 p-2 shadow-inner">
                <SignaturePad
                  label="Chữ ký xác nhận"
                  value={signature}
                  onChange={setSignature}
                  uploadContext={{
                    entityId: inspection.id || 'new',
                    type: 'INSPECTION',
                    role: showModal === 'SIGN1' ? 'SIGNATURE_TEAMLEAD' : 'SIGNATURE_MANAGER',
                    ma_ct:
                      inspection.ma_ct ||
                      (inspection as any).projectCode ||
                      inspection.ma_nha_may ||
                      undefined,
                  }}
                />
              </div>

              {effectiveUser.signature_template && (
                <div>
                  <button
                    type="button"
                    onClick={() => setSignature(effectiveUser.signature_template || '')}
                    className="w-full min-h-[44px] sm:min-h-[38px] py-2 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 text-blue-600 dark:text-blue-400 rounded-xl text-[10px] font-black uppercase tracking-widest flex items-center justify-center gap-2 hover:bg-blue-100 transition-all active:scale-95"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    SỬ DỤNG CHỮ KÝ MẪU CỦA BẠN
                  </button>
                </div>
              )}
            </div>

            <footer className="flex flex-wrap justify-end gap-2 px-4 py-2 sm:py-2.5 border-t border-slate-100 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900 shrink-0">
              <button 
                type="button"
                onClick={() => setShowModal(false)}
                className="min-h-[44px] sm:min-h-[36px] px-4 py-2 sm:py-1.5 text-xs font-black text-slate-500 dark:text-slate-400 uppercase tracking-widest hover:text-red-500 transition-colors rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 whitespace-nowrap shrink-0"
              >
                Hủy bỏ
              </button>
              <button 
                type="button"
                onClick={handleSigningSubmit}
                disabled={!signature || isProcessing || (requiresBypassReason && !bypassReason.trim())}
                className="min-h-[44px] sm:min-h-[36px] px-5 py-2 sm:py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-black uppercase tracking-widest disabled:opacity-50 transition-all flex items-center gap-2 whitespace-nowrap shrink-0"
              >
                {isProcessing ? <RefreshCw className="w-4 h-4 animate-spin"/> : <ShieldCheck className="w-4 h-4"/>}
                <span>XÁC NHẬN CHỮ KÝ</span>
              </button>
            </footer>
          </div>
        </div>,
        document.body
      ) : null)}

      {showRejectModal && (typeof document !== 'undefined' ? createPortal(
        <div className="fixed inset-0 z-[240] bg-slate-900/80 backdrop-blur-md flex items-center justify-center p-2 sm:p-4 pt-[max(0.5rem,env(safe-area-inset-top))] pb-[max(0.5rem,env(safe-area-inset-bottom))] overflow-hidden">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-md w-full max-h-[calc(100dvh-1rem)] sm:max-h-[calc(100dvh-2rem)] flex flex-col overflow-hidden shadow-2xl border border-slate-200 dark:border-slate-700">
            <header className="flex justify-between items-center gap-2 px-4 py-2 sm:py-2.5 border-b border-slate-100 dark:border-slate-800 bg-white dark:bg-slate-900 shrink-0">
              <h4 className="text-sm font-black text-red-600 dark:text-red-400 uppercase tracking-tight flex items-center gap-2 truncate">
                <Ban className="w-4 h-4 sm:w-5 sm:h-5 shrink-0" /> Trả lại / Từ chối hồ sơ
              </h4>
              <button
                type="button"
                onClick={() => setShowRejectModal(false)}
                aria-label="Đóng"
                className="min-w-[44px] min-h-[44px] sm:min-w-[32px] sm:min-h-[32px] -my-1.5 sm:-my-0.5 -mr-1.5 flex items-center justify-center rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 shrink-0 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </header>
            <div className="space-y-3 p-3.5 sm:p-5 flex-1 min-h-0 overflow-y-auto">
              {rejectError && (
                <div className="p-3 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 rounded-xl text-xs text-red-600 dark:text-red-400 font-semibold space-y-2.5">
                  <div className="flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{rejectError}</span>
                  </div>
                  {rejectConflict && (
                    <div className="pl-6">
                      <button
                        type="button"
                        onClick={() => handleReloadLatestForConflict('REJECT')}
                        disabled={isSyncingVersion || isProcessing}
                        className="min-h-[44px] sm:min-h-[36px] px-3.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-red-300 dark:border-red-800 text-red-700 dark:text-red-300 text-xs font-bold hover:bg-red-100/70 dark:hover:bg-red-900/40 inline-flex items-center gap-1.5 transition-colors disabled:opacity-50 cursor-pointer"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${isSyncingVersion ? 'animate-spin' : ''}`} />
                        <span>Tải bản mới nhất</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
              {syncNotice && !rejectError && (
                <div className="p-3 bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900/50 rounded-xl text-xs text-emerald-700 dark:text-emerald-300 font-semibold flex items-start gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{syncNotice}</span>
                </div>
              )}
              {canReturnToVerified && (
                <div className="space-y-2">
                  <label className="text-[10px] font-black text-slate-500 uppercase tracking-widest block">
                    Trạng thái trả về *
                  </label>
                  <div className="grid grid-cols-1 gap-2">
                    <button
                      type="button"
                      onClick={() => setRejectTargetStatus('REJECTED')}
                      className={`min-h-[44px] w-full text-left p-2.5 rounded-xl border transition-all flex items-start gap-2.5 cursor-pointer ${
                        rejectTargetStatus === 'REJECTED'
                          ? 'bg-red-50 dark:bg-red-950/30 border-red-400 dark:border-red-700 ring-1 ring-red-300 dark:ring-red-800'
                          : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                      }`}
                    >
                      <span
                        className={`mt-0.5 w-4 h-4 rounded-full border-2 flex items-center justify-center shrink-0 ${
                          rejectTargetStatus === 'REJECTED' ? 'border-red-600' : 'border-slate-400'
                        }`}
                      >
                        {rejectTargetStatus === 'REJECTED' && <span className="w-2 h-2 rounded-full bg-red-600" />}
                      </span>
                      <div className="min-w-0">
                        <div className="text-xs font-black text-red-700 dark:text-red-300 uppercase">
                          Từ chối về REJECTED (Gỡ cả L1 &amp; L2)
                        </div>
                        <p className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                          Trả lại QC chỉnh sửa và gửi duyệt lại từ đầu.
                        </p>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setRejectTargetStatus('VERIFIED')}
                      className={`min-h-[44px] w-full text-left p-2.5 rounded-xl border transition-all flex items-start gap-2.5 cursor-pointer ${
                        rejectTargetStatus === 'VERIFIED'
                          ? 'bg-cyan-50 dark:bg-cyan-950/30 border-cyan-500 dark:border-cyan-700 ring-1 ring-cyan-300 dark:ring-cyan-800'
                          : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                      }`}
                    >
                      <span
                        className={`mt-0.5 w-4 h-4 rounded-full border-2 flex items-center justify-center shrink-0 ${
                          rejectTargetStatus === 'VERIFIED' ? 'border-cyan-600' : 'border-slate-400'
                        }`}
                      >
                        {rejectTargetStatus === 'VERIFIED' && <span className="w-2 h-2 rounded-full bg-cyan-600" />}
                      </span>
                      <div className="min-w-0">
                        <div className="text-xs font-black text-cyan-700 dark:text-cyan-300 uppercase">
                          Trả về VERIFIED (Giữ L1, chỉ gỡ L2)
                        </div>
                        <p className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                          Giữ xác nhận Tổ trưởng L1, gỡ phê duyệt L2 để duyệt lại cấp L2.
                        </p>
                      </div>
                    </button>
                  </div>
                </div>
              )}
              <label className="text-[10px] font-black text-slate-500 uppercase tracking-widest block">
                {rejectTargetStatus === 'VERIFIED' ? 'Lý do trả về VERIFIED *' : 'Lý do từ chối *'}
              </label>
              <textarea
                value={rejectReason}
                onChange={e => setRejectReason(e.target.value)}
                rows={4}
                placeholder={
                  rejectTargetStatus === 'VERIFIED'
                    ? 'Nhập lý do trả phiếu về trạng thái VERIFIED để duyệt lại L2...'
                    : 'Nhập lý do yêu cầu chỉnh sửa / từ chối hồ sơ...'
                }
                className="w-full p-3 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-sm font-medium outline-none focus:ring-2 ring-red-200"
              />
            </div>
            <footer className="flex justify-end gap-2 px-4 py-2 sm:py-2.5 border-t border-slate-100 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900 shrink-0">
              <button
                type="button"
                onClick={() => setShowRejectModal(false)}
                className="min-h-[44px] sm:min-h-[36px] px-4 py-2 sm:py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-bold uppercase text-slate-600 dark:text-slate-300 whitespace-nowrap shrink-0"
              >
                Hủy
              </button>
              <button
                type="button"
                onClick={submitReject}
                disabled={isProcessing}
                className={`min-h-[44px] sm:min-h-[36px] px-5 py-2 sm:py-1.5 rounded-xl text-white text-xs font-black uppercase tracking-wider flex items-center gap-2 whitespace-nowrap shrink-0 ${
                  rejectTargetStatus === 'VERIFIED'
                    ? 'bg-cyan-600 hover:bg-cyan-700'
                    : 'bg-red-600 hover:bg-red-700'
                }`}
              >
                <Ban className="w-4 h-4" />
                <span>{rejectTargetStatus === 'VERIFIED' ? 'Xác nhận trả về VERIFIED' : 'Xác nhận từ chối'}</span>
              </button>
            </footer>
          </div>
        </div>,
        document.body
      ) : null)}

      <ConfirmDialog
        open={showLockConfirm}
        variant="warning"
        title="Khóa hồ sơ ISO (LOCKED)?"
        message={
          openNcrInfo.count > 0
            ? `Lưu ý: Phiếu vẫn còn ${openNcrInfo.count} NCR chưa đóng. Sau khi khóa, hồ sơ sẽ đóng băng vĩnh viễn và không thể chỉnh sửa. Bạn có chắc chắn muốn tiếp tục?`
            : 'Sau khi khóa, hồ sơ sẽ đóng băng vĩnh viễn và không thể chỉnh sửa. Bạn có chắc chắn muốn tiếp tục?'
        }
        confirmLabel="Khóa hồ sơ"
        onConfirm={confirmLockFinal}
        onCancel={() => setShowLockConfirm(false)}
      />

      {renderAuditTrail()}
    </section>
  );
};
