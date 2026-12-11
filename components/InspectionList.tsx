
import React, { useState, useMemo, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useInspectionContext } from '../src/context/InspectionContext';
import { Inspection, InspectionStatus, CheckStatus, Workshop, ModuleId, User, hasPermission, ApprovalStageFilter } from '../types';
import {
  exportInspections,
  deleteInspection,
  importInspectionsFile,
  fetchInspectionById,
  fetchInspectionsDates,
  fetchInspectionsProjects,
  fetchInspections,
  fetchInspectionsFilterOptions,
  InspectionFilterOptionsResponse,
} from '../services/apiService';
import { encodeFilterArrayParam } from '../src/utils/filterParams';
import { ProxyImage } from '../src/components/ProxyImage';
import { getProxyImageUrl } from '../src/utils';
import { formatDisplayDate, getGmt7DayBounds, getGmt7MonthBounds, getImplementationDate } from '../lib/utils';
import { isSqcAatnFactoryMode, resolveSqcAatnWorkshopLabel } from '../src/utils/sqcLocation';
import { DateRangePicker } from './DateRangePicker';
import { SearchableSelect } from './SearchableSelect';
import { Combobox, ConfirmDialog } from '../src/components/qms';
import { 
  Search, RefreshCw, FolderOpen, Clock, Upload,
  Loader2, X, ChevronDown, ChevronRight, ChevronLeft, Maximize2,
  Filter, Building2, SlidersHorizontal,
  PackageCheck, Package, Factory, Truck, Box, ShieldCheck, MapPin,
  Calendar, RotateCcw, CheckCircle2, AlertOctagon, UserCheck, LayoutGrid, CheckSquare,
  ClipboardList, AlertTriangle, Info, User as UserIcon, CheckCircle, Image as ImageIcon,
  CalendarDays, ArrowRight, Check, FileText, Download, Trash2, Edit, Eye, FileSpreadsheet
} from 'lucide-react';

import { LinkedBookingsBadgeBar } from './LinkedBookingsBadgeBar';
import { TraceabilityPanel } from './TraceabilityPanel';

interface InspectionListProps {                
  inspections?: Inspection[];
  isLoading?: boolean;
  onSelect: (id: string) => void;
  workshops?: Workshop[];
  users?: User[];
  onRefresh?: (filters?: any) => void;
  onSearch?: (term: string) => void;
  onFilterChange?: (filters: any) => void;
  total?: number;
  page?: number;
  onPageChange?: (page: number) => void;
  user: User;
}

// MODULE_CONFIG stays here because it's used for styling icons
const MODULE_CONFIG: Record<string, { label: string; color: string; bg: string; icon: any }> = {
    'IQC': { label: 'IQC', color: 'text-blue-600 dark:text-blue-400', bg: 'bg-blue-50 dark:bg-slate-800/80', icon: PackageCheck },
    'PQC': { label: 'PQC', color: 'text-purple-600', bg: 'bg-purple-50', icon: Factory },
    'SQC_MAT': { label: 'SQC-VT', color: 'text-teal-600', bg: 'bg-teal-50', icon: Truck },
    'SQC_VT': { label: 'SQC-VT', color: 'text-teal-600', bg: 'bg-teal-50', icon: Truck },
    'SQC_BTP': { label: 'SQC-BTP', color: 'text-emerald-600', bg: 'bg-emerald-50', icon: Box },
    'SQC_TP': { label: 'SQC-TP', color: 'text-teal-600', bg: 'bg-teal-50', icon: Package },
    'FQC': { label: 'FQC', color: 'text-indigo-600', bg: 'bg-indigo-50', icon: ShieldCheck },
    'SITE': { label: 'SITE', color: 'text-amber-600', bg: 'bg-amber-50', icon: MapPin },
    'SPR': { label: 'SPR', color: 'text-slate-600 dark:text-slate-400 dark:text-slate-500', bg: 'bg-slate-50 dark:bg-slate-800/50', icon: Filter },
    'STEP': { label: 'STEP', color: 'text-rose-600', bg: 'bg-rose-50', icon: SlidersHorizontal },
    'FSR': { label: 'FSR', color: 'text-orange-600', bg: 'bg-orange-50', icon: FolderOpen }
};

// Removed local SearchableSelect
// [Update - Danh Sách Phiếu] - [v3.1.0] - Khôi phục luồng chọn tuần tự 4 cột (Ngày tháng -> Dự án -> Hạng mục -> Chi tiết) & nút Tất cả chủ động
export const InspectionList: React.FC<InspectionListProps> = ({ 
  inspections: propsInspections, isLoading: propsIsLoading, onSelect, workshops = [], users = [], onRefresh, onSearch, onFilterChange, total = 0, page = 1, onPageChange, user
}) => {
  const {
    inspections: contextInspections,
    isInspectionsLoading: contextIsLoading,
    isDatesLoading,
    isProjectsLoading,
    datesError,
    projectsError,
    loadInspections,
    loadDates,
    loadProjects,
    dates,
    projects,
    setProjects,
  } = useInspectionContext();
  const inspections = propsInspections || contextInspections || [];
  const isInspectionsLoading = propsIsLoading !== undefined ? propsIsLoading : contextIsLoading;
  
  const getWarningConfig = (item: any) => {
    let val = item.createdAt || item.created_at || item.date;
    if (!val) return null;
    
    if (typeof val === 'string' && /^\d+$/.test(val)) {
        val = Number(val);
    }
    
    let createdTime = Date.now();
    if (typeof val === 'number') {
        createdTime = val < 1e12 ? val * 1000 : val;
    } else {
        const parsed = Date.parse(val);
        if (!isNaN(parsed)) {
            createdTime = parsed;
        } else if (typeof val === 'string' && val.includes('/')) {
            const parts = val.split('/');
            if (parts.length === 3) {
                const [d, m, y] = parts;
                const parsedGmt7 = new Date(`${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}T00:00:00+07:00`).getTime();
                if (!isNaN(parsedGmt7)) {
                    createdTime = parsedGmt7;
                }
            }
        }
    }
    
    const elapsedHours = (Date.now() - createdTime) / (1000 * 60 * 60);
    const statusLower = String(item.status || '').toLowerCase();
    
    // 2. Cảnh báo Đỏ (Trễ hạn > 24h): đối với các phiếu sau mốc thời gian tạo 24h mà vẫn ở trạng thái pending/ verified
    if (elapsedHours >= 24 && (statusLower === 'pending' || statusLower === 'verified')) {
        return {
            type: 'red' as const,
            bg: 'bg-red-50/70 dark:bg-red-950/20',
            border: 'border-red-400 dark:border-red-900/50 hover:border-red-500',
            text: 'text-red-700 dark:text-red-400',
            badgeBg: 'bg-red-100 dark:bg-red-900/30 border border-red-200 dark:border-red-900/40',
            badgeText: 'text-red-700 dark:text-red-400',
            label: 'Trễ hạn duyệt > 24h',
            accent: 'before:bg-red-600'
        };
    } 
    // 1. Cảnh báo Vàng (Trễ hạn > 12h): đối với các phiếu sau mốc thời gian tạo 12h mà vẫn ở trạng thái pending
    else if (elapsedHours >= 12 && statusLower === 'pending') {
        return {
            type: 'yellow' as const,
            bg: 'bg-amber-50/70 dark:bg-amber-950/20',
            border: 'border-amber-400 dark:border-amber-900/50 hover:border-amber-500',
            text: 'text-amber-700 dark:text-amber-400',
            badgeBg: 'bg-amber-100 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-900/40',
            badgeText: 'text-amber-700 dark:text-amber-400',
            label: 'Trễ hạn duyệt > 12h',
            accent: 'before:bg-amber-600'
        };
    }
    return null;
  };

  const [searchTerm, setSearchTerm] = useState('');
  const [searchInput, setSearchInput] = useState('');

  const handleCommitSearch = () => {
    if (searchInput !== searchTerm) {
      setSearchTerm(searchInput);
      if (onSearch) onSearch(searchInput);
    }
  };

  const handleClearSearch = () => {
    setSearchInput('');
    setSearchTerm('');
    if (onSearch) onSearch('');
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      handleCommitSearch();
    }
  };

  const [selectedMonthDesktop, setSelectedMonthDesktop] = useState<{year: number, month: number} | null>(null);
  const [selectedDateDesktop, setSelectedDateDesktop] = useState<string | null>(null);
  const [selectedProjectDesktop, setSelectedProjectDesktop] = useState<string | null>(null);
  const [selectedItemDesktop, setSelectedItemDesktop] = useState<any | null>(null);
  const [lightboxState, setLightboxState] = useState<{ images: string[]; index: number } | null>(null);
  
  const [mobileViewStep, setMobileViewStep] = useState<1 | 2 | 3>(1);

  const [colSizes, setColSizes] = useState([260, 260, 280, 500]);
  const desktopContainerRef = useRef<HTMLDivElement>(null);
  const [desktopContainerWidth, setDesktopContainerWidth] = useState(0);

  useEffect(() => {
    const el = desktopContainerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setDesktopContainerWidth(Math.floor(entry.contentRect.width));
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const effectiveColSizes = useMemo(() => {
    if (!desktopContainerWidth || desktopContainerWidth <= 0) return colSizes;
    const minCol4 = Math.min(420, Math.max(260, Math.floor(desktopContainerWidth * 0.34)));
    const budgetForCols123 = Math.max(420, desktopContainerWidth - minCol4);
    const sum123 = colSizes[0] + colSizes[1] + colSizes[2];
    if (sum123 <= budgetForCols123) {
      return [colSizes[0], colSizes[1], colSizes[2], Math.max(minCol4, desktopContainerWidth - sum123)];
    }
    const ratio = budgetForCols123 / sum123;
    const c0 = Math.max(140, Math.floor(colSizes[0] * ratio));
    const c1 = Math.max(140, Math.floor(colSizes[1] * ratio));
    const c2 = Math.max(140, budgetForCols123 - c0 - c1);
    const c3 = Math.max(260, desktopContainerWidth - c0 - c1 - c2);
    return [c0, c1, c2, c3];
  }, [colSizes, desktopContainerWidth]);

  const startDrag = (index: number) => (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const initialWidths = [...effectiveColSizes];
    const handleMouseMove = (moveEvent: MouseEvent) => {
      const delta = moveEvent.clientX - startX;
      setColSizes(prev => {
        const next = [...initialWidths];
        next[index] = Math.max(140, initialWidths[index] + delta);
        if (index < 2) {
          next[index + 1] = Math.max(140, initialWidths[index + 1] - delta);
        }
        return next;
      });
    };
    
    const handleMouseUp = () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
    
    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
  };

  const [expandedDates, setExpandedDates] = useState<Set<string>>(new Set());
  const [expandedYears, setExpandedYears] = useState<Set<string>>(new Set([new Date().getFullYear().toString()]));
  const [expandedMonths, setExpandedMonths] = useState<Set<string>>(new Set([`${new Date().getFullYear()}-${String(new Date().getMonth()+1).padStart(2, '0')}`]));
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(new Set());
  const [isFilterOpen, setIsFilterOpen] = useState(false);
  const [showExportMenu, setShowExportMenu] = useState(false);
  const exportMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setShowExportMenu(false);
      }
    };
    const handleKeyDownEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowExportMenu(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleKeyDownEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleKeyDownEsc);
    };
  }, []);

  const [activeDropdown, setActiveDropdown] = useState<string | null>(null);
  const [exportingFormat, setExportingFormat] = useState<'csv' | 'xlsx' | null>(null);
  const [exportElapsedMs, setExportElapsedMs] = useState(0);
  const [exportFeedback, setExportFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [isImporting, setIsImporting] = useState(false);

  useEffect(() => {
    if (!exportingFormat) return;
    const start = Date.now();
    setExportElapsedMs(0);
    const timer = window.setInterval(() => {
      setExportElapsedMs(Date.now() - start);
    }, 100);
    return () => window.clearInterval(timer);
  }, [exportingFormat]);

  useEffect(() => {
    if (!exportFeedback || exportFeedback.type !== 'success') return;
    const t = window.setTimeout(() => setExportFeedback(null), 6000);
    return () => window.clearTimeout(t);
  }, [exportFeedback]);
  const [lazyLoadedItems, setLazyLoadedItems] = useState<Inspection[]>([]);
  const [itemsTotalDesktop, setItemsTotalDesktop] = useState<number>(0);
  const [itemsError, setItemsError] = useState<string | null>(null);
  const [isItemsLoading, setIsItemsLoading] = useState(false);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);
  
  const handleSelectItemDesktop = async (item: Inspection) => {
      setSelectedItemDesktop(item); // Optimistic UI
      setIsLoadingDetail(true);
      try {
          const detailedItem = await fetchInspectionById(item.id);
          setSelectedItemDesktop(detailedItem);
      } catch (err) {
          console.error("Failed to fetch item details:", err);
      } finally {
          setIsLoadingDetail(false);
      }
  };
  
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const toggleSelectAll = () => {
    if (selectedIds.size === inspections.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(inspections.map(i => i.id)));
    }
  };

  const toggleSelect = (id: string) => {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id); else next.add(id);
    setSelectedIds(next);
  };



  const [confirmBulkDeleteOpen, setConfirmBulkDeleteOpen] = useState(false);
  const [isBulkDeleting, setIsBulkDeleting] = useState(false);

  const handleBulkDelete = () => {
    if (selectedIds.size === 0) return;
    setConfirmBulkDeleteOpen(true);
  };

  const executeBulkDelete = async () => {
    setIsBulkDeleting(true);
    try {
      const count = selectedIds.size;
      await Promise.all(Array.from(selectedIds).map(id => deleteInspection(id)));
      setSelectedIds(new Set());
      setConfirmBulkDeleteOpen(false);
      if (onRefresh) onRefresh();
      loadDates(getFilterArgs());
      setExportFeedback({
        type: 'success',
        message: `Đã chuyển ${count} phiếu kiểm tra vào Thùng rác.`,
      });
    } catch (error) {
      console.error('Bulk delete failed:', error);
      setExportFeedback({
        type: 'error',
        message: 'Lỗi khi xóa hàng loạt: ' + (error instanceof Error ? error.message : 'Không xác định'),
      });
    } finally {
      setIsBulkDeleting(false);
    }
  };

  const [filterQC, setFilterQC] = useState<string[]>([]);
  const [filterWorkshop, setFilterWorkshop] = useState<string[]>([]);
  const [filterProject, setFilterProject] = useState<string[]>([]);
  const [filterStage, setFilterStage] = useState<string[]>([]);
  const [filterStatus, setFilterStatus] = useState<string[]>([]);
  const [filterType, setFilterType] = useState<string[]>([]);
  const [approvalStage, setApprovalStage] = useState<ApprovalStageFilter>('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [serverFilterOptions, setServerFilterOptions] = useState<InspectionFilterOptionsResponse | null>(null);

  useEffect(() => {
    let active = true;
    fetchInspectionsFilterOptions()
      .then((res) => {
        if (active && res) setServerFilterOptions(res);
      })
      .catch((err) => {
        console.warn('Could not preload inspection filter options:', err);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!isFilterOpen) return;
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsFilterOpen(false);
      }
    };
    document.addEventListener('keydown', handleEsc);
    return () => document.removeEventListener('keydown', handleEsc);
  }, [isFilterOpen]);

  const handleSelectApprovalStage = (next: ApprovalStageFilter) => {
    setApprovalStage(next);
    if (next) {
      if (!selectedDateDesktop && !selectedMonthDesktop && !startDate && !endDate) {
        setSelectedDateDesktop('ALL');
      }
    }
  };

  const handleDateRangeFilterChange = (nextStart: string, nextEnd: string) => {
    setStartDate(nextStart);
    setEndDate(nextEnd);
    // Chọn khoảng ngày: gỡ ghim tháng/ngày cụ thể ở Cột 1 để tự lọc Cột 1 và mở sẵn danh sách Dự án ở Cột 2
    setSelectedDateDesktop(null);
    setSelectedMonthDesktop(null);
    setSelectedItemDesktop(null);
  };

  const hasFilterCriteriaForCol2 = Boolean(
    searchTerm.trim() ||
    startDate ||
    endDate ||
    approvalStage ||
    filterQC.length > 0 ||
    filterWorkshop.length > 0 ||
    filterProject.length > 0 ||
    filterStage.length > 0 ||
    filterStatus.length > 0 ||
    filterType.length > 0
  );

  const canShowCol2Projects = Boolean(
    selectedDateDesktop !== null ||
    selectedMonthDesktop !== null ||
    hasFilterCriteriaForCol2
  );

  useEffect(() => {
    if (onFilterChange) {
      let finalStartDate = startDate;
      let finalEndDate = endDate;

      if (selectedMonthDesktop && selectedDateDesktop !== 'ALL') {
        const { year, month } = selectedMonthDesktop;
        finalStartDate = `${year}-${String(month).padStart(2, '0')}-01`;
        const lastDay = new Date(year, month, 0).getDate();
        finalEndDate = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
      }

      let finalProject = encodeFilterArrayParam(filterProject);
      if (selectedProjectDesktop === 'ALL' || canShowCol2Projects) {
        if (selectedProjectDesktop && selectedProjectDesktop !== 'ALL') {
          finalProject = selectedProjectDesktop;
        }
      } else {
        finalProject = '__NONE__';
      }

      onFilterChange({
        status: encodeFilterArrayParam(filterStatus),
        approvalStage,
        search: searchTerm,
        qc: encodeFilterArrayParam(filterQC),
        workshop: encodeFilterArrayParam(filterWorkshop),
        project: finalProject,
        type: encodeFilterArrayParam(filterType),
        stage: encodeFilterArrayParam(filterStage),
        startDate: finalStartDate,
        endDate: finalEndDate
      });
    }
  }, [filterStatus, approvalStage, searchTerm, filterQC, filterWorkshop, filterProject, filterType, filterStage, startDate, endDate, selectedMonthDesktop, selectedDateDesktop, selectedProjectDesktop, canShowCol2Projects]);

  const workshopLabels = useMemo(() => {
    const map: Record<string, string> = {};
    (serverFilterOptions?.workshops || []).forEach(w => {
      if (w.value && w.label) map[w.value] = w.label;
    });
    workshops.forEach(w => {
      if (w.code) map[w.code] = `${w.name} (${w.code})`;
    });
    map['VẬT TƯ'] = 'Vật Tư (IQC)';
    map['GCN'] = 'GCN (Gia Công Ngoài)';
    map['SQC_TP'] = 'SQC - Thành Phẩm';
    map['LẮP ĐẶT'] = 'Lắp Đặt (SITE)';
    return map;
  }, [workshops, serverFilterOptions]);

  const projectLabels = useMemo(() => {
    const map: Record<string, string> = {};
    (serverFilterOptions?.projects || []).forEach(p => {
      if (p.ma_ct) {
        map[p.ma_ct] = p.ten_ct ? `${p.ten_ct} (${p.ma_ct})` : p.ma_ct;
      }
    });
    (projects || []).forEach((p: any) => {
      if (p.ma_ct && !map[p.ma_ct]) {
        map[p.ma_ct] = p.ten_ct ? `${p.ten_ct} (${p.ma_ct})` : p.ma_ct;
      }
    });
    return map;
  }, [serverFilterOptions, projects]);

  const statusLabels = useMemo<Record<string, string>>(() => ({
    [InspectionStatus.DRAFT]: 'Nháp (DRAFT)',
    [InspectionStatus.PENDING]: 'Chờ duyệt L1 (PENDING)',
    [InspectionStatus.SUBMITTED]: 'Đã gửi duyệt (SUBMITTED)',
    [InspectionStatus.VERIFIED]: 'Chờ duyệt L2 (VERIFIED)',
    [InspectionStatus.APPROVED]: 'Đã duyệt (APPROVED)',
    [InspectionStatus.LOCKED]: 'Đã khóa ISO (LOCKED)',
    [InspectionStatus.COMPLETED]: 'Hoàn thành (COMPLETED)',
    [InspectionStatus.REJECTED]: 'Từ chối (REJECTED)',
    [InspectionStatus.FLAGGED]: 'Cảnh báo / Lỗi (FLAGGED)',
  }), []);

  const typeLabels = useMemo<Record<string, string>>(() => ({
    'IQC': 'IQC - Kiểm tra đầu vào',
    'PQC': 'PQC - Kiểm tra sản xuất',
    'FQC': 'FQC - Kiểm tra thành phẩm',
    'FSR': 'FSR - Mẫu đầu tiên',
    'STEP': 'STEP - Bước màu / Vecni',
    'SPR': 'SPR - Kiểm mẫu chuẩn',
    'SQC_MAT': 'SQC-VT - Vật tư gia công ngoài',
    'SQC_VT': 'SQC-VT - Vật tư gia công ngoài',
    'SQC_BTP': 'SQC-BTP - Bán thành phẩm GCN',
    'SQC_TP': 'SQC-TP - Thành phẩm GCN',
    'SITE': 'SITE - Nghiệm thu lắp đặt',
    'SQC': 'SQC - Gia công ngoài (cũ)',
  }), []);

  const filterOptions = useMemo(() => {
      const showAllInspectors = user?.role === 'ADMIN' || user?.role === 'MANAGER' || hasPermission(user, [], 'LIST', 'VIEW_ALL');

      const inspectorDedupe = new Map<string, string>();
      const pushInspector = (rawName?: string | null) => {
        const clean = String(rawName || '').trim();
        if (!clean) return;
        const key = clean.toLowerCase();
        if (!inspectorDedupe.has(key)) inspectorDedupe.set(key, clean);
      };

      if (showAllInspectors) {
        (serverFilterOptions?.inspectors || []).forEach(item => pushInspector(item.value));
        const sortedUsers = [...(users || [])].sort((a, b) => {
          const roles = ['QC', 'QA', 'ADMIN', 'MANAGER'];
          const idxA = roles.indexOf(a.role as string);
          const idxB = roles.indexOf(b.role as string);
          if (idxA === -1 && idxB === -1) return a.name.localeCompare(b.name, 'vi');
          if (idxA === -1) return 1;
          if (idxB === -1) return -1;
          return idxA - idxB;
        });
        sortedUsers.forEach(u => pushInspector(u.name));
        inspections.forEach(i => pushInspector(i.inspectorName || i.created_by));
      } else if (user?.role === 'QC') {
        pushInspector(user.name);
      } else {
        (users || []).forEach(u => pushInspector(u.name));
        (serverFilterOptions?.inspectors || []).forEach(item => pushInspector(item.value));
      }

      const stageDedupe = new Map<string, string>();
      const pushStage = (rawStage?: string | null) => {
        const clean = String(rawStage || '').trim();
        if (!clean) return;
        const key = clean.toLowerCase();
        if (!stageDedupe.has(key)) stageDedupe.set(key, clean);
      };
      // Ưu tiên chuỗi chính xác từ DB trước để khớp tuyệt đối 100%, sau đó gộp thêm cấu hình xưởng
      (serverFilterOptions?.stages || []).forEach(pushStage);
      workshops.flatMap(w => w.stages || []).forEach(pushStage);
      inspections.forEach(i => pushStage(i.stage || i.inspectionStage));
      const allStages = Array.from(stageDedupe.values()).sort((a, b) => a.localeCompare(b, 'vi', { numeric: true }));

      const wsDedupe = new Map<string, string>();
      const pushWorkshop = (rawWs?: string | null) => {
        const clean = String(rawWs || '').trim();
        if (!clean) return;
        const key = clean.toLowerCase();
        if (!wsDedupe.has(key)) wsDedupe.set(key, clean);
      };
      (serverFilterOptions?.workshops || []).forEach(w => pushWorkshop(w.value));
      workshops.forEach(w => pushWorkshop(w.code));
      ['VẬT TƯ', 'GCN', 'LẮP ĐẶT'].forEach(pushWorkshop);

      const projDedupe = new Map<string, string>();
      const pushProject = (rawCode?: string | null) => {
        String(rawCode || '')
          .split(',')
          .map(s => s.trim())
          .filter(Boolean)
          .forEach(tok => {
            const key = tok.toUpperCase();
            if (!projDedupe.has(key)) projDedupe.set(key, tok);
          });
      };
      (serverFilterOptions?.projects || []).forEach(p => pushProject(p.ma_ct));
      projects.forEach((p: any) => pushProject(p.ma_ct));
      inspections.forEach(i => pushProject(i.ma_ct));

      // Gộp loại phiếu: tránh hiển thị trùng SQC_MAT và SQC_VT vì backend tự đối chiếu cả hai mã
      const baseTypes = Object.keys(MODULE_CONFIG).filter(k => k !== 'SQC_VT');
      const dbTypes = (serverFilterOptions?.types || []).filter(t => t !== 'SQC_VT');
      const allTypes = Array.from(new Set([...baseTypes, ...dbTypes]));

      const baseStatuses = [
        InspectionStatus.DRAFT,
        InspectionStatus.PENDING,
        InspectionStatus.VERIFIED,
        InspectionStatus.APPROVED,
        InspectionStatus.LOCKED,
        InspectionStatus.REJECTED,
        InspectionStatus.FLAGGED,
      ];
      const extraStatuses = (serverFilterOptions?.statuses || [])
        .map(s => s.toUpperCase())
        .filter(s => s && s !== 'DELETED' && !baseStatuses.includes(s as any));

      return {
          inspectors: Array.from(inspectorDedupe.values()).sort((a, b) => a.localeCompare(b, 'vi')),
          workshops: Array.from(wsDedupe.values()),
          projects: Array.from(projDedupe.values()).sort((a, b) => a.localeCompare(b, 'vi')),
          types: allTypes,
          statuses: [...baseStatuses, ...extraStatuses],
          stages: allStages
      };
  }, [user, users, workshops, projects, inspections, serverFilterOptions]);

  const activeFilterCount =
    (approvalStage ? 1 : 0) +
    filterType.length +
    filterStatus.length +
    filterQC.length +
    filterWorkshop.length +
    filterStage.length +
    filterProject.length +
    (startDate || endDate ? 1 : 0);

  const isFilterActive = activeFilterCount > 0;

  const resetAllFilters = () => {
    setFilterType([]);
    setFilterQC([]);
    setFilterWorkshop([]);
    setFilterProject([]);
    setFilterStage([]);
    setFilterStatus([]);
    setApprovalStage('');
    setSearchTerm('');
    setSearchInput('');
    setStartDate('');
    setEndDate('');
    setSelectedDateDesktop(null);
    setSelectedMonthDesktop(null);
    setSelectedProjectDesktop(null);
    setSelectedItemDesktop(null);
  };

  const handleExport = async (format: 'csv' | 'xlsx' = 'csv') => {
    if (exportingFormat) return;
    setExportFeedback(null);
    setExportingFormat(format);
    const startedAt = Date.now();
    try {
      const filters = {
        qc: encodeFilterArrayParam(filterQC),
        workshop: encodeFilterArrayParam(filterWorkshop),
        project: encodeFilterArrayParam(filterProject),
        stage: encodeFilterArrayParam(filterStage),
        status: encodeFilterArrayParam(filterStatus),
        ...(approvalStage ? { approvalStage } : {}),
        type: encodeFilterArrayParam(filterType),
        search: searchTerm,
        startDate,
        endDate
      };
      const result = await exportInspections(filters, format);
      const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      const countText =
        typeof result?.rowCount === 'number' && !isNaN(result.rowCount)
          ? `${result.rowCount.toLocaleString('vi-VN')} phiếu `
          : '';
      setExportFeedback({
        type: 'success',
        message: `Đã xuất xong ${countText}(${format.toUpperCase()}) trong ${totalSec}s.`,
      });
    } catch (error: any) {
      console.error('Export failed:', error);
      setExportFeedback({
        type: 'error',
        message: error?.message || 'Lỗi khi xuất file báo cáo kiểm tra.',
      });
    } finally {
      setExportingFormat(null);
    }
  };

  const handleImportClick = () => {
    fileInputRef.current?.click();
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsImporting(true);
    try {
      const result = await importInspectionsFile(file);
      setExportFeedback({
        type: 'success',
        message: `Nhập thành công ${result.count} phiếu kiểm tra.`,
      });
      if (onRefresh) onRefresh();
      if (onPageChange && page !== 1) onPageChange(1);
    } catch (error: any) {
      console.error('Import failed:', error);
      setExportFeedback({
        type: 'error',
        message: error?.message || 'Lỗi khi nhập file Excel.',
      });
    } finally {
      setIsImporting(false);
      if (e.target) e.target.value = '';
    }
  };



  const toggleDate = (dateKey: string) => {
    setExpandedDates(prev => {
        const next = new Set(prev);
        if (next.has(dateKey)) next.delete(dateKey); else next.add(dateKey);
        return next;
    });
  };

  const toggleProject = (dateKey: string, pKey: string) => {
    const key = `${dateKey}_${pKey}`;
    setExpandedProjects(prev => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key); else next.add(key);
        return next;
    });
  };



  const sortedDatesList = useMemo(() => {
    // Collect all dates from the hierarchy
    const dateCounts: Record<string, number> = {};
    dates.forEach(r => {
        const dStr = formatDisplayDate(r.date) || 'KHÔNG RÕ NGÀY';
        dateCounts[dStr] = (dateCounts[dStr] || 0) + (r.count ? Number(r.count) : 1);
    });

    return Object.keys(dateCounts).sort((a, b) => {
        if (a === 'KHÔNG RÕ NGÀY' || a === '---') return 1;
        if (b === 'KHÔNG RÕ NGÀY' || b === '---') return -1;
        const [da, ma, ya] = a.split('/');
        const [db, mb, yb] = b.split('/');
        return new Date(`${yb}-${mb}-${db}`).getTime() - new Date(`${ya}-${ma}-${da}`).getTime();
    });
  }, [dates]);

  // Expanded states management
  useEffect(() => {
    // When inspections load, expand current month and year automatically
    const now = new Date();
    const curYear = now.getFullYear().toString();
    const curMonth = `${curYear}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    
    setExpandedYears(prev => new Set([...Array.from(prev), curYear]));
    setExpandedMonths(prev => new Set([...Array.from(prev), curMonth]));
  }, [inspections.length]);

  // Disable auto-expand selected month to allow manual collapse

  // Auto-expand current year and month on first load
  useEffect(() => {
    if (sortedDatesList.length > 0 && !selectedMonthDesktop && !selectedDateDesktop) {
        const dateKey = sortedDatesList.find(d => d !== 'KHÔNG RÕ NGÀY' && d !== '---');
        if (dateKey) {
            const [, mStr, yStr] = dateKey.split('/');
            const year = parseInt(yStr, 10);
            const month = parseInt(mStr, 10);
            
            setExpandedYears(prev => new Set([...Array.from(prev), yStr]));
        }
    }
  }, [sortedDatesList, selectedMonthDesktop, selectedDateDesktop]);

  
  // Local Filter argument builder (comma-safe encoding)
  const getFilterArgs = () => {
     const args: Record<string, string> = {};
     if (filterQC.length > 0) args.qc = encodeFilterArrayParam(filterQC);
     if (filterWorkshop.length > 0) args.workshop = encodeFilterArrayParam(filterWorkshop);
     if (filterStatus.length > 0) args.status = encodeFilterArrayParam(filterStatus);
     if (approvalStage) args.approvalStage = approvalStage;
     if (filterType.length > 0) args.type = encodeFilterArrayParam(filterType);
     if (filterStage.length > 0) args.stage = encodeFilterArrayParam(filterStage);
     if (filterProject.length > 0) args.project = encodeFilterArrayParam(filterProject);
     if (startDate) args.startDate = startDate;
     if (endDate) args.endDate = endDate;
     if (searchTerm) args.search = searchTerm;
     return args;
  };

  // 1. Fetch dates on load / filter change
  useEffect(() => {
     loadDates(getFilterArgs());
  }, [filterQC, filterWorkshop, filterStatus, approvalStage, filterType, filterStage, filterProject, startDate, endDate, searchTerm]);

  const nestedDatesTree = useMemo(() => {
    // Process the API response (from context: dates)
    const tree: { year: string, count: number, months: { month: string, count: number, dates: { dateKey: string, count: number }[] }[] }[] = [];
    const yearMap: Record<string, any> = {};
    const noDateDates: { dateKey: string, count: number }[] = [];
    const dateCounts: Record<string, number> = {};
    
    dates.forEach(r => {
        const dStr = formatDisplayDate(r.date) || 'KHÔNG RÕ NGÀY';
        // Handle both grouped dates (from optimized api) and individual records
        dateCounts[dStr] = (dateCounts[dStr] || 0) + (r.count ? Number(r.count) : 1);
    });

    const uniqueDates = Object.keys(dateCounts).sort((a, b) => {
        if (a === 'KHÔNG RÕ NGÀY' || a === '---') return 1;
        if (b === 'KHÔNG RÕ NGÀY' || b === '---') return -1;
        const [da, ma, ya] = a.split('/');
        const [db, mb, yb] = b.split('/');
        return new Date(`${yb}-${mb}-${db}`).getTime() - new Date(`${ya}-${ma}-${da}`).getTime();
    });

    uniqueDates.forEach(d => {
        if (d === 'KHÔNG RÕ NGÀY' || d === '---') {
            noDateDates.push({ dateKey: d, count: dateCounts[d] });
            return;
        }
        const [day, month, year] = d.split('/');
        if (!yearMap[year]) yearMap[year] = { count: 0, monthMap: {} };
        yearMap[year].count += dateCounts[d];
        if (!yearMap[year].monthMap[month]) yearMap[year].monthMap[month] = { count: 0, dates: [] };
        yearMap[year].monthMap[month].count += dateCounts[d];
        yearMap[year].monthMap[month].dates.push({ dateKey: d, count: dateCounts[d] });
    });

    const sortedYears = Object.keys(yearMap).sort((a,b) => Number(b) - Number(a));
    sortedYears.forEach(y => {
        const sortedMonths = Object.keys(yearMap[y].monthMap).sort((a,b) => Number(b) - Number(a));
        const months = sortedMonths.map(m => ({
            month: m,
            count: yearMap[y].monthMap[m].count,
            dates: yearMap[y].monthMap[m].dates
        }));
        tree.push({ year: y, count: yearMap[y].count, months });
    });

    return { tree, noDateDates };
  }, [dates]);

  // Auto-expand filtered date tree when a date range or filter narrows results
  useEffect(() => {
    if (!startDate && !endDate && !isFilterActive) return;
    if (nestedDatesTree.tree.length === 0) return;
    const yearsToExpand = nestedDatesTree.tree.map(t => t.year);
    setExpandedYears(prev => new Set([...Array.from(prev), ...yearsToExpand]));
    if (nestedDatesTree.tree.length === 1 && nestedDatesTree.tree[0].months.length <= 3) {
      const mKeys = nestedDatesTree.tree[0].months.map(m => `${nestedDatesTree.tree[0].year}-${m.month}`);
      setExpandedMonths(prev => new Set([...Array.from(prev), ...mKeys]));
    }
  }, [startDate, endDate, isFilterActive, nestedDatesTree]);

  // 2. Fetch projects when Col 1 time selection OR Date Range / Approval / Search / Attribute filters are active
  useEffect(() => {
    if (!canShowCol2Projects) {
      setProjects([]);
      return;
    }

    loadProjects(getFilterArgs(), selectedDateDesktop, selectedMonthDesktop);
  }, [canShowCol2Projects, selectedDateDesktop, selectedMonthDesktop, filterQC, filterWorkshop, filterStatus, approvalStage, filterType, filterStage, filterProject, startDate, endDate, searchTerm]);

  // 3. Trigger Item load when Project is selected in Col 2 OR when searching OR when specific project/criteria is active
  useEffect(() => {
      setSelectedItemDesktop(null);

      if (!searchTerm.trim() && selectedProjectDesktop === null) {
          setLazyLoadedItems([]);
          setItemsTotalDesktop(0);
          setItemsError(null);
          return;
      }

      setIsItemsLoading(true);
      setItemsError(null);
      let isActive = true;
      const args = getFilterArgs();

      if (selectedProjectDesktop && selectedProjectDesktop !== 'ALL') {
        args.project = selectedProjectDesktop;
      }

      if (selectedDateDesktop && selectedDateDesktop !== 'ALL') {
        const bounds = getGmt7DayBounds(selectedDateDesktop);
        args.unixStart = String(bounds.unixStart);
        args.unixEnd = String(bounds.unixEnd);
      } else if (selectedMonthDesktop && selectedDateDesktop !== 'ALL') {
        const { year, month } = selectedMonthDesktop;
        const bounds = getGmt7MonthBounds(year, month);
        args.unixStart = String(bounds.unixStart);
        args.unixEnd = String(bounds.unixEnd);
      }

      const fetchLimit = (selectedDateDesktop === 'ALL' || selectedDateDesktop === null) && selectedProjectDesktop === 'ALL' && !searchTerm.trim() ? 1000 : 5000;

      fetchInspections(args, 1, fetchLimit).then(res => {
          if (isActive) {
              const rows = res.items || res.data || [];
              setLazyLoadedItems(rows);
              setItemsTotalDesktop(res.total ?? rows.length);
              setIsItemsLoading(false);
          }
      }).catch((err: any) => {
          if (isActive) {
              setItemsError(err?.message || 'Lỗi tải danh sách phiếu');
              setIsItemsLoading(false);
          }
      });

      return () => { isActive = false; };
  }, [selectedProjectDesktop, selectedDateDesktop, selectedMonthDesktop, filterQC, filterWorkshop, filterStatus, approvalStage, filterType, filterStage, filterProject, startDate, endDate, searchTerm]);

  const { desktopProjectsList, desktopItems } = useMemo(() => {
      let projectsForCol2 = projects;
      if (filterProject.length > 0) {
          const allowedUpper = new Set(filterProject.map(p => p.trim().toUpperCase()));
          projectsForCol2 = projects.filter(p => {
              const code = String(p.ma_ct || '').trim().toUpperCase();
              if (!code) return allowedUpper.has('__UNASSIGNED__');
              return allowedUpper.has(code) || code.split(',').some(tok => allowedUpper.has(tok.trim()));
          });
      }

      let itemsForProject = lazyLoadedItems;
      
      if (selectedProjectDesktop !== null && selectedProjectDesktop !== 'ALL') {
          if (selectedProjectDesktop === '__UNASSIGNED__') {
              itemsForProject = itemsForProject.filter(i => !i.ma_ct || i.ma_ct.trim() === '');
          } else {
              const targetCode = selectedProjectDesktop.trim().toUpperCase();
              itemsForProject = itemsForProject.filter(i => {
                  const raw = (i.ma_ct || '').trim().toUpperCase();
                  if (raw === targetCode) return true;
                  return raw.split(',').map(s => s.trim()).filter(Boolean).includes(targetCode);
              });
          }
      }
      
      return { desktopProjectsList: projectsForCol2, desktopItems: itemsForProject };
  }, [selectedDateDesktop, selectedMonthDesktop, selectedProjectDesktop, projects, lazyLoadedItems, filterProject]);

  const totalInspectionsCount = useMemo(() => {
    const sum = dates && dates.length > 0 ? dates.reduce((acc, d) => acc + (Number(d.count) || 0), 0) : 0;
    return sum || total;
  }, [dates, total]);

  const allProjectsTotalCount = useMemo(() => {
    if (filterProject.length === 0) {
      if (selectedDateDesktop === 'ALL' && totalInspectionsCount > 0) {
        return totalInspectionsCount;
      }
      if (selectedDateDesktop && selectedDateDesktop !== 'ALL') {
        if (selectedDateDesktop === 'KHÔNG RÕ NGÀY' || selectedDateDesktop === '---') {
          const foundNoDate = nestedDatesTree.noDateDates.find(d => d.dateKey === selectedDateDesktop);
          if (foundNoDate) return foundNoDate.count;
        } else {
          for (const yr of nestedDatesTree.tree) {
            for (const mo of yr.months) {
              const foundDate = mo.dates.find(d => d.dateKey === selectedDateDesktop);
              if (foundDate) return foundDate.count;
            }
          }
        }
      } else if (selectedMonthDesktop) {
        const yStr = String(selectedMonthDesktop.year);
        const mStr = String(selectedMonthDesktop.month).padStart(2, '0');
        const foundYr = nestedDatesTree.tree.find(y => y.year === yStr);
        const foundMo = foundYr?.months.find(m => m.month === mStr);
        if (foundMo) return foundMo.count;
      }
    }
    return desktopProjectsList.reduce((acc, p) => acc + (p.count || 0), 0);
  }, [filterProject.length, selectedDateDesktop, selectedMonthDesktop, nestedDatesTree, totalInspectionsCount, desktopProjectsList]);

  return (
    <div className="h-full flex flex-col bg-[#f8fafc] font-sans no-scroll-x">
      {/* BULK ACTION BAR */}
      {user.role === 'ADMIN' && selectedIds.size > 0 && (
        <div className="fixed bottom-20 lg:bottom-6 left-4 right-4 lg:left-auto lg:right-24 lg:max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 p-4 rounded-2xl shadow-xl flex items-center justify-between gap-4 z-[95] animate-in slide-in-from-bottom-10">
          <span className="text-xs font-black text-slate-800 dark:text-slate-200 uppercase">Đã chọn {selectedIds.size} phiếu</span>
          <button 
            onClick={handleBulkDelete}
            className="flex items-center gap-2 min-h-[44px] px-4 py-2 bg-red-600 text-white rounded-xl text-xs font-black uppercase hover:bg-red-700 transition-all active:scale-95 shrink-0"
          >
            <Trash2 className="w-4 h-4" /> Xóa hàng loạt
          </button>
        </div>
      )}

      {/* COMPACT TOOLBAR */}
      <div className="shrink-0 bg-white dark:bg-slate-900 px-3 sm:px-4 py-3 border-b border-slate-200 dark:border-slate-700 z-50 shadow-sm relative">
          <div className="max-w-7xl mx-auto flex flex-wrap sm:flex-nowrap items-center gap-2">
              {user.role === 'ADMIN' && (
                <button 
                  onClick={toggleSelectAll}
                  className="min-w-[44px] min-h-[44px] lg:min-w-[40px] lg:min-h-[40px] p-2.5 bg-white dark:bg-slate-900 text-slate-400 dark:text-slate-500 border border-slate-200 dark:border-slate-700 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800/50 transition-all active:scale-95 flex items-center justify-center"
                >
                  {selectedIds.size === inspections.length && inspections.length > 0 ? <CheckCircle2 className="w-5 h-5 text-blue-600 dark:text-blue-400" /> : <LayoutGrid className="w-5 h-5" />}
                </button>
              )}
              <div className="relative flex-1 min-w-[180px]">
                  <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4.5 h-4.5 text-slate-400 dark:text-slate-500" />
                  <input 
                    type="text" placeholder="Số PO, PR, Dự án, Sản phẩm, Inspector, Headcode..." 
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    onBlur={handleCommitSearch}
                    onKeyDown={handleKeyDown}
                    className="w-full min-h-[44px] lg:min-h-[40px] pl-11 pr-12 py-2.5 bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-xl font-medium text-sm text-slate-700 dark:text-slate-300 focus:ring-2 focus:ring-blue-100 outline-none transition-all"
                  />
                  {searchInput && (
                    <button 
                      onClick={handleClearSearch}
                      className="absolute right-1 top-1/2 -translate-y-1/2 min-w-[40px] min-h-[40px] p-1 text-slate-400 dark:text-slate-500 hover:text-slate-600 transition-colors flex items-center justify-center rounded-lg"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
              </div>
              
              <div className="relative">
                <button 
                  type="button"
                  onClick={() => {
                    setIsFilterOpen(prev => !prev);
                    setShowExportMenu(false);
                  }} 
                  aria-label="Mở bộ lọc tìm kiếm"
                  className={`min-w-[44px] min-h-[44px] lg:min-w-[40px] lg:min-h-[40px] px-2.5 py-2 rounded-xl border transition-all active:scale-95 relative flex items-center justify-center gap-1.5 ${isFilterOpen || isFilterActive ? 'bg-blue-600 text-white border-blue-600 shadow-sm' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'}`}
                >
                  <Filter className="w-4 h-4 shrink-0" />
                  <span className="hidden sm:inline text-xs font-semibold">Lọc</span>
                  {activeFilterCount > 0 && (
                    <span className="px-1.5 py-0.5 min-w-[18px] text-center rounded-full text-[10px] font-mono tabular-nums font-bold bg-white text-blue-600">
                      {activeFilterCount}
                    </span>
                  )}
                </button>

                {isFilterOpen && (
                  <>
                    <div className="fixed inset-0 z-[115]" onClick={() => setIsFilterOpen(false)} />
                    <div
                      role="dialog"
                      aria-modal="false"
                      aria-label="Bộ lọc tìm kiếm"
                      onClick={(e) => e.stopPropagation()}
                      onMouseDown={(e) => e.stopPropagation()}
                      className="absolute right-0 top-full mt-2 w-[calc(100vw-2rem)] sm:w-[580px] md:w-[640px] max-h-[75dvh] bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 shadow-2xl z-[120] flex flex-col overflow-hidden animate-in fade-in slide-in-from-top-2 duration-150"
                    >
                      {/* Header cố định */}
                      <div className="shrink-0 flex items-center justify-between gap-3 px-4 py-2 sm:py-2.5 border-b border-slate-100 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-800/40">
                        <div className="flex items-center gap-2 min-w-0">
                          <Filter className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                          <span className="font-bold text-slate-900 dark:text-white uppercase text-xs tracking-wide truncate">
                            Bộ lọc tìm kiếm
                          </span>
                          {activeFilterCount > 0 && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-mono tabular-nums font-bold bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300 shrink-0">
                              {activeFilterCount} đang bật
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => setIsFilterOpen(false)}
                          aria-label="Đóng bộ lọc"
                          className="min-w-[44px] min-h-[44px] sm:min-w-[36px] sm:min-h-[36px] -my-1.5 sm:-my-0.5 -mr-1.5 hover:bg-slate-200/70 dark:hover:bg-slate-700 rounded-xl transition-colors text-slate-500 dark:text-slate-400 flex items-center justify-center shrink-0"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>

                      {/* Body cuộn dọc mượt, không cuộn ngang */}
                      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden p-3.5 sm:p-5 scrollbar-thin">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-3.5">
                          <div className="space-y-1">
                            <label className="text-[10px] font-black text-slate-700 dark:text-slate-200 uppercase tracking-wider block pl-1">
                              CHỜ PHÊ DUYỆT
                            </label>
                            <Combobox<Exclude<ApprovalStageFilter, ''>>
                              value={approvalStage || null}
                              onChange={(val) => handleSelectApprovalStage(val || '')}
                              placeholder="Tất cả trạng thái duyệt"
                              searchPlaceholder="Tìm bộ lọc duyệt..."
                              allowClear={true}
                              options={[
                                { value: 'WAIT_MINE', label: 'Chờ tôi duyệt' },
                                { value: 'WAIT_L1', label: 'Chờ duyệt L1 (Tổ trưởng)' },
                                { value: 'WAIT_L2', label: 'Chờ duyệt L2 (QA / Quản lý)' },
                              ]}
                            />
                          </div>

                          <DateRangePicker
                            label="KHOẢNG NGÀY"
                            startDate={startDate}
                            endDate={endDate}
                            onStartDateChange={(d) => handleDateRangeFilterChange(d, endDate)}
                            onEndDateChange={(d) => handleDateRangeFilterChange(startDate, d)}
                            onRangeChange={handleDateRangeFilterChange}
                          />

                          <SearchableSelect
                            label="LOẠI PHIẾU"
                            values={filterType}
                            options={filterOptions.types}
                            onChange={vals => setFilterType(vals)}
                            optionLabels={typeLabels}
                          />

                          <SearchableSelect
                            label="TRẠNG THÁI"
                            values={filterStatus}
                            options={filterOptions.statuses}
                            onChange={vals => setFilterStatus(vals)}
                            optionLabels={statusLabels}
                          />

                          <SearchableSelect
                            label="CÔNG ĐOẠN KIỂM TRA"
                            values={filterStage}
                            options={filterOptions.stages}
                            onChange={vals => setFilterStage(vals)}
                          />

                          <SearchableSelect
                            label="XƯỞNG SẢN XUẤT"
                            values={filterWorkshop}
                            options={filterOptions.workshops}
                            onChange={vals => setFilterWorkshop(vals)}
                            optionLabels={workshopLabels}
                          />

                          <SearchableSelect
                            label="QC KIỂM TRA"
                            values={filterQC}
                            options={filterOptions.inspectors}
                            onChange={vals => setFilterQC(vals)}
                          />

                          <SearchableSelect
                            label="MÃ DỰ ÁN"
                            values={filterProject}
                            options={filterOptions.projects}
                            onChange={vals => setFilterProject(vals)}
                            optionLabels={projectLabels}
                          />
                        </div>
                      </div>

                      {/* Footer cố định */}
                      <div className="shrink-0 flex items-center justify-between gap-2 px-4 py-2 sm:py-2.5 border-t border-slate-100 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-800/40">
                        <button
                          type="button"
                          disabled={!isFilterActive && !searchTerm}
                          onClick={resetAllFilters}
                          className="min-h-[44px] sm:min-h-[36px] px-3.5 py-2 sm:py-1.5 rounded-xl text-xs font-bold text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-red-50 hover:text-red-600 hover:border-red-200 dark:hover:bg-red-950/30 transition-colors disabled:opacity-40 disabled:pointer-events-none flex items-center gap-1.5"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          <span>Xóa bộ lọc</span>
                        </button>
                        <div className="flex items-center gap-2.5">
                          <span className="hidden sm:inline text-[11px] font-medium text-slate-500 dark:text-slate-400">
                            Cập nhật trực tiếp ({totalInspectionsCount.toLocaleString('vi-VN')} phiếu)
                          </span>
                          <button
                            type="button"
                            onClick={() => setIsFilterOpen(false)}
                            className="min-h-[44px] sm:min-h-[36px] px-4 py-2 sm:py-1.5 rounded-xl text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 transition-colors shadow-sm"
                          >
                            Đóng
                          </button>
                        </div>
                      </div>
                    </div>
                  </>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                {hasPermission(user, [], 'LIST', 'IMPORT') && (
                  <>
                    <input 
                      type="file" 
                      ref={fileInputRef} 
                      onChange={handleFileChange} 
                      accept=".xlsx, .xls" 
                      className="hidden" 
                    />
                    <button 
                      onClick={handleImportClick}
                      disabled={isImporting}
                      title="Nhập Excel"
                      className="min-w-[44px] min-h-[44px] lg:min-w-[40px] lg:min-h-[40px] p-2.5 bg-white dark:bg-slate-900 text-slate-400 dark:text-slate-500 border border-slate-200 dark:border-slate-700 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800/50 transition-all active:scale-95 disabled:opacity-50 flex items-center justify-center"
                    >
                      {isImporting ? <Loader2 className="w-5 h-5 animate-spin" /> : <Upload className="w-5 h-5" />}
                    </button>
                  </>
                )}
                {hasPermission(user, [], 'LIST', 'EXPORT') && (
                  <div ref={exportMenuRef} className="relative">
                    <button
                      type="button"
                      onClick={() => {
                        setShowExportMenu(prev => !prev);
                        setIsFilterOpen(false);
                      }}
                      disabled={exportingFormat !== null}
                      className="inline-flex items-center justify-center gap-1.5 px-3 py-2 min-h-[44px] lg:min-h-[40px] bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-semibold transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer shadow-sm active:scale-95"
                    >
                      <Download className="w-4 h-4 shrink-0" />
                      <span className="tabular-nums">
                        {exportingFormat !== null
                          ? `Đang xuất (${(exportElapsedMs / 1000).toFixed(1)}s)...`
                          : 'Tải xuống'}
                      </span>
                      <ChevronDown className={`w-3.5 h-3.5 transition-transform shrink-0 ${showExportMenu ? 'rotate-180' : ''}`} />
                    </button>

                    {showExportMenu && (
                      <div className="absolute right-0 top-full mt-1 w-48 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-xl z-[140] p-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setShowExportMenu(false);
                            handleExport('xlsx');
                          }}
                          className="w-full flex items-center gap-2 px-3 py-2 text-left text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
                        >
                          <FileSpreadsheet className="w-4 h-4 text-emerald-600 shrink-0" />
                          <span>Xuất Excel (.xlsx)</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setShowExportMenu(false);
                            handleExport('csv');
                          }}
                          className="w-full flex items-center gap-2 px-3 py-2 text-left text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
                        >
                          <FileText className="w-4 h-4 text-blue-600 shrink-0" />
                          <span>Xuất CSV Stream</span>
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
          </div>

          {(exportingFormat !== null || exportFeedback !== null) && (
            <div className="max-w-7xl mx-auto mt-2">
              {exportingFormat !== null ? (
                <div className="flex items-center justify-between gap-3 px-3 py-2 rounded-xl bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 text-blue-800 dark:text-blue-200 text-xs font-semibold">
                  <div className="flex items-center gap-2 min-w-0">
                    <Loader2 className="w-4 h-4 animate-spin text-blue-600 dark:text-blue-400 shrink-0" />
                    <span className="truncate">
                      {exportingFormat === 'csv'
                        ? 'Đang tổng hợp và xuất luồng CSV Stream...'
                        : 'Đang tổng hợp dữ liệu và đóng gói Excel (.xlsx)...'}
                    </span>
                  </div>
                  <span className="font-mono tabular-nums text-xs font-bold shrink-0">
                    {(exportElapsedMs / 1000).toFixed(1)}s
                  </span>
                </div>
              ) : exportFeedback ? (
                <div
                  className={`flex items-center justify-between gap-3 px-3 py-2 rounded-xl border text-xs font-semibold ${
                    exportFeedback.type === 'success'
                      ? 'bg-green-50 dark:bg-green-950/30 border-green-200 dark:border-green-800 text-green-700 dark:text-green-300'
                      : 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-800 text-red-700 dark:text-red-300'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {exportFeedback.type === 'success' ? (
                      <CheckCircle2 className="w-4 h-4 shrink-0 text-green-600 dark:text-green-400" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 shrink-0 text-red-600 dark:text-red-400" />
                    )}
                    <span className="truncate">{exportFeedback.message}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setExportFeedback(null)}
                    aria-label="Đóng thông báo xuất báo cáo"
                    className="min-w-[32px] min-h-[32px] flex items-center justify-center rounded-lg hover:bg-black/5 dark:hover:bg-white/10 shrink-0"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              ) : null}
            </div>
          )}
          {isFilterActive && (
            <div className="max-w-7xl mx-auto mt-2 flex flex-wrap items-center gap-1.5">
              {approvalStage && (
                <button
                  type="button"
                  onClick={() => setApprovalStage('')}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800 hover:bg-blue-100 transition-colors"
                >
                  <span>Duyệt: {approvalStage === 'WAIT_MINE' ? 'Chờ tôi duyệt' : approvalStage === 'WAIT_L1' ? 'Chờ L1' : 'Chờ L2'}</span>
                  <X className="w-3 h-3" />
                </button>
              )}
              {(startDate || endDate) && (
                <button
                  type="button"
                  onClick={() => handleDateRangeFilterChange('', '')}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800 hover:bg-blue-100 transition-colors font-mono tabular-nums"
                >
                  <span>Ngày: {startDate || '...'} → {endDate || '...'}</span>
                  <X className="w-3 h-3" />
                </button>
              )}
              {filterType.length > 0 && (
                <button
                  type="button"
                  onClick={() => setFilterType([])}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 hover:bg-slate-200 transition-colors"
                >
                  <span>Loại: {filterType.join(', ')}</span>
                  <X className="w-3 h-3" />
                </button>
              )}
              {filterStatus.length > 0 && (
                <button
                  type="button"
                  onClick={() => setFilterStatus([])}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 hover:bg-slate-200 transition-colors"
                >
                  <span>Trạng thái: {filterStatus.length === 1 ? (statusLabels[filterStatus[0]] || filterStatus[0]) : `${filterStatus.length} mục`}</span>
                  <X className="w-3 h-3" />
                </button>
              )}
              {filterStage.length > 0 && (
                <button
                  type="button"
                  onClick={() => setFilterStage([])}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-cyan-50 dark:bg-cyan-950/50 text-cyan-700 dark:text-cyan-300 border border-cyan-200 dark:border-cyan-800 hover:bg-cyan-100 transition-colors max-w-[260px]"
                >
                  <span className="truncate">Công đoạn: {filterStage.length === 1 ? filterStage[0] : `${filterStage.length} mục`}</span>
                  <X className="w-3 h-3 shrink-0" />
                </button>
              )}
              {filterWorkshop.length > 0 && (
                <button
                  type="button"
                  onClick={() => setFilterWorkshop([])}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 hover:bg-slate-200 transition-colors"
                >
                  <span>Xưởng: {filterWorkshop.length === 1 ? (workshopLabels[filterWorkshop[0]] || filterWorkshop[0]) : `${filterWorkshop.length} xưởng`}</span>
                  <X className="w-3 h-3" />
                </button>
              )}
              {filterQC.length > 0 && (
                <button
                  type="button"
                  onClick={() => setFilterQC([])}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 hover:bg-slate-200 transition-colors"
                >
                  <span>QC: {filterQC.length === 1 ? filterQC[0] : `${filterQC.length} người`}</span>
                  <X className="w-3 h-3" />
                </button>
              )}
              {filterProject.length > 0 && (
                <button
                  type="button"
                  onClick={() => setFilterProject([])}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 hover:bg-slate-200 transition-colors"
                >
                  <span>Dự án: {filterProject.length === 1 ? filterProject[0] : `${filterProject.length} dự án`}</span>
                  <X className="w-3 h-3" />
                </button>
              )}
              <button
                type="button"
                onClick={resetAllFilters}
                className="px-2 py-1 text-[11px] font-bold text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 rounded-full transition-colors"
              >
                Xóa tất cả
              </button>
            </div>
          )}
      </div>

      {/* CONTENT AREA */}
      <div className="flex-1 overflow-hidden flex flex-col md:flex-row">
        
        {/* MOBILE VIEW */}
        <div className="md:hidden flex-1 flex flex-col bg-slate-50 dark:bg-slate-800/50 overflow-hidden h-full">
            <div className="px-3 py-2.5 border-b border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-sm flex items-center shrink-0 z-10">
                <div className="flex bg-slate-200 dark:bg-slate-700/60 rounded-xl p-1 w-full relative transition-all gap-1">
                    <button onClick={() => setMobileViewStep(1)} className={`flex-1 min-h-[44px] py-2 text-xs font-bold rounded-lg transition-colors ${mobileViewStep === 1 ? 'bg-white dark:bg-slate-900 text-blue-700 shadow-sm' : 'text-slate-500 dark:text-slate-400'}`}>Ngày Tháng</button>
                    {canShowCol2Projects && (
                        <button onClick={() => setMobileViewStep(2)} className={`flex-1 min-h-[44px] py-2 text-xs font-bold rounded-lg transition-colors ${mobileViewStep === 2 ? 'bg-white dark:bg-slate-900 text-blue-700 shadow-sm' : 'text-slate-500 dark:text-slate-400'}`}>Dự Án {desktopProjectsList.length > 0 && `(${desktopProjectsList.length})`}</button>
                    )}
                    {(selectedProjectDesktop !== null || !!searchTerm) && (
                        <button onClick={() => setMobileViewStep(3)} className={`flex-1 min-h-[44px] py-2 text-xs font-bold rounded-lg transition-colors ${mobileViewStep === 3 ? 'bg-white dark:bg-slate-900 text-blue-700 shadow-sm' : 'text-slate-500 dark:text-slate-400'}`}>Hạng Mục {desktopItems.length > 0 && `(${desktopItems.length})`}</button>
                    )}
                </div>
            </div>

            <div className="flex-1 overflow-y-auto no-scrollbar relative block h-full w-full pb-24">
                {mobileViewStep === 1 && (
                    <div className="p-3 space-y-2 animate-in fade-in slide-in-from-left-4 duration-300 pb-6">
                        {isDatesLoading ? (
                            <div className="flex flex-col items-center justify-center py-20">
                                <Loader2 className="w-8 h-8 text-blue-600 dark:text-blue-400 animate-spin" />
                            </div>
                        ) : (
                            <>
                                <button
                                    onClick={() => {
                                        setSelectedDateDesktop('ALL');
                                        setSelectedMonthDesktop(null);
                                        setSelectedProjectDesktop(null);
                                        setSelectedItemDesktop(null);
                                        if (window.innerWidth < 768) setTimeout(() => setMobileViewStep(2), 150);
                                    }}
                                    className={`w-full flex items-center justify-between text-left px-4 py-3 rounded-xl text-[13px] font-bold border shadow-sm transition-colors ${selectedDateDesktop === 'ALL' ? 'bg-blue-100 dark:bg-blue-900/30 text-blue-800 border-blue-200 dark:border-slate-700' : 'text-slate-800 dark:text-slate-200 bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'}`}
                                >
                                    <span>Tất cả thời gian</span>
                                    <span className="text-[11px] font-mono tabular-nums font-bold bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded-full text-slate-600 dark:text-slate-400">{totalInspectionsCount}</span>
                                </button>
                                {nestedDatesTree.tree.map(({ year, count, months }) => {
                                    const isYearExpanded = expandedYears.has(year);
                                    return (
                                        <div key={year} className="mb-2 space-y-1">
                                            <button 
                                                onClick={() => setExpandedYears(prev => {
                                                    const next = new Set(prev);
                                                    if (next.has(year)) next.delete(year); else next.add(year);
                                                    return next;
                                                })}
                                                className="w-full flex items-center justify-between text-left px-4 py-3 rounded-xl text-[14px] font-bold text-slate-800 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-sm transition-colors"
                                            >
                                                <span>Năm {year}</span>
                                                <div className="flex items-center gap-2">
                                                    <span className="text-[11px] font-mono tabular-nums font-bold bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded-full text-slate-600 dark:text-slate-400">{count}</span>
                                                    <ChevronDown className={`w-4 h-4 text-slate-500 dark:text-slate-400 transition-transform ${isYearExpanded ? 'rotate-180' : ''}`} />
                                                </div>
                                            </button>
                                            
                                            {isYearExpanded && months.map(({ month, count, dates }) => {
                                                const mKey = `${year}-${month}`;
                                                const isMonthSelected = selectedMonthDesktop?.year === parseInt(year, 10) && selectedMonthDesktop?.month === parseInt(month, 10) && !selectedDateDesktop;
                                                const isMonthExpanded = expandedMonths.has(mKey);
                                                return (
                                                    <div key={mKey} className="pl-2">
                                                        <button 
                                                            onClick={() => {
                                                                setExpandedMonths(prev => {
                                                                    const next = new Set(prev);
                                                                    if (next.has(mKey)) next.delete(mKey); else next.add(mKey);
                                                                    return next;
                                                                });
                                                                setSelectedDateDesktop(null);
                                                                setSelectedMonthDesktop({ year: parseInt(year, 10), month: parseInt(month, 10) });
                                                                setSelectedProjectDesktop(null);
                                                                setSelectedItemDesktop(null);
                                                                if (window.innerWidth < 768) setTimeout(() => setMobileViewStep(2), 150);
                                                            }}
                                                            className={`w-full min-h-[44px] flex items-center justify-between text-left px-4 py-2.5 mt-2 rounded-xl text-[13px] font-semibold transition-colors ${isMonthSelected ? 'bg-blue-100 dark:bg-blue-900/30 text-blue-800 border border-blue-200 dark:border-slate-700' : 'text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-sm'}`}
                                                        >
                                                            <span>Tháng {month}</span>
                                                            <div className="flex items-center gap-2">
                                                                <span className={`text-[11px] font-mono tabular-nums font-bold px-2 py-0.5 rounded-full ${isMonthSelected ? 'bg-blue-200 text-blue-800' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'}`}>{count}</span>
                                                                <ChevronRight className={`w-4 h-4 shrink-0 transition-transform ${isMonthExpanded ? 'rotate-90' : ''} ${isMonthSelected ? 'text-blue-600 dark:text-blue-400' : 'text-slate-400 dark:text-slate-500'}`} />
                                                            </div>
                                                        </button>
                                                        
                                                        {isMonthExpanded && dates.map(({ dateKey, count }) => {
                                                            const isDateSelected = selectedDateDesktop === dateKey;
                                                            return (
                                                                <button 
                                                                    key={dateKey}
                                                                    onClick={() => {
                                                                        setSelectedDateDesktop(dateKey);
                                                                        setSelectedMonthDesktop({ year: parseInt(year, 10), month: parseInt(month, 10) });
                                                                        setSelectedProjectDesktop(null);
                                                                        setSelectedItemDesktop(null);
                                                                        if (window.innerWidth < 768) setTimeout(() => setMobileViewStep(2), 150);
                                                                    }}
                                                                    className={`w-full min-h-[44px] flex items-center justify-between text-left px-4 py-2.5 mt-2 ml-4 rounded-xl text-[13px] font-medium transition-colors ${isDateSelected ? 'bg-blue-500 text-white font-bold shadow-md' : 'text-slate-600 dark:text-slate-400 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-sm'}`}
                                                                    style={{ width: 'calc(100% - 1rem)' }}
                                                                >
                                                                    <span>{dateKey.substring(0, 5)}</span>
                                                                    <span className={`text-[10px] font-mono tabular-nums font-bold px-2 py-0.5 rounded-full ${isDateSelected ? 'bg-blue-600 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'}`}>{count}</span>
                                                                </button>
                                                            );
                                                        })}
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    );
                                })}
                                {totalInspectionsCount > 0 && (
                                    <div className="flex items-center justify-center px-2 py-2 border-t border-slate-200 dark:border-slate-700 mt-2">
                                        <span className="text-[11px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest">Tổng {totalInspectionsCount} phiếu</span>
                                    </div>
                                )}
                            </>
                        )}
                    </div>
                )}
                {mobileViewStep === 2 && (
                    <div className="p-3 w-full animate-in fade-in slide-in-from-right-4 duration-300">
                        {isProjectsLoading ? (
                            <div className="flex flex-col items-center justify-center py-20">
                                <Loader2 className="w-8 h-8 text-blue-600 dark:text-blue-400 animate-spin" />
                            </div>
                        ) : !canShowCol2Projects ? (
                            <div className="flex flex-col items-center justify-center py-20 text-slate-400 dark:text-slate-500">
                                <CalendarDays className="w-12 h-12 mb-4 opacity-20" />
                                <p className="text-[12px] font-medium text-center">Vui lòng chọn <br/><strong>Ngày / Tháng</strong> ở bước 1</p>
                                <button onClick={() => setMobileViewStep(1)} className="mt-4 min-h-[44px] px-4 py-2.5 bg-blue-100 dark:bg-blue-900/30 text-blue-700 text-xs font-bold rounded-xl uppercase">Quay lại Chọn Ngày</button>
                            </div>
                        ) : desktopProjectsList.length === 0 ? (
                            <div className="p-8 text-center text-sm text-slate-500 dark:text-slate-400 dark:text-slate-500 font-medium bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 shadow-sm">Không có dự án</div>
                        ) : (
                            <div className="space-y-2">
                                {/* TẤT CẢ DỰ ÁN */}
                                <button 
                                    onClick={() => {
                                        setSelectedProjectDesktop('ALL');
                                        if (window.innerWidth < 768) setTimeout(() => setMobileViewStep(3), 150);
                                    }}
                                    className={`w-full flex justify-between items-center text-left p-4 rounded-xl border shadow-sm transition-all active:scale-[0.98] ${selectedProjectDesktop === 'ALL' ? 'bg-blue-50 dark:bg-blue-900/20 border-blue-200 dark:border-slate-700 ring-2 ring-blue-500/20' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'}`}
                                >
                                    <div className="flex flex-col min-w-0 pr-4">
                                        <span className={`text-[14px] font-bold ${selectedProjectDesktop === 'ALL' ? 'text-blue-900' : 'text-slate-800 dark:text-slate-200'}`}>TẤT CẢ DỰ ÁN</span>
                                        <span className="text-[11px] text-slate-500 dark:text-slate-400 font-medium mt-0.5">Xem toàn bộ hạng mục</span>
                                    </div>
                                    <span className={`text-[11px] font-bold px-2.5 py-1 rounded-md shrink-0 ${selectedProjectDesktop === 'ALL' ? 'bg-blue-200 text-blue-800' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'}`}>
                                        {allProjectsTotalCount}
                                    </span>
                                </button>

                                {desktopProjectsList.map((p, idx) => {
                                    const projCode = p.ma_ct || '__UNASSIGNED__';
                                    const isSelected = selectedProjectDesktop === projCode;
                                    return (
                                        <button 
                                            key={`${projCode}_${idx}`}
                                            onClick={() => {
                                                setSelectedProjectDesktop(projCode);
                                                if (window.innerWidth < 768) setTimeout(() => setMobileViewStep(3), 150);
                                            }}
                                            className={`w-full flex justify-between items-center text-left p-4 rounded-xl border shadow-sm transition-all active:scale-[0.98] ${isSelected ? 'bg-blue-50 dark:bg-blue-900/20 border-blue-200 dark:border-slate-700 ring-2 ring-blue-500/20' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'}`}
                                        >
                                            <div className="flex flex-col min-w-0 pr-4">
                                                <span className={`text-[14px] font-bold line-clamp-2 ${isSelected ? 'text-blue-900' : 'text-slate-800 dark:text-slate-200'}`}>{p.ten_ct || 'CHƯA RÕ TÊN DỰ ÁN'}</span>
                                                <span className="text-[11px] text-slate-500 dark:text-slate-400 dark:text-slate-500 font-medium mt-0.5">{p.ma_ct || 'CHƯA GÁN MÃ DỰ ÁN'}</span>
                                            </div>
                                            <span className={`text-[11px] font-bold px-2.5 py-1 rounded-md shrink-0 ${isSelected ? 'bg-blue-200 text-blue-800' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'}`}>{p.count}</span>
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                )}
                {mobileViewStep === 3 && (
                    <div className="p-3 w-full animate-in fade-in slide-in-from-right-4 duration-300">
                        {isItemsLoading && desktopItems.length === 0 ? (
                            <div className="flex flex-col items-center justify-center py-20">
                                <Loader2 className="w-8 h-8 text-blue-600 dark:text-blue-400 animate-spin" />
                            </div>
                        ) : !searchTerm && selectedProjectDesktop === null ? (
                            <div className="flex flex-col items-center justify-center py-20 text-slate-400 dark:text-slate-500">
                                <Building2 className="w-12 h-12 mb-4 opacity-20" />
                                <p className="text-[12px] font-medium text-center">Vui lòng chọn <br/><strong>Dự Án</strong> ở bước 2</p>
                                <button onClick={() => setMobileViewStep(2)} className="mt-4 min-h-[44px] px-4 py-2.5 bg-blue-100 dark:bg-blue-900/30 text-blue-700 text-xs font-bold rounded-xl uppercase">Quay lại Chọn Dự Án</button>
                            </div>
                        ) : desktopItems.length === 0 ? (
                            <div className="p-8 text-center text-sm text-slate-500 dark:text-slate-400 dark:text-slate-500 font-medium bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 shadow-sm">
                                {searchTerm ? `Không tìm thấy hạng mục nào cho "${searchTerm}"` : 'Không có hạng mục nào'}
                            </div>
                        ) : (
                            <div className="space-y-3 pb-2">
                                {desktopItems.map((item) => {
                                    const cfg = MODULE_CONFIG[item.type || 'PQC'] || MODULE_CONFIG['PQC'];
                                    const warn = getWarningConfig(item);
                                    return (
                                        <div 
                                            key={item.id}
                                            onClick={() => onSelect(item.id)}
                                            className={`border rounded-2xl p-4 shadow-sm transition-all cursor-pointer active:scale-[0.98] group overflow-hidden relative ${
                                                warn 
                                                    ? `${warn.bg} ${warn.border}` 
                                                    : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 hover:border-blue-400'
                                            }`}
                                        >
                                            <div className="flex flex-col gap-2">
                                                <div className="flex justify-between items-start gap-2">
                                                    <div className="flex items-center gap-2 flex-wrap">
                                                        <span className={`px-2 py-0.5 rounded-md text-[10px] font-bold ${cfg.bg} ${cfg.color} uppercase border shadow-sm tracking-tight`}>{cfg.label}</span>
                                                        {isSqcAatnFactoryMode(item) && (
                                                            <span className="inline-flex items-center gap-1 text-[10px] font-bold text-teal-700 dark:text-teal-300 bg-teal-50 dark:bg-teal-950/60 border border-teal-200 dark:border-teal-800 px-2 py-0.5 rounded-md">
                                                                <Factory className="w-3 h-3 shrink-0" />
                                                                Tại nhà máy AATN{resolveSqcAatnWorkshopLabel(item, workshops) ? ` · ${resolveSqcAatnWorkshopLabel(item, workshops)}` : ''}
                                                            </span>
                                                        )}
                                                        {(item.po_number || item.poNumber || item.pr_number || item.prNumber) && (
                                                            <span className="text-[10px] font-mono font-bold text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-900/40 border border-blue-200 dark:border-blue-800 px-2 py-0.5 rounded-md">
                                                                PO: {item.po_number || item.poNumber || item.pr_number || item.prNumber}
                                                            </span>
                                                        )}
                                                        <span className="text-[10px] font-mono font-bold text-slate-500 dark:text-slate-400 bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded-md uppercase">
                                                            {
                                                                (item.type === 'PQC') ? (item.ma_nha_may || item.headcode || '---') :
                                                                (item.ma_ct || item.ma_nha_may || item.headcode || '---')
                                                            }
                                                        </span>
                                                    </div>
                                                    <div className="flex items-center gap-1.5 shrink-0">
                                                        {warn && (
                                                            <span className={`px-2 py-0.5 rounded-md text-[9px] font-black uppercase flex items-center gap-1 animate-pulse ${warn.badgeBg} ${warn.badgeText}`}>
                                                                <Clock className="w-2.5 h-2.5" />
                                                                {warn.label}
                                                            </span>
                                                        )}
                                                        <span className={`px-2 py-1 rounded-md text-[9px] font-bold uppercase tracking-wider ${
                                                            ['APPROVED', 'LOCKED', 'COMPLETED'].includes(String(item.status || '').toUpperCase()) ? 'bg-green-100 dark:bg-green-900/30 text-green-700' :
                                                            String(item.status || '').toUpperCase() === 'VERIFIED' ? 'bg-cyan-100 dark:bg-cyan-900/30 text-cyan-700 dark:text-cyan-300' :
                                                            ['FLAGGED', 'REJECTED'].includes(String(item.status || '').toUpperCase()) ? 'bg-red-100 text-red-700' :
                                                            ['SUBMITTED', 'PENDING'].includes(String(item.status || '').toUpperCase()) ? 'bg-orange-100 dark:bg-orange-900/30 text-orange-700' :
                                                            'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
                                                        }`}>
                                                            {item.status}
                                                        </span>
                                                    </div>
                                                </div>
                                                <h4 className="text-[14px] font-bold text-slate-800 dark:text-slate-200 leading-snug pr-6 group-hover:text-blue-700 transition-colors line-clamp-3">
                                                    {item.ten_hang_muc || 'CHƯA CÓ TIÊU ĐỀ'}
                                                </h4>
                                            </div>
                                            
                                            <div className="flex flex-wrap items-center justify-between gap-2 mt-4 pt-4 border-t border-slate-100 dark:border-slate-800/80">
                                                <div className="flex items-center gap-2">
                                                    <div className="w-6 h-6 rounded-full bg-blue-50 dark:bg-slate-800/80 flex items-center justify-center border border-blue-100 dark:border-slate-700 shrink-0">
                                                        <UserIcon className="w-3 h-3 text-blue-500 dark:text-blue-400" />
                                                    </div>
                                                    <span className="text-[12px] font-semibold text-slate-600 dark:text-slate-400 dark:text-slate-500 truncate">{item.inspectorName || item.created_by || '---'}</span>
                                                </div>
                                                <span className="text-[11px] font-bold text-slate-400 dark:text-slate-500 shrink-0">
                                                    {formatDisplayDate(getImplementationDate(item))}
                                                </span>
                                            </div>
                                            
                                            {user.role === 'ADMIN' && (
                                                <div className="absolute top-1 right-1 min-w-[44px] min-h-[44px] flex items-center justify-center" onClick={(e) => e.stopPropagation()}>
                                                    <input 
                                                         type="checkbox"
                                                         checked={selectedIds.has(item.id)}
                                                         onChange={() => toggleSelect(item.id)}
                                                         className="w-5 h-5 rounded-md border-slate-300 dark:border-slate-600 text-blue-600 dark:text-blue-400 cursor-pointer shadow-sm"
                                                     />
                                                </div>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                )}
            </div>
        </div>

        {/* DESKTOP 4-COLUMN VIEW */}
        <div ref={desktopContainerRef} className="hidden md:flex flex-1 h-full w-full bg-white dark:bg-slate-900 divide-x divide-slate-200 dark:divide-slate-800 overflow-x-auto overflow-y-hidden text-sm">
            
            {/* COLUMN 1: DATES */}
            <div className="flex flex-col shrink-0 bg-slate-50 dark:bg-slate-800/50 relative" style={{ width: effectiveColSizes[0] }}>
                <div 
                    className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-blue-400 z-10 transition-colors" 
                    onMouseDown={startDrag(0)}
                />
                <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 shrink-0 flex items-center justify-between">
                    <h3 className="font-bold text-slate-700 dark:text-slate-300 tracking-tight text-xs uppercase font-mono tabular-nums">1. Ngày Tháng - {totalInspectionsCount}</h3>
                    {isDatesLoading && <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-500 dark:text-blue-400" />}
                </div>
                <div className="flex-1 overflow-y-auto no-scrollbar p-2 space-y-1">
                    {isDatesLoading && nestedDatesTree.tree.length === 0 ? (
                        <div className="space-y-2 p-1">
                            {[1, 2, 3, 4].map((s) => (
                                <div key={s} className="h-9 bg-slate-200/70 dark:bg-slate-700/50 rounded-lg animate-pulse" />
                            ))}
                        </div>
                    ) : datesError ? (
                        <div className="p-4 text-center space-y-2">
                            <p className="text-xs text-red-600 dark:text-red-400 font-medium">{datesError}</p>
                            <button
                                onClick={() => loadDates(getFilterArgs())}
                                className="min-h-[44px] lg:min-h-[36px] px-4 py-2 bg-blue-600 text-white rounded-xl text-xs font-semibold hover:bg-blue-700"
                            >
                                Thử lại
                            </button>
                        </div>
                    ) : nestedDatesTree.tree.length === 0 ? (
                        <div className="p-6 text-center text-xs text-slate-400 dark:text-slate-500">Không có dữ liệu ngày tháng</div>
                    ) : (
                        <>
                            <button
                                onClick={() => {
                                    setSelectedDateDesktop('ALL');
                                    setSelectedMonthDesktop(null);
                                    setSelectedProjectDesktop(null);
                                    setSelectedItemDesktop(null);
                                }}
                                className={`w-full min-h-[44px] lg:min-h-[36px] flex items-center justify-between text-left px-3 py-2 rounded-lg text-xs font-bold transition-colors mb-1 ${selectedDateDesktop === 'ALL' ? 'bg-blue-100 dark:bg-blue-900/30 text-blue-800 dark:text-blue-300' : 'text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200/80 dark:border-slate-700'}`}
                            >
                                <span>Tất cả</span>
                                <span className={`text-[10px] font-mono tabular-nums px-2 py-0.5 rounded ${selectedDateDesktop === 'ALL' ? 'bg-blue-200 dark:bg-blue-800 text-blue-900 dark:text-blue-100' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'}`}>
                                    {totalInspectionsCount}
                                </span>
                            </button>
                            {nestedDatesTree.tree.map(({ year, count, months }) => {
                                const isYearExpanded = expandedYears.has(year);
                                return (
                                    <div key={year} className="mb-1 space-y-1">
                                        <button 
                                            onClick={() => setExpandedYears(prev => {
                                                const next = new Set(prev);
                                                if (next.has(year)) next.delete(year); else next.add(year);
                                                return next;
                                            })}
                                            className="w-full min-h-[44px] lg:min-h-[36px] flex items-center justify-between text-left px-3 py-2 rounded-lg text-xs font-bold text-slate-800 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors"
                                        >
                                            <span>Năm {year}</span>
                                            <div className="flex items-center gap-2">
                                                <span className="text-[10px] font-mono tabular-nums bg-white dark:bg-slate-900 px-2 py-0.5 rounded text-slate-600 dark:text-slate-400">{count}</span>
                                                <ChevronDown className={`w-3.5 h-3.5 text-slate-500 dark:text-slate-400 transition-transform ${isYearExpanded ? 'rotate-180' : ''}`} />
                                            </div>
                                        </button>
                                        
                                        {isYearExpanded && months.map(({ month, count, dates }) => {
                                            const mKey = `${year}-${month}`;
                                            const isMonthSelected = selectedMonthDesktop?.year === parseInt(year, 10) && selectedMonthDesktop?.month === parseInt(month, 10) && !selectedDateDesktop;
                                            const isMonthExpanded = expandedMonths.has(mKey);
                                            return (
                                                <div key={mKey}>
                                                    <button 
                                                        onClick={() => {
                                                            setExpandedMonths(prev => {
                                                                const next = new Set(prev);
                                                                if (next.has(mKey)) next.delete(mKey); else next.add(mKey);
                                                                return next;
                                                            });
                                                            setSelectedDateDesktop(null);
                                                            setSelectedMonthDesktop({ year: parseInt(year, 10), month: parseInt(month, 10) });
                                                            setSelectedProjectDesktop(null);
                                                            setSelectedItemDesktop(null);
                                                        }}
                                                        className={`w-full min-h-[44px] lg:min-h-[34px] flex items-center justify-between text-left px-3 py-2 lg:py-1.5 ml-2 mt-1 rounded-lg text-xs font-semibold transition-colors ${isMonthSelected ? 'bg-blue-100 dark:bg-blue-900/30 text-blue-800 dark:text-blue-300' : 'text-slate-600 dark:text-slate-400 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800/50'}`}
                                                    >
                                                        <span>Tháng {month}</span>
                                                        <div className="flex items-center gap-2">
                                                            <span className={`text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded ${isMonthSelected ? 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400' : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'}`}>{count}</span>
                                                            <ChevronRight className={`w-3.5 h-3.5 shrink-0 transition-transform ${isMonthExpanded ? 'rotate-90' : ''} ${isMonthSelected ? 'text-blue-500 dark:text-blue-400' : 'text-slate-400 dark:text-slate-500'}`} />
                                                        </div>
                                                    </button>
                                                    
                                                    {isMonthExpanded && dates.map(({ dateKey, count }) => {
                                                        const isDateSelected = selectedDateDesktop === dateKey;
                                                        return (
                                                            <button 
                                                                key={dateKey}
                                                                onClick={() => {
                                                                    setSelectedDateDesktop(dateKey);
                                                                    setSelectedMonthDesktop({ year: parseInt(year, 10), month: parseInt(month, 10) });
                                                                    setSelectedProjectDesktop(null);
                                                                    setSelectedItemDesktop(null);
                                                                }}
                                                                className={`w-full min-h-[44px] lg:min-h-[32px] flex items-center justify-between text-left px-3 py-2 lg:py-1 ml-6 mt-1 rounded-lg text-xs lg:text-[11px] font-medium transition-colors ${isDateSelected ? 'bg-blue-600 text-white font-bold shadow-sm' : 'text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'}`}
                                                                style={{ width: 'calc(100% - 1.5rem)' }}
                                                            >
                                                                <span>{dateKey.substring(0, 5)}</span>
                                                                <span className={`text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded ${isDateSelected ? 'bg-blue-700 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'}`}>{count}</span>
                                                            </button>
                                                        );
                                                    })}
                                                </div>
                                            );
                                        })}
                                    </div>
                                );
                            })}
                        </>
                    )}
                </div>
            </div>

            {/* COLUMN 2: PROJECTS */}
            <div className="flex flex-col shrink-0 bg-white dark:bg-slate-900 relative" style={{ width: effectiveColSizes[1] }}>
                <div 
                    className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-blue-400 z-10 transition-colors" 
                    onMouseDown={startDrag(1)}
                />
                <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-700 shrink-0 flex items-center justify-between">
                    <h3 className="font-bold text-slate-700 dark:text-slate-300 tracking-tight text-xs uppercase font-mono tabular-nums">
                        2. Công Trình / Dự Án {!canShowCol2Projects ? '' : `- ${desktopProjectsList.length}`}
                    </h3>
                    {isProjectsLoading && <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-500 dark:text-blue-400" />}
                </div>
                <div className="flex-1 overflow-y-auto no-scrollbar p-2 space-y-1">
                    {!canShowCol2Projects ? (
                        <div className="flex flex-col items-center justify-center h-full text-slate-400 dark:text-slate-500 p-4 text-center">
                            <CalendarDays className="w-8 h-8 mb-2 opacity-20" />
                            <p className="text-[11px] font-medium">Vui lòng chọn <br/><strong>Ngày / Tháng</strong> ở cột 1</p>
                        </div>
                    ) : isProjectsLoading && desktopProjectsList.length === 0 ? (
                        <div className="space-y-2 p-1">
                            {[1, 2, 3, 4, 5].map((s) => (
                                <div key={s} className="h-12 bg-slate-100 dark:bg-slate-800 rounded-lg animate-pulse" />
                            ))}
                        </div>
                    ) : projectsError ? (
                        <div className="p-4 text-center space-y-2">
                            <p className="text-xs text-red-600 dark:text-red-400 font-medium">{projectsError}</p>
                            <button
                                onClick={() => loadProjects(getFilterArgs(), selectedDateDesktop, selectedMonthDesktop)}
                                className="min-h-[44px] lg:min-h-[36px] px-4 py-2 bg-blue-600 text-white rounded-xl text-xs font-semibold hover:bg-blue-700"
                            >
                                Thử lại
                            </button>
                        </div>
                    ) : desktopProjectsList.length === 0 ? (
                        <div className="p-4 text-center text-[11px] text-slate-400 dark:text-slate-500">Không có dự án</div>
                    ) : (
                        <>
                            {/* TẤT CẢ DỰ ÁN */}
                            <button 
                                onClick={() => {
                                    setSelectedProjectDesktop('ALL');
                                    setSelectedItemDesktop(null);
                                }}
                                className={`w-full min-h-[44px] flex flex-col justify-center text-left px-3 py-2 rounded-lg transition-colors mb-1 ${selectedProjectDesktop === 'ALL' ? 'bg-blue-100 dark:bg-blue-900/30' : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'}`}
                            >
                                <div className="flex items-center justify-between w-full">
                                    <div className="flex flex-col min-w-0 pr-2">
                                        <span className={`text-xs font-bold ${selectedProjectDesktop === 'ALL' ? 'text-blue-900 dark:text-blue-200' : 'text-slate-700 dark:text-slate-300'}`}>TẤT CẢ DỰ ÁN</span>
                                        <span className="text-[10px] text-slate-500 dark:text-slate-400">Xem toàn bộ hạng mục</span>
                                    </div>
                                    <span className={`text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded-sm font-bold ${selectedProjectDesktop === 'ALL' ? 'bg-blue-200 text-blue-800' : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'}`}>
                                        {allProjectsTotalCount}
                                    </span>
                                </div>
                            </button>

                            {desktopProjectsList.map((p, idx) => {
                                const projCode = p.ma_ct || '__UNASSIGNED__';
                                const isSelected = selectedProjectDesktop === projCode;
                                return (
                                    <button 
                                        key={`${projCode}_${idx}`}
                                        onClick={() => {
                                            setSelectedProjectDesktop(projCode);
                                            setSelectedItemDesktop(null);
                                        }}
                                        className={`w-full flex flex-col text-left px-3 py-2 rounded-lg transition-colors ${isSelected ? 'bg-blue-100 dark:bg-blue-900/30' : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'}`}
                                    >
                                        <div className="flex items-center justify-between w-full">
                                            <div className="flex flex-col min-w-0 pr-2">
                                                <span className={`text-xs font-bold line-clamp-2 ${isSelected ? 'text-blue-900 dark:text-blue-200' : 'text-slate-700 dark:text-slate-300'}`}>{p.ten_ct || 'CHƯA RÕ TÊN DỰ ÁN'}</span>
                                                <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400 font-medium">{p.ma_ct || 'CHƯA GÁN MÃ DỰ ÁN'}</span>
                                            </div>
                                            <span className={`text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded-sm font-bold ${isSelected ? 'bg-blue-200 text-blue-800' : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'}`}>{p.count}</span>
                                        </div>
                                    </button>
                                );
                            })}
                        </>
                    )}
                </div>
            </div>

            {/* COLUMN 3: ITEMS */}
            <div className="flex flex-col shrink-0 bg-[#f8fafc] dark:bg-slate-900/50 relative" style={{ width: effectiveColSizes[2] }}>
                <div 
                    className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-blue-400 z-10 transition-colors" 
                    onMouseDown={startDrag(2)}
                />
                <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-700 shrink-0 flex items-center justify-between">
                    <h3 className="font-bold text-slate-700 dark:text-slate-300 tracking-tight text-xs uppercase font-mono tabular-nums">
                        {searchTerm ? 'Kết quả tìm kiếm' : '3. Hạng Mục'} {selectedProjectDesktop !== null || searchTerm ? `- ${desktopItems.length}${itemsTotalDesktop > desktopItems.length ? `/${itemsTotalDesktop}` : ''} Phiếu` : ''}
                    </h3>
                    {isItemsLoading && <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-500 dark:text-blue-400" />}
                </div>
                <div className="flex-1 overflow-y-auto no-scrollbar p-0">
                    {!searchTerm && selectedProjectDesktop === null ? (
                        <div className="flex flex-col items-center justify-center h-full text-slate-400 dark:text-slate-500 p-4 text-center">
                            <Building2 className="w-8 h-8 mb-2 opacity-20" />
                            <p className="text-[11px] font-medium">Vui lòng chọn <br/><strong>Công trình / Dự án</strong> ở cột 2</p>
                        </div>
                    ) : itemsError ? (
                        <div className="p-6 text-center space-y-2">
                            <p className="text-xs text-red-600 dark:text-red-400 font-medium">{itemsError}</p>
                        </div>
                    ) : (isItemsLoading && desktopItems.length === 0) ? (
                        <div className="space-y-2 p-3">
                            {[1, 2, 3, 4, 5].map((s) => (
                                <div key={s} className="h-20 bg-white dark:bg-slate-800 rounded-xl border border-slate-200 dark:border-slate-700 animate-pulse" />
                            ))}
                        </div>
                    ) : desktopItems.length === 0 ? (
                        <div className="p-8 text-center text-slate-400 dark:text-slate-500 text-xs">Không có hạng mục nào</div>
                    ) : (
                        <div className="divide-y divide-slate-100 dark:divide-slate-800">
                            {desktopItems.map(item => {
                                const warn = getWarningConfig(item);
                                const isSelected = selectedItemDesktop?.id === item.id;
                                return (
                                    <div 
                                        key={item.id}
                                        onClick={() => handleSelectItemDesktop(item)}
                                        className={`p-3.5 hover:bg-blue-50/80 dark:hover:bg-slate-800/80 cursor-pointer transition-all relative ${
                                            isSelected 
                                                ? 'bg-blue-50/90 dark:bg-blue-950/40 before:absolute before:left-0 before:top-0 before:bottom-0 before:w-1.5 before:bg-blue-600' 
                                                : warn 
                                                    ? `${warn.bg} before:absolute before:left-0 before:top-0 before:bottom-0 before:w-1.5 ${warn.accent}` 
                                                    : 'bg-white dark:bg-slate-900'
                                        }`}
                                    >
                                        <div className="flex justify-between items-start gap-2 mb-1.5">
                                            <h4 className="font-bold text-slate-800 dark:text-slate-200 text-xs leading-snug line-clamp-2 pr-6">
                                                {(item.type === 'IQC' || item.type === 'SQC_VT') 
                                                    ? (item.ten_hang_muc || 'CHƯA CÓ TIÊU ĐỀ')
                                                    : (item.ten_hang_muc || 'CHƯA CÓ TIÊU ĐỀ')}
                                            </h4>
                                        </div>
                                        <div className="flex flex-col gap-1 text-[10px] text-slate-500 dark:text-slate-400 font-medium">
                                            <div className="flex items-center gap-1.5 flex-wrap">
                                                {isSqcAatnFactoryMode(item) && (
                                                    <span className="inline-flex items-center gap-1 text-teal-700 dark:text-teal-300 bg-teal-50 dark:bg-teal-950/60 border border-teal-200 dark:border-teal-800 px-1.5 py-0.5 rounded text-[10px] font-bold">
                                                        <Factory className="w-2.5 h-2.5 shrink-0" />
                                                        Tại nhà máy AATN{resolveSqcAatnWorkshopLabel(item, workshops) ? ` · ${resolveSqcAatnWorkshopLabel(item, workshops)}` : ''}
                                                    </span>
                                                )}
                                                {(item.po_number || item.poNumber || item.pr_number || item.prNumber) && (
                                                    <span className="font-mono text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-900/40 border border-blue-200 dark:border-blue-800 px-1.5 py-0.5 rounded text-[10px] font-bold">
                                                        PO: {item.po_number || item.poNumber || item.pr_number || item.prNumber}
                                                    </span>
                                                )}
                                                <span className="font-mono text-slate-700 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 rounded text-[10px]">{
                                                    (item.type === 'PQC') ? (item.ma_nha_may || item.headcode || '---') :
                                                    (item.ma_ct || item.ma_nha_may || item.headcode || '---')
                                                }</span>
                                            </div>
                                            <div className="flex items-center gap-1 text-[9px]">
                                                <span className="text-blue-600 dark:text-blue-400 font-bold">{item.inspectorName || item.created_by || '---'}</span>
                                            </div>
                                            <div className="flex items-center gap-1.5 flex-wrap mt-0.5">
                                                <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider ${
                                                    ['APPROVED', 'LOCKED', 'COMPLETED'].includes(String(item.status || '').toUpperCase()) ? 'bg-green-100 dark:bg-green-900/30 text-green-700' :
                                                    String(item.status || '').toUpperCase() === 'VERIFIED' ? 'bg-cyan-100 dark:bg-cyan-900/30 text-cyan-700 dark:text-cyan-300' :
                                                    ['FLAGGED', 'REJECTED'].includes(String(item.status || '').toUpperCase()) ? 'bg-red-100 text-red-700' :
                                                    ['SUBMITTED', 'PENDING'].includes(String(item.status || '').toUpperCase()) ? 'bg-orange-100 dark:bg-orange-900/30 text-orange-700' :
                                                    'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
                                                }`}>
                                                    {item.status}
                                                </span>
                                                {warn && (
                                                    <span className={`px-1.5 py-0.5 rounded text-[8px] font-black uppercase flex items-center gap-1 animate-pulse ${warn.badgeBg} ${warn.badgeText}`}>
                                                        <Clock className="w-2.5 h-2.5" />
                                                        {warn.label}
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                        <div className="mt-2 flex gap-2 items-center justify-between">
                                              <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase border shadow-sm ${MODULE_CONFIG[item.type || 'PQC']?.bg} ${MODULE_CONFIG[item.type || 'PQC']?.color}`}>{item.type || 'PQC'}</span>
                                              <span className="text-[10px] text-slate-400 dark:text-slate-500 font-medium font-mono">{formatDisplayDate(getImplementationDate(item))}</span>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            </div>

            {/* COLUMN 4: DETAIL */}
            <div className="flex flex-1 flex-col bg-white dark:bg-slate-900 overflow-hidden relative min-w-[260px]">
                <div 
                    className="hidden" 
                    onMouseDown={startDrag(3)}
                />
                <div className="px-4 lg:px-6 py-3 border-b border-slate-200 dark:border-slate-700 shrink-0 bg-white dark:bg-slate-900 flex justify-between items-center gap-2">
                    <h3 className="font-bold text-slate-700 dark:text-slate-300 tracking-tight text-xs uppercase truncate">4. Chi Tiết Hạng Mục</h3>
                    {selectedItemDesktop && (
                        <button onClick={() => onSelect(selectedItemDesktop.id)} className="min-h-[44px] lg:min-h-[36px] px-3.5 py-2 bg-blue-100 dark:bg-blue-900/30 text-blue-700 text-xs lg:text-[11px] font-bold rounded-xl hover:bg-blue-200 transition-colors flex items-center gap-1.5 shrink-0">
                            MỞ ĐẦY ĐỦ <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                    )}
                </div>
                <div className="flex-1 overflow-y-auto no-scrollbar p-4 lg:p-6 pb-24 bg-slate-50 dark:bg-slate-800/30">
                    {!selectedItemDesktop ? (
                        <div className="flex flex-col items-center justify-center h-full text-slate-400 dark:text-slate-500">
                            <Info className="w-12 h-12 mb-4 opacity-20" />
                            <p className="text-sm font-medium">Chọn một hạng mục để xem chi tiết</p>
                        </div>
                    ) : isLoadingDetail ? (
                        <div className="flex flex-col items-center justify-center h-full text-slate-400 dark:text-slate-500">
                            <Loader2 className="w-8 h-8 mb-4 animate-spin text-blue-500 dark:text-blue-400" />
                            <p className="text-sm font-medium text-slate-500 dark:text-slate-400 dark:text-slate-500">Đang tải dữ liệu chi tiết...</p>
                        </div>
                    ) : (
                        <div className="max-w-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-sm p-8 space-y-6">
                            <div className="pb-4 border-b border-slate-100 dark:border-slate-800">
                                <p className="text-[13px] font-bold text-blue-600 dark:text-blue-400 uppercase tracking-wide mb-1">
                                    {(selectedItemDesktop.type === 'IQC' || selectedItemDesktop.type === 'SQC_VT') ? (selectedItemDesktop.materials?.[0]?.projectName || selectedItemDesktop.ten_ct || '---') : (selectedItemDesktop.ten_ct || '---')}
                                </p>
                                <h2 className="text-xl font-bold text-slate-900 dark:text-slate-100 leading-snug">
                                    {(selectedItemDesktop.type === 'IQC' || selectedItemDesktop.type === 'SQC_VT') 
                                                ? (selectedItemDesktop.materials?.[0]?.name || selectedItemDesktop.ten_hang_muc || 'CHƯA CÓ TIÊU ĐỀ')
                                                : (selectedItemDesktop.ten_hang_muc || 'CHƯA CÓ TIÊU ĐỀ')}
                                </h2>
                                <div className="mt-3 flex items-center gap-2 flex-wrap">
                                    <span className={`px-2.5 py-1 rounded-md text-xs font-bold uppercase ${['APPROVED', 'LOCKED', 'COMPLETED'].includes(String(selectedItemDesktop.status || '').toUpperCase()) ? 'bg-green-100 dark:bg-green-900/30 text-green-700' : String(selectedItemDesktop.status || '').toUpperCase() === 'VERIFIED' ? 'bg-cyan-100 dark:bg-cyan-900/30 text-cyan-700 dark:text-cyan-300' : ['FLAGGED', 'REJECTED'].includes(String(selectedItemDesktop.status || '').toUpperCase()) ? 'bg-red-100 text-red-700' : ['SUBMITTED', 'PENDING'].includes(String(selectedItemDesktop.status || '').toUpperCase()) ? 'bg-orange-100 dark:bg-orange-900/30 text-orange-700' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 dark:text-slate-500'}`}>{selectedItemDesktop.status}</span>
                                    <span className={`px-2.5 py-1 rounded-md text-xs font-bold uppercase ${MODULE_CONFIG[selectedItemDesktop.type || 'PQC']?.bg} ${MODULE_CONFIG[selectedItemDesktop.type || 'PQC']?.color}`}>{selectedItemDesktop.type}</span>
                                    {isSqcAatnFactoryMode(selectedItemDesktop) && (
                                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-bold text-teal-700 dark:text-teal-300 bg-teal-50 dark:bg-teal-950/60 border border-teal-200 dark:border-teal-800">
                                            <Factory className="w-3.5 h-3.5 shrink-0" />
                                            Tại nhà máy AATN
                                        </span>
                                    )}
                                    {(selectedItemDesktop.po_number || selectedItemDesktop.poNumber || selectedItemDesktop.pr_number || selectedItemDesktop.prNumber) && (
                                        <span className="px-2.5 py-1 rounded-md text-xs font-mono font-bold text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-900/40 border border-blue-200 dark:border-blue-800">
                                            Số PO/PR: {selectedItemDesktop.po_number || selectedItemDesktop.poNumber || selectedItemDesktop.pr_number || selectedItemDesktop.prNumber}
                                        </span>
                                    )}
                                    <span className="text-sm font-bold text-slate-700 dark:text-slate-300 border-l border-slate-300 dark:border-slate-600 pl-2">
                                        {selectedItemDesktop.ma_ct || selectedItemDesktop.ma_nha_may || selectedItemDesktop.headcode || '---'}
                                    </span>
                                </div>
                            </div>
                            
                            <div className="grid grid-cols-1 gap-y-5">
                                <div className="grid grid-cols-2 gap-4">
                                    <div>
                                        <label className="text-[11px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest block mb-1">Số PO / PR:</label>
                                        <p className="text-[14px] font-mono font-bold text-blue-600 dark:text-blue-400">{selectedItemDesktop.po_number || selectedItemDesktop.poNumber || selectedItemDesktop.pr_number || selectedItemDesktop.prNumber || '---'}</p>
                                    </div>
                                    <div>
                                        <label className="text-[11px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest block mb-1">Mã Công Trình / Dự Án:</label>
                                        <p className="text-[14px] font-mono font-medium text-slate-800 dark:text-slate-200">{selectedItemDesktop.ma_ct || '---'}</p>
                                    </div>
                                </div>

                                <div className="grid grid-cols-2 gap-4">
                                    <div>
                                        <label className="text-[11px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest block mb-1">
                                            {isSqcAatnFactoryMode(selectedItemDesktop) ? 'Nơi Nghiệm Thu / Xưởng AATN:' : 'Xưởng Sản Xuất:'}
                                        </label>
                                        <p className="text-[14px] font-medium text-slate-800 dark:text-slate-200">
                                            {isSqcAatnFactoryMode(selectedItemDesktop)
                                              ? `Tại nhà máy AATN${resolveSqcAatnWorkshopLabel(selectedItemDesktop, workshops) ? ` · ${resolveSqcAatnWorkshopLabel(selectedItemDesktop, workshops)}` : ''}`
                                              : (workshopLabels[selectedItemDesktop.workshop || ''] || selectedItemDesktop.workshop || '---')}
                                        </p>
                                    </div>
                                    <div>
                                        <label className="text-[11px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest block mb-1">Công Đoạn Kiểm Tra:</label>
                                        <p className="text-[14px] font-medium text-slate-800 dark:text-slate-200">{selectedItemDesktop.inspectionStage || selectedItemDesktop.type || '---'} {selectedItemDesktop.subStage ? `(${selectedItemDesktop.subStage})` : ''}</p>
                                    </div>
                                </div>
                                
                                <div className="grid grid-cols-2 gap-4">
                                    <div>
                                        <label className="text-[11px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest block mb-1">Người Kiểm Tra:</label>
                                        <p className="text-[14px] font-medium text-slate-800 dark:text-slate-200">{selectedItemDesktop.inspectorName || '---'}</p>
                                    </div>
                                    {selectedItemDesktop.supplier && (
                                        <div>
                                            <label className="text-[11px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest block mb-1">Nhà Cung Cấp:</label>
                                            <p className="text-[14px] font-medium text-slate-800 dark:text-slate-200">{selectedItemDesktop.supplier}</p>
                                        </div>
                                    )}
                                </div>

                                {(()=>{
                                    let so_luong_ipo = selectedItemDesktop.so_luong_ipo;
                                    let dvt = selectedItemDesktop.dvt;
                                    let inspectedQuantity = selectedItemDesktop.inspectedQuantity;
                                    let passedQuantity = selectedItemDesktop.passedQuantity;
                                    let failedQuantity = selectedItemDesktop.failedQuantity;
                                    
                                    if ((selectedItemDesktop.type === 'IQC' || selectedItemDesktop.type === 'SQC_VT') && selectedItemDesktop.materials && selectedItemDesktop.materials.length > 0) {
                                        so_luong_ipo = selectedItemDesktop.materials[0].orderQty ?? so_luong_ipo;
                                        dvt = selectedItemDesktop.materials[0].unit || dvt;
                                        inspectedQuantity = selectedItemDesktop.materials[0].inspectQty ?? inspectedQuantity;
                                        passedQuantity = selectedItemDesktop.materials[0].passQty ?? passedQuantity;
                                        failedQuantity = selectedItemDesktop.materials[0].failQty ?? failedQuantity;
                                    }

                                    return (
                                        <div className="flex flex-wrap items-center justify-between gap-3 bg-slate-50 dark:bg-slate-800/50 p-4 rounded-xl border border-slate-100 dark:border-slate-800">
                                            <div className="min-w-[80px]">
                                                <label className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest block mb-1 whitespace-nowrap">SL Đơn Hàng</label>
                                                <p className="text-[13px] font-medium text-slate-800 dark:text-slate-200 truncate">{so_luong_ipo ?? '---'}</p>
                                            </div>
                                            <div className="min-w-[40px]">
                                                <label className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest block mb-1 whitespace-nowrap">ĐVT</label>
                                                <p className="text-[13px] font-medium text-slate-800 dark:text-slate-200 truncate">{dvt || 'PCS'}</p>
                                            </div>
                                            <div className="min-w-[60px]">
                                                <label className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest block mb-1 whitespace-nowrap">SL Kiểm</label>
                                                <p className="text-[13px] font-bold text-blue-600 dark:text-blue-400 truncate">{inspectedQuantity ?? '---'}</p>
                                            </div>
                                            <div className="min-w-[40px]">
                                                <label className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest block mb-1 whitespace-nowrap">Pass</label>
                                                <p className="text-[13px] font-bold text-green-600 dark:text-green-500 truncate">{passedQuantity ?? '0'}</p>
                                            </div>
                                            <div className="min-w-[40px]">
                                                <label className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest block mb-1 whitespace-nowrap">Fail</label>
                                                <p className="text-[13px] font-bold text-red-600 dark:text-red-400 truncate">{failedQuantity ?? '0'}</p>
                                            </div>
                                            <div className="min-w-[50px]">
                                                <label className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest block mb-1 whitespace-nowrap">% Pass</label>
                                                <p className="text-[13px] font-bold text-green-600 dark:text-green-500 truncate">{parseFloat(inspectedQuantity?.toString() || '0') > 0 ? ((parseFloat(passedQuantity?.toString() || '0') / parseFloat(inspectedQuantity?.toString() || '0')) * 100).toFixed(1) + '%' : '---'}</p>
                                            </div>
                                            <div className="min-w-[50px]">
                                                <label className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest block mb-1 whitespace-nowrap">% Fail</label>
                                                <p className="text-[13px] font-bold text-red-600 dark:text-red-400 truncate">{parseFloat(inspectedQuantity?.toString() || '0') > 0 ? ((parseFloat(failedQuantity?.toString() || '0') / parseFloat(inspectedQuantity?.toString() || '0')) * 100).toFixed(1) + '%' : '---'}</p>
                                            </div>
                                        </div>
                                    );
                                })()}

                                <LinkedBookingsBadgeBar
                                    inspection={selectedItemDesktop}
                                    currentUser={user}
                                    onViewInspection={onSelect}
                                    onInspectionUpdated={(updated) => {
                                      setSelectedItemDesktop(updated);
                                      setLazyLoadedItems(prev => prev.map(item => item.id === updated.id ? updated : item));
                                    }}
                                    compact
                                />
                                <TraceabilityPanel
                                    inspection={selectedItemDesktop}
                                    user={user}
                                    variant="embedded"
                                    compact
                                    onViewInspection={onSelect}
                                />
                            </div>

                            {(selectedItemDesktop.images && selectedItemDesktop.images.length > 0) ? (
                                <div className="pt-4 border-t border-slate-100 dark:border-slate-800">
                                    <label className="text-[11px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest block mb-3">Hình Ảnh Sản Phẩm ({selectedItemDesktop.images.length})</label>
                                    <div className="flex gap-2 overflow-x-auto no-scrollbar pb-2">
                                            {selectedItemDesktop.images.map((img: any, i: number) => {
                                                const extractSrc = (val: any) => {
                                                    if (!val) return '';
                                                    if (typeof val === 'string') return val;
                                                    return val.url || val.url_hd || val.url_thumbnail || val.file_url || val.fileUrl || val.image_url || val.drive_url || val.id || val.fileId || '';
                                                };
                                                const src = extractSrc(img);
                                                return (
                                                    <div key={i} className="relative group cursor-pointer shrink-0" onClick={() => {
                                                        const formattedImages = selectedItemDesktop.images?.map((im: any) => extractSrc(im)) || [];
                                                        setLightboxState({ images: formattedImages, index: i });
                                                    }}>
                                                        <ProxyImage 
                                                            src={src} 
                                                            alt="Product image" 
                                                            className="w-24 h-24 rounded-lg object-cover border border-slate-200 dark:border-slate-700 shadow-sm shrink-0" 
                                                            showTimestamp={true}
                                                            timestamp={typeof img === 'object' ? (img.created_at || selectedItemDesktop.date) : selectedItemDesktop.date}
                                                        />
                                                        <div className="pointer-events-none z-0 absolute inset-0 bg-black/20 opacity-0 group-hover:opacity-100 transition-opacity rounded-lg flex items-center justify-center">
                                                            <Maximize2 className="w-5 h-5 text-white drop-shadow" />
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                    </div>
                                </div>
                            ) : (
                                <div className="pt-4 border-t border-slate-100 dark:border-slate-800">
                                    <label className="text-[11px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest block mb-3">Hình Ảnh Sản Phẩm</label>
                                    <div className="h-24 rounded-lg border border-dashed border-slate-200 dark:border-slate-700 flex flex-col items-center justify-center bg-slate-50 dark:bg-slate-800/50 text-slate-400 dark:text-slate-500">
                                        <ImageIcon className="w-6 h-6 mb-1 opacity-50" />
                                        <span className="text-xs">Không có ảnh</span>
                                    </div>
                                </div>
                            )}

                        </div>
                    )}
                </div>
            </div>

        </div>

      </div>

      {lightboxState && (
          <div className="fixed inset-0 z-[300] bg-black/90 backdrop-blur-xl flex flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] overflow-hidden transition-all">
              <div className="flex justify-between items-center px-4 py-2 text-white/50 shrink-0">
                  <div className="text-xs font-bold tracking-widest">{lightboxState.index + 1} / {lightboxState.images.length}</div>
                  <button onClick={() => setLightboxState(null)} aria-label="Đóng" className="min-w-[44px] min-h-[44px] sm:min-w-[36px] sm:min-h-[36px] hover:bg-white/10 rounded-full transition-colors flex items-center justify-center">
                      <X className="w-6 h-6 text-white"/>
                  </button>
              </div>
              <div className="flex-1 min-h-0 relative flex items-center justify-center p-4">
                  <img src={getProxyImageUrl(lightboxState.images[lightboxState.index])} className="max-w-full max-h-full object-contain rounded-lg" referrerPolicy="no-referrer" />
                  {lightboxState.index > 0 && (
                      <button onClick={() => setLightboxState({ ...lightboxState, index: lightboxState.index - 1 })} className="absolute left-4 min-w-[44px] min-h-[44px] p-3 bg-black/50 hover:bg-white/10 text-white rounded-full backdrop-blur-md transition-colors flex items-center justify-center">
                          <ChevronLeft className="w-6 h-6" />
                      </button>
                  )}
                  {lightboxState.index < lightboxState.images.length - 1 && (
                      <button onClick={() => setLightboxState({ ...lightboxState, index: lightboxState.index + 1 })} className="absolute right-4 min-w-[44px] min-h-[44px] p-3 bg-black/50 hover:bg-white/10 text-white rounded-full backdrop-blur-md transition-colors flex items-center justify-center">
                          <ChevronRight className="w-6 h-6" />
                      </button>
                  )}
              </div>
          </div>
      )}

      <ConfirmDialog
        open={confirmBulkDeleteOpen}
        title="Xóa hàng loạt phiếu kiểm tra"
        message={`Bạn có chắc chắn muốn chuyển ${selectedIds.size} phiếu đã chọn vào Thùng rác?`}
        variant="danger"
        confirmLabel="Xác nhận xóa"
        cancelLabel="Hủy"
        isLoading={isBulkDeleting}
        onConfirm={executeBulkDelete}
        onCancel={() => !isBulkDeleting && setConfirmBulkDeleteOpen(false)}
      />

    </div>
  );
};
