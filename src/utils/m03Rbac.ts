export interface M03UserLike {
  id?: string | null;
  username?: string | null;
  name?: string | null;
  role?: string | null;
  roleUpper?: string | null;
  position?: string | null;
  to_qc?: string | null;
  toQC?: string | null;
  phong_ban?: string | null;
  phongBan?: string | null;
  bo_phan?: string | null;
  boPhan?: string | null;
  la_to_truong?: boolean | null;
  allowedModules?: string[] | null;
  allowed_modules?: string[] | null;
  userPermissions?: any[] | string | null;
  user_permissions?: any[] | string | null;
  permissions?: any[] | string | null;
  rolePermissions?: any[] | string | null;
  [key: string]: any;
}

export interface M03BookingLike {
  id?: string | null;
  bookingCode?: string | null;
  requesterId?: string | null;
  requesterName?: string | null;
  assignedQcId?: string | null;
  assignedQcName?: string | null;
  status?: string | null;
  sqcType?: string | null;
  [key: string]: any;
}

export interface M03Capabilities {
  canView: boolean;
  canViewAll: boolean;
  canCreate: boolean;
  canEditOwn: boolean;
  canEditAll: boolean;
  canDeleteOwn: boolean;
  canDeleteAll: boolean;
  canAssignQc: boolean;
  canReconcile: boolean;
  canExport: boolean;
  canImport: boolean;
  canInspectAny: boolean;
  canInspectAssigned: boolean;
  canViewInspections: boolean;
  isManagerial: boolean;
}

function parseArrayField<T = any>(raw: any): T[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function normalizeUpper(val: any): string {
  return String(val || '').toUpperCase().trim();
}

export function hasQcProfileMarker(user: M03UserLike | null | undefined): boolean {
  if (!user) return false;
  const toQc = String(user.to_qc ?? user.toQC ?? '').trim();
  if (toQc) return true;
  const orgText = [
    user.position,
    user.phong_ban ?? user.phongBan,
    user.bo_phan ?? user.boPhan,
  ]
    .map((v) => String(v || '').toLowerCase())
    .join(' ');
  return (
    orgText.includes('qc') ||
    orgText.includes('qa') ||
    orgText.includes('chất lượng') ||
    orgText.includes('chat luong')
  );
}

export function extractUserPermissionsList(
  user: M03UserLike | null | undefined,
  rolesList: any[] = []
): any[] {
  if (!user) return [];
  const raw = user.userPermissions ?? user.user_permissions ?? user.permissions;
  const userPerms = parseArrayField(raw);
  const explicitModules = new Set(
    userPerms
      .map((p: any) => normalizeUpper(p?.moduleId))
      .filter(Boolean)
  );
  const combined: any[] = [...userPerms];

  const appendNonOverridden = (sourcePerms: any[]) => {
    for (const rp of sourcePerms) {
      const rpMod = normalizeUpper(rp?.moduleId);
      if (!rpMod) continue;
      if (explicitModules.size === 0 || !explicitModules.has(rpMod)) {
        combined.push(rp);
      }
    }
  };

  // Server-injected merged role + position permissions from getAuthenticatedUserContext
  const serverRolePerms = parseArrayField(user.rolePermissions);
  if (serverRolePerms.length > 0) {
    appendNonOverridden(serverRolePerms);
  }

  // Client-side rolesList resolution (role + position)
  const roleUpper = normalizeUpper(user.role || user.roleUpper);
  const posUpper = normalizeUpper(user.position);
  if (Array.isArray(rolesList) && rolesList.length > 0) {
    if (roleUpper) {
      const roleObj = rolesList.find(
        (r: any) =>
          r &&
          typeof r === 'object' &&
          !r.isPosition &&
          (normalizeUpper(r.id) === roleUpper || normalizeUpper(r.name) === roleUpper)
      );
      if (roleObj) {
        appendNonOverridden(parseArrayField(roleObj.permissions));
      }
    }
    if (posUpper) {
      const posObj = rolesList.find(
        (r: any) =>
          r &&
          typeof r === 'object' &&
          Boolean(r.isPosition) &&
          (normalizeUpper(r.id) === posUpper || normalizeUpper(r.name) === posUpper)
      );
      if (posObj) {
        appendNonOverridden(parseArrayField(posObj.permissions));
      }
    }
  }

  return combined;
}

export function extractAllowedModules(
  user: M03UserLike | null | undefined,
  rolesList: any[] = []
): string[] {
  if (!user) return [];
  const merged = new Set<string>(
    parseArrayField<string>(user.allowedModules ?? user.allowed_modules)
      .map((m) => normalizeUpper(m))
      .filter(Boolean)
  );

  const roleUpper = normalizeUpper(user.role || user.roleUpper);
  const posUpper = normalizeUpper(user.position);
  if (Array.isArray(rolesList) && rolesList.length > 0) {
    if (roleUpper) {
      const roleObj = rolesList.find(
        (r: any) =>
          r &&
          typeof r === 'object' &&
          !r.isPosition &&
          (normalizeUpper(r.id) === roleUpper || normalizeUpper(r.name) === roleUpper)
      );
      if (roleObj) {
        parseArrayField<string>(roleObj.allowedModules).forEach((m) => {
          const norm = normalizeUpper(m);
          if (norm) merged.add(norm);
        });
      }
    }
    if (posUpper) {
      const posObj = rolesList.find(
        (r: any) =>
          r &&
          typeof r === 'object' &&
          Boolean(r.isPosition) &&
          (normalizeUpper(r.id) === posUpper || normalizeUpper(r.name) === posUpper)
      );
      if (posObj) {
        parseArrayField<string>(posObj.allowedModules).forEach((m) => {
          const norm = normalizeUpper(m);
          if (norm) merged.add(norm);
        });
      }
    }
  }

  return Array.from(merged);
}

export function actionMatchesGrant(grantedActions: string[], requestedAction: string): boolean {
  const req = String(requestedAction || 'VIEW').toUpperCase().trim();
  const set = new Set(grantedActions.map((a) => String(a || '').toUpperCase().trim()));
  if (set.has(req)) return true;
  if (req === 'VIEW' && set.has('VIEW_ALL')) return true;
  if (req === 'EDIT' && (set.has('EDIT_OWN') || set.has('EDIT_ALL'))) return true;
  if (req === 'EDIT_OWN' && (set.has('EDIT_ALL') || set.has('EDIT'))) return true;
  if (req === 'DELETE' && (set.has('DELETE_OWN') || set.has('DELETE_ALL'))) return true;
  if (req === 'DELETE_OWN' && (set.has('DELETE_ALL') || set.has('DELETE'))) return true;
  return false;
}

export function checkModuleActionPermission(
  user: M03UserLike | null | undefined,
  rolesList: any[] = [],
  moduleId: string,
  action: string = 'VIEW'
): boolean {
  if (!user) return false;
  const roleUpper = String(user.role || user.roleUpper || '').toUpperCase().trim();
  if (roleUpper === 'ADMIN') return true;

  const perms = extractUserPermissionsList(user, rolesList);
  const act = String(action || 'VIEW').toUpperCase().trim();
  const mod = String(moduleId || '').toUpperCase().trim();

  const sysAdmin = perms.find((p) => String(p?.moduleId || '').toUpperCase() === 'SYSTEM_ADMIN');
  if (sysAdmin && Array.isArray(sysAdmin.actions) && actionMatchesGrant(sysAdmin.actions, act)) {
    return true;
  }

  const matched = perms.filter((p) => String(p?.moduleId || '').toUpperCase() === mod);
  if (matched.length > 0) {
    return matched.some((p) => Array.isArray(p?.actions) && actionMatchesGrant(p.actions, act));
  }

  const allowedModules = extractAllowedModules(user, rolesList);
  if (allowedModules.includes(mod)) {
    if (act === 'VIEW' || act === 'CREATE' || act === 'EDIT' || act === 'EDIT_OWN') {
      return true;
    }
    const isLeadOrManager =
      Boolean(user.la_to_truong) ||
      roleUpper === 'MANAGER' ||
      roleUpper === 'QA' ||
      roleUpper === 'QC_LEAD';
    if (isLeadOrManager && act === 'SIGN1') return true;
    if ((roleUpper === 'MANAGER' || roleUpper === 'QA') && act === 'SIGN2') {
      return true;
    }
  }

  return false;
}

export function mapSqcTypeToModuleId(sqcType?: string | null): string {
  const t = String(sqcType || 'SQC_BTP').toUpperCase().trim();
  if (t === 'SQC_VT' || t === 'SQC_MAT') return 'SQC_MAT';
  if (t === 'SQC_TP') return 'SQC_TP';
  return 'SQC_BTP';
}

export function isBookingOwner(
  user: M03UserLike | null | undefined,
  booking: M03BookingLike | null | undefined
): boolean {
  if (!user || !booking) return false;
  const userId = String(user.id || '').trim();
  const reqId = String(booking.requesterId || '').trim();
  if (userId && reqId && userId === reqId) return true;

  const userNameNorm = String(user.name || '').trim().toLowerCase();
  const usernameNorm = String(user.username || '').trim().toLowerCase();
  const reqNameNorm = String(booking.requesterName || '').trim().toLowerCase();
  if (!reqNameNorm) return false;
  return Boolean(
    (userNameNorm && reqNameNorm === userNameNorm) ||
      (usernameNorm && reqNameNorm === usernameNorm)
  );
}

export function isAssignedQcForBooking(
  user: M03UserLike | null | undefined,
  booking: M03BookingLike | null | undefined
): boolean {
  if (!user || !booking) return false;
  const userId = String(user.id || '').trim();
  const qcId = String(booking.assignedQcId || '').trim();
  if (userId && qcId && userId === qcId) return true;

  const userNameNorm = String(user.name || '').trim().toLowerCase();
  const usernameNorm = String(user.username || '').trim().toLowerCase();
  const qcNameNorm = String(booking.assignedQcName || '').trim().toLowerCase();
  if (!qcNameNorm) return false;
  return Boolean(
    (userNameNorm && qcNameNorm === userNameNorm) ||
      (usernameNorm && qcNameNorm === usernameNorm)
  );
}

export function getM03Capabilities(
  user: M03UserLike | null | undefined,
  rolesList: any[] = []
): M03Capabilities {
  const empty: M03Capabilities = {
    canView: false,
    canViewAll: false,
    canCreate: false,
    canEditOwn: false,
    canEditAll: false,
    canDeleteOwn: false,
    canDeleteAll: false,
    canAssignQc: false,
    canReconcile: false,
    canExport: false,
    canImport: false,
    canInspectAny: false,
    canInspectAssigned: false,
    canViewInspections: false,
    isManagerial: false,
  };
  if (!user) return empty;

  const roleUpper = String(user.role || user.roleUpper || '').toUpperCase().trim();
  if (roleUpper === 'GUEST') return empty;

  const isAdmin = roleUpper === 'ADMIN';
  const isManager = roleUpper === 'MANAGER';
  const isQa = roleUpper === 'QA';
  const isQcLead = roleUpper === 'QC_LEAD' || Boolean(user.la_to_truong);
  const isPurchasing = roleUpper === 'PURCHASING';
  const isVendor = roleUpper === 'VENDOR';
  const isManagerial = isAdmin || isManager || isQa || isQcLead;

  const hasAnySqcCreate =
    checkModuleActionPermission(user, rolesList, 'SQC_MAT', 'CREATE') ||
    checkModuleActionPermission(user, rolesList, 'SQC_VT', 'CREATE') ||
    checkModuleActionPermission(user, rolesList, 'SQC_BTP', 'CREATE') ||
    checkModuleActionPermission(user, rolesList, 'SQC_TP', 'CREATE') ||
    checkModuleActionPermission(user, rolesList, 'INSPECTIONS', 'CREATE') ||
    checkModuleActionPermission(user, rolesList, 'LIST', 'CREATE');

  // Support both explicit QC/QC_INSPECTOR roles and internal USER accounts acting as QC
  // (granted SQC create permissions or tagged under QC team/department).
  const isQcInspector =
    !isVendor &&
    (roleUpper === 'QC_INSPECTOR' ||
      roleUpper === 'QC' ||
      (!isPurchasing && (hasAnySqcCreate || hasQcProfileMarker(user))));
  const isQcPersonnel = isManagerial || isQcInspector;

  if (isAdmin) {
    return {
      canView: true,
      canViewAll: true,
      canCreate: true,
      canEditOwn: true,
      canEditAll: true,
      canDeleteOwn: true,
      canDeleteAll: true,
      canAssignQc: true,
      canReconcile: true,
      canExport: true,
      canImport: true,
      canInspectAny: true,
      canInspectAssigned: true,
      canViewInspections: true,
      isManagerial: true,
    };
  }

  const perms = extractUserPermissionsList(user, rolesList);
  const allowedModules = extractAllowedModules(user, rolesList);

  const sysAdmin = perms.find((p) => String(p?.moduleId || '').toUpperCase() === 'SYSTEM_ADMIN');
  const sysActions: string[] = Array.isArray(sysAdmin?.actions)
    ? sysAdmin.actions.map((a: any) => String(a || '').toUpperCase().trim())
    : [];
  const hasSysView = sysActions.includes('VIEW') || sysActions.includes('VIEW_ALL');
  const hasSysCreate = sysActions.includes('CREATE');
  const hasSysEditAll = sysActions.includes('EDIT_ALL');
  const hasSysDeleteAll = sysActions.includes('DELETE_ALL');

  const bookingMatrix = perms.filter(
    (p) => String(p?.moduleId || '').toUpperCase() === 'SUBCONTRACTOR_BOOKING'
  );
  const hasAllowedModule = allowedModules.includes('SUBCONTRACTOR_BOOKING');

  let canView = false;
  let canViewAll = false;
  let canCreate = false;
  let canEditOwn = false;
  let canEditAll = false;
  let canDeleteOwn = false;
  let canDeleteAll = false;
  let canExport = false;
  let canImport = false;
  let hasSignPerm = false;

  if (bookingMatrix.length > 0) {
    const actions = new Set<string>();
    bookingMatrix.forEach((p) => {
      if (Array.isArray(p?.actions)) {
        p.actions.forEach((a: any) => actions.add(String(a || '').toUpperCase().trim()));
      }
    });

    hasSignPerm = actions.has('SIGN1') || actions.has('SIGN2');
    canViewAll =
      hasSysView ||
      actions.has('VIEW_ALL') ||
      actions.has('EDIT_ALL') ||
      actions.has('DELETE_ALL');
    canView = hasSysView || canViewAll || actions.has('VIEW');
    canCreate = canView && (hasSysCreate || actions.has('CREATE'));
    canEditAll = canView && (hasSysEditAll || actions.has('EDIT_ALL'));
    canEditOwn =
      canView &&
      (canEditAll || actions.has('EDIT_OWN') || actions.has('EDIT'));
    canDeleteAll = canView && (hasSysDeleteAll || actions.has('DELETE_ALL'));
    canDeleteOwn =
      canView &&
      (canDeleteAll || actions.has('DELETE_OWN') || actions.has('DELETE'));
    canExport = canView && actions.has('EXPORT');
    canImport = canView && actions.has('IMPORT');
  } else if (hasAllowedModule || hasSysView) {
    canView = true;
    canViewAll = isManagerial || isQcInspector || isPurchasing || hasSysView;
    canCreate =
      hasSysCreate || isManager || isQa || isQcLead || isPurchasing || isVendor;
    canEditAll = hasSysEditAll || isManager || isQa || isQcLead;
    canEditOwn =
      canEditAll || isPurchasing || isVendor;
    canDeleteAll = hasSysDeleteAll;
    canDeleteOwn =
      canDeleteAll || isManager || isQa || isQcLead || isPurchasing;
    canExport = isManager || isQa || isQcLead || isPurchasing;
    canImport = isManager || isQa;
  }

  // Confirmed Decision 2: QC Assignment, Return for Supplement & Reconcile belong to SIGN1/SIGN2 OR ADMIN/MANAGER/QA/QC_LEAD (la_to_truong)
  const canAssignQc = (canView && hasSignPerm) || (canView && isManagerial);
  const canReconcile = canAssignQc;

  const canInspectAny = canView && isManagerial && (hasAnySqcCreate || isManager || isQa || isQcLead);
  // Allow internal staff (including role USER with M03 view) to trigger assignment reminders
  // and execute assigned SQC inspections; per-booking checks verify exact assignment match.
  const canInspectAssigned = canView && !isVendor && (isQcPersonnel || hasAnySqcCreate || !isPurchasing);

  const canViewInspections =
    checkModuleActionPermission(user, rolesList, 'LIST', 'VIEW') ||
    checkModuleActionPermission(user, rolesList, 'INSPECTIONS', 'VIEW') ||
    checkModuleActionPermission(user, rolesList, 'SQC_MAT', 'VIEW') ||
    checkModuleActionPermission(user, rolesList, 'SQC_BTP', 'VIEW') ||
    checkModuleActionPermission(user, rolesList, 'SQC_TP', 'VIEW');

  return {
    canView,
    canViewAll,
    canCreate,
    canEditOwn,
    canEditAll,
    canDeleteOwn,
    canDeleteAll,
    canAssignQc,
    canReconcile,
    canExport,
    canImport,
    canInspectAny,
    canInspectAssigned,
    canViewInspections,
    isManagerial,
  };
}

export function canViewM03(
  user: M03UserLike | null | undefined,
  rolesList: any[] = []
): boolean {
  return getM03Capabilities(user, rolesList).canView;
}

export function canCreateM03(
  user: M03UserLike | null | undefined,
  rolesList: any[] = []
): boolean {
  return getM03Capabilities(user, rolesList).canCreate;
}

export function canReconcileM03(
  user: M03UserLike | null | undefined,
  rolesList: any[] = []
): boolean {
  return getM03Capabilities(user, rolesList).canReconcile;
}

export function canEditM03Booking(
  user: M03UserLike | null | undefined,
  booking: M03BookingLike | null | undefined,
  rolesList: any[] = []
): boolean {
  if (!user || !booking) return false;
  const st = String(booking.status || '').toUpperCase().trim();
  if (st === 'COMPLETED' || st === 'CANCELLED') return false;
  const caps = getM03Capabilities(user, rolesList);
  if (caps.canEditAll) return true;
  if (caps.canEditOwn && isBookingOwner(user, booking)) return true;
  return false;
}

export function canDeleteM03Booking(
  user: M03UserLike | null | undefined,
  booking: M03BookingLike | null | undefined,
  rolesList: any[] = []
): boolean {
  if (!user || !booking) return false;
  const st = String(booking.status || '').toUpperCase().trim();
  if (st === 'COMPLETED') return false;
  const caps = getM03Capabilities(user, rolesList);
  if (caps.canDeleteAll) return true;
  if (caps.canDeleteOwn && isBookingOwner(user, booking)) return true;
  return false;
}

export function canAssignM03Booking(
  user: M03UserLike | null | undefined,
  booking: M03BookingLike | null | undefined,
  rolesList: any[] = []
): boolean {
  if (!user || !booking) return false;
  const st = String(booking.status || '').toUpperCase().trim();
  if (st === 'COMPLETED' || st === 'CANCELLED') return false;
  return getM03Capabilities(user, rolesList).canAssignQc;
}

export function canManualOverrideM03Booking(
  user: M03UserLike | null | undefined,
  booking: M03BookingLike | null | undefined,
  rolesList: any[] = []
): boolean {
  if (!user || !booking) return false;
  const st = String(booking.status || '').toUpperCase().trim();
  if (st === 'COMPLETED' || st === 'CANCELLED') return false;
  return getM03Capabilities(user, rolesList).canAssignQc;
}

export function canInspectM03Booking(
  user: M03UserLike | null | undefined,
  booking: M03BookingLike | null | undefined,
  rolesList: any[] = []
): boolean {
  if (!user || !booking) return false;
  const st = String(booking.status || '').toUpperCase().trim();
  if (st === 'COMPLETED' || st === 'CANCELLED') return false;

  const roleUpper = String(user.role || user.roleUpper || '').toUpperCase().trim();
  if (roleUpper === 'GUEST' || roleUpper === 'VENDOR') return false;
  if (roleUpper === 'ADMIN') return true;

  const caps = getM03Capabilities(user, rolesList);
  if (!caps.canView) return false;

  const mappedModule = mapSqcTypeToModuleId(booking.sqcType);
  const rawSqc = String(booking.sqcType || 'SQC_BTP').toUpperCase().trim();
  const hasSpecificSqcCreate =
    checkModuleActionPermission(user, rolesList, mappedModule, 'CREATE') ||
    (rawSqc !== mappedModule && checkModuleActionPermission(user, rolesList, rawSqc, 'CREATE')) ||
    checkModuleActionPermission(user, rolesList, 'INSPECTIONS', 'CREATE') ||
    checkModuleActionPermission(user, rolesList, 'LIST', 'CREATE');

  const hasAnySqcCreate =
    hasSpecificSqcCreate ||
    checkModuleActionPermission(user, rolesList, 'SQC_MAT', 'CREATE') ||
    checkModuleActionPermission(user, rolesList, 'SQC_VT', 'CREATE') ||
    checkModuleActionPermission(user, rolesList, 'SQC_BTP', 'CREATE') ||
    checkModuleActionPermission(user, rolesList, 'SQC_TP', 'CREATE');

  if (
    caps.isManagerial &&
    (hasAnySqcCreate ||
      roleUpper === 'MANAGER' ||
      roleUpper === 'QA' ||
      roleUpper === 'QC_LEAD' ||
      Boolean(user.la_to_truong))
  ) {
    return true;
  }

  const hasAssignedQc = Boolean(
    String(booking.assignedQcId || '').trim() || String(booking.assignedQcName || '').trim()
  );
  if (hasAssignedQc) {
    // Confirmed Decision 1 & 2:
    // Any internal user explicitly assigned to this booking (including role USER
    // or QC missing explicit SQC_TP permission on Thành phẩm bookings) sees Nghiệm Thu
    // and can perform the inspection, while unassigned colleagues cannot.
    return isAssignedQcForBooking(user, booking);
  }

  // Unassigned bookings: allow internal staff with matching SQC create permissions
  // (including role USER with SQC perms), or QC-profile personnel with any SQC create perm.
  const isPurchasing = roleUpper === 'PURCHASING';
  if (isPurchasing && !hasSpecificSqcCreate) {
    return false;
  }
  if (hasSpecificSqcCreate) {
    return true;
  }
  if (
    (roleUpper === 'QC_INSPECTOR' || roleUpper === 'QC' || hasQcProfileMarker(user)) &&
    hasAnySqcCreate
  ) {
    return true;
  }
  return false;
}

export function canViewM03RelatedSqc(
  user: M03UserLike | null | undefined,
  reportType?: string | null,
  rolesList: any[] = []
): boolean {
  if (!user) return false;
  const roleUpper = String(user.role || user.roleUpper || '').toUpperCase().trim();
  if (roleUpper === 'ADMIN') return true;
  if (roleUpper === 'GUEST' || roleUpper === 'VENDOR') return false;
  const sqcModule = mapSqcTypeToModuleId(reportType);
  const directMatch =
    checkModuleActionPermission(user, rolesList, 'LIST', 'VIEW') ||
    checkModuleActionPermission(user, rolesList, 'INSPECTIONS', 'VIEW') ||
    checkModuleActionPermission(user, rolesList, sqcModule, 'VIEW') ||
    (reportType ? checkModuleActionPermission(user, rolesList, String(reportType).toUpperCase(), 'VIEW') : false);
  if (directMatch) return true;

  // If the user has M03 view and any SQC inspect/view rights, allow opening linked SQC reports
  // (e.g. SQC_TP inspected cross-type by a QC with SQC_BTP/SQC_MAT permissions).
  const isSqcReport = !reportType || String(reportType).toUpperCase().trim().startsWith('SQC');
  if (isSqcReport && canViewM03(user, rolesList)) {
    return (
      checkModuleActionPermission(user, rolesList, 'SQC_MAT', 'VIEW') ||
      checkModuleActionPermission(user, rolesList, 'SQC_VT', 'VIEW') ||
      checkModuleActionPermission(user, rolesList, 'SQC_BTP', 'VIEW') ||
      checkModuleActionPermission(user, rolesList, 'SQC_TP', 'VIEW') ||
      checkModuleActionPermission(user, rolesList, 'SQC_MAT', 'CREATE') ||
      checkModuleActionPermission(user, rolesList, 'SQC_BTP', 'CREATE')
    );
  }
  return false;
}
