import { getProxyImageUrl } from '../src/utils';

import React, { useState, useRef, useEffect, useMemo } from 'react';
import { Inspection, CheckItem, CheckStatus, InspectionStatus, User, MaterialIQC, ModuleId, SupportingDoc, Material, SubcontractorBooking } from '../types';
import { 
  Save, X, Box, FileText, QrCode, Loader2, Building2, 
  Calendar, PenTool, Eraser, Plus, Trash2, 
  Camera, Image as ImageIcon, ClipboardList, ChevronDown, 
  ChevronUp, History, FileCheck, Search, AlertCircle, MapPin, Locate,
  CheckSquare, Square, Info, ShieldCheck, CheckCircle, AlertTriangle, AlertOctagon
} from 'lucide-react';
import { fetchPlans, uploadQMSImage, uploadQMSImagesBatch, preprocessInspectionPayloadForStorage, fetchMaterialsByPoCodes } from '../services/apiService';
import { QRScannerModal } from './QRScannerModal';
import { ImageEditorModal } from './ImageEditorModal';
import { PersistenceService } from '../services/persistenceService';
import {
  sanitizeDecimalInput,
  parseQty,
  subQty,
  sumQty,
  compareQty,
  isQtySumEqual,
  calcQtyRatePercent,
  normalizePayloadQuantities,
} from '../src/utils/quantityMath';

interface InspectionFormProps {
  initialData?: Partial<Inspection>;
  onSave: (inspection: Inspection) => Promise<void>;
  onCancel: () => void;
  inspections: Inspection[];
  user: User;
  templates: Record<string, CheckItem[]>;
}

const SUPPORTING_DOC_TEMPLATES = [
    "Bản vẽ có chữ ký xác nhận",
    "Spec",
    "Chứng nhận test nguyên vật liệu",
    "Rập cỡ có chữ ký xác nhận",
    "Mẫu màu",
    "Phiếu thông tin chi tiết các yêu cầu đặt mua nguyên vật liệu",
    "Mẫu đối chứng"
];

const UNIT_OPTIONS = ["PCS", "M2", "M3", "MÉT", "CHAI", "LỌ", "THÙNG", "PHUY", "FIT", "TUÝP", "BỘ", "CẶP", "KG", "LÍT"];

import { SignaturePad } from './SignaturePad';
import { Combobox, ConfirmDialog, FormAlertBanner, FormAlertState, extractFormErrorMessage } from '../src/components/qms';
import { BookingReferenceDocsCard } from './BookingReferenceDocsCard';
import { BookingSelectorField } from './BookingSelectorField';
import { buildSqcPrefillFromBooking, mapMaterialRowsToSqc } from '../src/utils/bookingDocuments';
import { splitPoTokens } from '../src/utils/poTokens';
import {
  buildGroupTemplateItems,
  mergeMissingGroupTemplateItems,
  normalizeMaterialsForForm,
  resolveMatchedTemplateCategory,
  sanitizeMaterialInspectionPayloadForSave,
} from '../src/utils/materialChecklistHelpers';

export const InspectionFormSQC_VT: React.FC<InspectionFormProps> = ({ initialData, onSave, onCancel, inspections, user, templates }) => {
  const [formData, setFormData] = useState<Partial<Inspection>>({
    id: initialData?.id || `SQC-VT-${Date.now()}`,
    type: 'SQC_VT' as ModuleId,
    date: new Date().toISOString().split('T')[0],
    status: InspectionStatus.DRAFT,
    supportingDocs: initialData?.supportingDocs || SUPPORTING_DOC_TEMPLATES.map(name => ({ id: `doc_${Math.random()}`, name, verified: false })),
    inspectorName: initialData?.inspectorName || user.name,
    po_number: initialData?.po_number || '', 
    ma_ct: initialData?.ma_ct || '',
    supplier: initialData?.supplier || '',
    supplierAddress: initialData?.supplierAddress || '',
    location: initialData?.location || '',
    reportImages: initialData?.reportImages || [],
    deliveryNoteImages: initialData?.deliveryNoteImages || [],
    images: initialData?.images || [], 
    summary: initialData?.summary || '',
    ...initialData,
    materials: normalizeMaterialsForForm(initialData?.materials || []),
    items: [],
  });

  const [isSaving, setIsSaving] = useState(false);
  const [isGettingLocation, setIsGettingLocation] = useState(false);
  const [isLookupLoading, setIsLookupLoading] = useState(false);
  const [showScanner, setShowScanner] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [expandedMaterial, setExpandedMaterial] = useState<string | null>(null);
  const [isProcessingImages, setIsProcessingImages] = useState(false);
  const [imageUploadProgress, setImageUploadProgress] = useState<number | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [hasDraft, setHasDraft] = useState(false);
  const [newDocName, setNewDocName] = useState('');
  const [categorySearch, setCategorySearch] = useState('');
  const [matSearch, setMatSearch] = useState('');
  const [matSearchInput, setMatSearchInput] = useState('');
  const [deleteMatIdx, setDeleteMatIdx] = useState<number | null>(null);
  const [pendingBookingPrefill, setPendingBookingPrefill] = useState<Partial<Inspection> | null>(null);
  const [formAlert, setFormAlert] = useState<FormAlertState | null>(null);

  const applyBookingPrefill = (prefill: Partial<Inspection>, overwriteMaterials: boolean) => {
      setFormData(prev => {
          const existingDocs = prev.supportingDocs || [];
          const incomingDocs = Array.isArray(prefill.supportingDocs) ? prefill.supportingDocs : [];
          const mergedDocs = [...existingDocs];
          for (const d of incomingDocs) {
              if (!mergedDocs.some(ed => ed.url && d.url && ed.url === d.url)) {
                  mergedDocs.push(d as any);
              }
          }
          return {
              ...prev,
              booking_id: prefill.booking_id,
              booking_code: prefill.booking_code,
              po_number: prefill.po_number || prev.po_number,
              ma_ct: prefill.ma_ct || prev.ma_ct,
              ten_ct: prefill.ten_ct || prev.ten_ct,
              supplier: prefill.supplier || prev.supplier,
              supplierName: prefill.supplierName || prev.supplierName,
              ma_nha_may: prefill.ma_nha_may || prev.ma_nha_may,
              workshop: prefill.workshop || prev.workshop,
              supplierAddress: prefill.supplierAddress || prev.supplierAddress,
              location: prefill.location || prev.location,
              dia_chi_xuong: prefill.dia_chi_xuong || prev.dia_chi_xuong,
              nguoi_lien_he: prefill.nguoi_lien_he || prev.nguoi_lien_he,
              so_dien_thoai: prefill.so_dien_thoai || prev.so_dien_thoai,
              date: prefill.date || prev.date,
              supportingDocs: mergedDocs,
              referenceDocs: prefill.referenceDocs || prev.referenceDocs,
              drawingImages: prefill.drawingImages && prefill.drawingImages.length > 0 ? prefill.drawingImages : prev.drawingImages,
              ...(overwriteMaterials ? {
                  materials: normalizeMaterialsForForm(prefill.materials || []),
                  items: [],
              } : {}),
          };
      });
  };

  const lastLookedUpPoRef = useRef<string>('');

  const handleSelectBooking = (booking: SubcontractorBooking) => {
      const prefill = buildSqcPrefillFromBooking(booking, 'SQC_VT', sqcTpl);
      if (Array.isArray(prefill.materials)) {
          prefill.materials = prefill.materials.map((mat) => {
              const matchedCat = resolveMatchedTemplateCategory(mat.category, sqcGroups);
              return {
                  ...mat,
                  category: matchedCat,
                  items: matchedCat ? buildGroupTemplateItems(sqcTpl, matchedCat) : mat.items || [],
              };
          });
      }
      const hasCustomMaterials = (formData.materials || []).length > 0 && !formData.booking_id;
      if (hasCustomMaterials && ((prefill.materials || []).length > 0 || prefill.po_number)) {
          applyBookingPrefill(prefill, false);
          setPendingBookingPrefill(prefill);
      } else {
          applyBookingPrefill(prefill, (prefill.materials || []).length > 0);
          if (prefill.po_number) {
              void lookupAndApplyPoMaterials(prefill.po_number, {
                  keepFallbackIfEmpty: true,
                  suppressAlert: true,
                  force: true,
              });
          }
      }
  };

  const handleClearBooking = () => {
      setFormData(prev => ({ ...prev, booking_id: undefined, booking_code: undefined }));
  };

  const toggleDoc = (id: string) => {
      setFormData(prev => ({ ...prev, supportingDocs: prev.supportingDocs?.map(d => d.id === id ? { ...d, verified: !d.verified } : d) }));
  };

  const addCustomDoc = () => {
      if (!newDocName.trim()) return;
      setFormData(prev => ({ ...prev, supportingDocs: [...(prev.supportingDocs || []), { id: `doc_${Date.now()}`, name: newDocName.trim(), verified: true }] }));
      setNewDocName('');
  };

  const handleGetLocation = () => {
      setIsGettingLocation(true);
      if ("geolocation" in navigator) {
          navigator.geolocation.getCurrentPosition(
              async (pos) => {
                  const lat = pos.coords.latitude;
                  const lng = pos.coords.longitude;
                  const loc = `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
                  setFormData(prev => ({ ...prev, location: loc, supplierAddress: loc }));
                  setIsGettingLocation(false);
              },
              (err) => {
                  setFormAlert({ type: 'warning', title: 'Vị trí GPS', message: 'Không thể lấy vị trí GPS. Vui lòng cấp quyền vị trí hoặc nhập thủ công.' });
                  setIsGettingLocation(false);
              }
          );
      } else {
          setIsGettingLocation(false);
      }
  };

  const handleCommitMatSearch = () => {
      setMatSearch(matSearchInput);
  };

  const handleKeyDownMatSearch = (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') {
          handleCommitMatSearch();
      }
  };
  
  const [editorState, setEditorState] = useState<{ images: string[]; index: number; context: any } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const [activeUploadContext, setActiveUploadContext] = useState<{ type: 'MAIN' | 'DELIVERY' | 'REPORT' | 'ITEM' | 'MATERIAL', matIdx?: number, itemIdx?: number } | null>(null);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      (window as any).current_ma_ct = formData.ma_ct || '';
    }
    return () => {
      if (typeof window !== 'undefined' && (window as any).current_ma_ct === formData.ma_ct) {
        (window as any).current_ma_ct = undefined;
      }
    };
  }, [formData.ma_ct]);

  useEffect(() => {
    PersistenceService.hasDraft('SQC_VT', user.id).then(setHasDraft);
    const isNewInspection = !initialData?.id;
    if (formData.po_number && (isNewInspection || !formData.materials || formData.materials.length === 0)) {
      void lookupAndApplyPoMaterials(formData.po_number, {
        keepFallbackIfEmpty: (formData.materials || []).length > 0,
        suppressAlert: true,
        force: true,
      });
    }
  }, []);

  useEffect(() => {
    if (formData.po_number || formData.booking_code || (formData.materials && formData.materials.length > 0)) {
        PersistenceService.saveDraft('SQC_VT', user.id, formData);
    }
  }, [formData]);

  const recoverDraft = async () => {
    const saved = await PersistenceService.getDraft('SQC_VT', user.id);
    if (saved) {
      const savedObj = saved as Inspection;
      setFormData({
        ...savedObj,
        materials: normalizeMaterialsForForm(savedObj.materials || []),
        items: [],
      });
      setHasDraft(false);
    }
  };

  const clearDraft = () => {
    PersistenceService.clearDraft('SQC_VT', user.id);
    setHasDraft(false);
  };

  const sqcTpl = useMemo(() => {
      if (templates['SQC_MAT'] && templates['SQC_MAT'].length > 0) return templates['SQC_MAT'];
      if (templates['SQC_VT'] && templates['SQC_VT'].length > 0) return templates['SQC_VT'];
      return templates['IQC'] || [];
  }, [templates]);

  const sqcGroupCounts = useMemo(() => {
      const counts = new Map<string, number>();
      for (const item of sqcTpl) {
          const cat = String(item?.category || '').trim();
          if (!cat) continue;
          counts.set(cat, (counts.get(cat) || 0) + 1);
      }
      return counts;
  }, [sqcTpl]);

  const sqcGroups = useMemo(() => {
      return Array.from(sqcGroupCounts.keys());
  }, [sqcGroupCounts]);

  const filteredMaterials = useMemo(() => {
      if (!matSearch.trim()) return formData.materials || [];
      const s = matSearch.toLowerCase().trim();
      return (formData.materials || []).filter(m => 
          (m.name || '').toLowerCase().includes(s) || 
          (m.projectCode || '').toLowerCase().includes(s) ||
          (m.category || '').toLowerCase().includes(s)
      );
  }, [formData.materials, matSearch]);

  const lookupAndApplyPoMaterials = async (
    rawPo: string,
    options?: { keepFallbackIfEmpty?: boolean; suppressAlert?: boolean; force?: boolean }
  ) => {
    const cleanRaw = String(rawPo || '').trim();
    if (cleanRaw.length < 3) return;
    const tokens = splitPoTokens(cleanRaw);
    const normKey = (tokens.length > 0 ? tokens.map(t => t.toLowerCase()).join('|') : cleanRaw.toLowerCase());
    const hasResolvedMaterials = (formData.materials || []).some(m => !(m as any).isBookingFallback);
    if (!options?.force && lastLookedUpPoRef.current === normKey && hasResolvedMaterials) {
      return;
    }

    setIsLookupLoading(true);
    try {
      const result = await fetchMaterialsByPoCodes(cleanRaw);
      if (result && result.items && result.items.length > 0) {
        const mapped = mapMaterialRowsToSqc(result.items as Material[], 'SQC_VT');
        lastLookedUpPoRef.current = normKey;
        const normalizedMats = normalizeMaterialsForForm(mapped.materials).map((mat) => {
          const matchedCat = resolveMatchedTemplateCategory(mat.category, sqcGroups);
          return {
            ...mat,
            category: matchedCat,
            items: matchedCat ? buildGroupTemplateItems(sqcTpl, matchedCat) : mat.items || [],
          };
        });
        setFormData(prev => ({
          ...prev,
          supplier: mapped.supplierName || prev.supplier,
          ma_ct: mapped.headerProjectCode || prev.ma_ct,
          ten_ct: mapped.headerProjectName || prev.ten_ct,
          materials: normalizedMats,
          items: [],
        }));
      } else if (!options?.keepFallbackIfEmpty && !options?.suppressAlert) {
        setFormAlert({
          type: 'warning',
          title: 'Tra cứu PO / PR',
          message: 'Không tìm thấy vật tư khớp với mã PO/PR vừa nhập trong bảng material.',
        });
      }
    } catch (e: any) {
      console.error(e);
      if (!options?.suppressAlert) {
        setFormAlert({ type: 'warning', title: 'Tra cứu PO', message: extractFormErrorMessage(e, 'Không tìm thấy thông tin PO.') });
      }
    } finally {
      setIsLookupLoading(false);
    }
  };

  const handlePoBlur = async () => {
    await lookupAndApplyPoMaterials(formData.po_number || '', {
      keepFallbackIfEmpty: (formData.materials || []).length > 0,
    });
  };

  const lookupMaterialProject = async (code: string, matIdx: number) => {
    const cleanCode = (code || '').trim().toUpperCase();
    if (!cleanCode || cleanCode.length < 3) return;
    setIsLookupLoading(true);
    try {
      const response = await fetchPlans(cleanCode, 1, 10);
      const match = (response.items || []).find((p: any) => (p.ma_ct || '').toUpperCase() === cleanCode || (p.ma_nha_may || '').toUpperCase() === cleanCode);
      if (match) {
        setFormData(prev => {
            const nextMats = [...(prev.materials || [])];
            if (nextMats[matIdx]) { nextMats[matIdx].projectName = match.ten_ct; nextMats[matIdx].projectCode = match.ma_ct; }
            return { ...prev, materials: nextMats, ma_ct: prev.ma_ct || match.ma_ct };
        });
      }
    } catch (e) { console.error(e); } finally { setIsLookupLoading(false); }
  };

  const handleInputChange = (field: keyof Inspection, value: any) => {
    if (typeof value === 'string' && ['inspectedQuantity', 'passedQuantity', 'failedQuantity', 'orderQty', 'deliveryQty', 'inspectQty', 'passQty', 'failQty', 'so_luong_ipo'].includes(field)) {
        value = sanitizeDecimalInput(value);
    }  
    setFormData(prev => ({ ...prev, [field]: value })); 
  };
  
  const handleAddMaterial = () => {
    const newMaterial: MaterialIQC = {
        id: `mat-${Date.now()}`,
        name: '',
        category: '',
        inspectType: '100%',
        scope: 'COMMON',
        projectCode: 'DÙNG CHUNG',
        projectName: 'VẬT TƯ KHO DÙNG CHUNG',
        orderQty: 0,
        deliveryQty: 0,
        unit: 'PCS',
        criteria: [],
        items: [],
        inspectQty: 0,
        passQty: 0,
        failQty: 0,
        images: [],
        type: 'AQL',
        date: new Date().toISOString().split('T')[0]
    };
    setFormData(prev => ({ ...prev, materials: [...(prev.materials || []), newMaterial] }));
    setExpandedMaterial(newMaterial.id);
  };

  const updateMaterial = (idx: number, field: string, value: any) => {
    if (typeof value === 'string' && ['orderQty', 'deliveryQty', 'inspectQty', 'passQty', 'failQty', 'so_luong_ipo'].includes(field)) {
        value = sanitizeDecimalInput(value);
    } 
    setFormData(prev => {
        const nextMaterials = [...(prev.materials || [])];
        if (!nextMaterials[idx]) return prev;
        const val = value;
        const mat: any = { ...nextMaterials[idx], [field]: val };
        
        if (field === 'category') {
            mat.items = buildGroupTemplateItems(sqcTpl, value);
        }
        
        if (field === 'inspectQty') {
            if (compareQty(mat.failQty, val) > 0) {
                mat.failQty = 0;
                mat.passQty = parseQty(val);
            } else {
                mat.passQty = Math.max(0, subQty(val, mat.failQty));
            }
        } else if (field === 'passQty') {
            const insQty = parseQty(mat.inspectQty);
            if (compareQty(val, insQty) > 0) {
                mat.passQty = insQty;
                mat.failQty = 0;
            } else {
                mat.failQty = Math.max(0, subQty(insQty, val));
            }
        } else if (field === 'failQty') {
            const insQty = parseQty(mat.inspectQty);
            if (compareQty(val, insQty) > 0) {
                mat.failQty = insQty;
                mat.passQty = 0;
            } else {
                mat.passQty = Math.max(0, subQty(insQty, val));
            }
        }

        if (field === 'scope') { 
            if (value === 'COMMON') { 
                mat.projectCode = 'Dùng Chung'; 
                mat.projectName = 'VẬT TƯ KHO DÙNG CHUNG'; 
            } else { 
                mat.projectCode = ''; 
                mat.projectName = ''; 
            } 
        }

        if (field === 'projectCode' && mat.scope === 'PROJECT') {
            if (val && val !== 'Dùng Chung') {
                mat.scope = 'PROJECT';
            } else if (!val || val === 'Dùng Chung') {
                mat.scope = 'COMMON';
                mat.projectCode = 'Dùng Chung';
                mat.projectName = 'VẬT TƯ KHO DÙNG CHUNG';
            }
        }

        nextMaterials[idx] = mat;
        return { ...prev, materials: nextMaterials };
    });
  };

  const syncMaterialStatusFromSelectedItems = (mat: any, matItems: CheckItem[]) => {
      const selectedItems = matItems.filter(it => it.isSelected !== false);
      if (selectedItems.length === 0) {
          mat.status = 'pending';
          return;
      }
      const hasFail = selectedItems.some(it => it.status === CheckStatus.FAIL);
      if (hasFail) {
          mat.status = 'fail';
      } else {
          const allPass = selectedItems.every(it => it.status === CheckStatus.PASS);
          mat.status = allPass ? 'pass' : 'pending';
      }
  };

  const updateMaterialItem = (matIdx: number, itemIdx: number, field: keyof CheckItem, value: any) => {
      const nextMaterials = [...(formData.materials || [])];
      if (!nextMaterials[matIdx]) return;
      const matItems = [...(nextMaterials[matIdx].items || [])];
      if (!matItems[itemIdx]) return;
      matItems[itemIdx] = { ...matItems[itemIdx], [field]: value };
      
      // Automatic logic: if an item is marked as FAIL, suggest NCR for the whole material
      if (field === 'status' && value === CheckStatus.FAIL) {
          nextMaterials[matIdx].status = 'fail';
          if ((nextMaterials[matIdx].failQty || 0) === 0) {
              nextMaterials[matIdx].failQty = nextMaterials[matIdx].inspectQty;
              nextMaterials[matIdx].passQty = 0;
          }
      } else if (field === 'status') {
          const selectedItems = matItems.filter(it => it.isSelected !== false);
          const hasFail = selectedItems.some(it => it.status === CheckStatus.FAIL);
          if (!hasFail) {
              const allPass = selectedItems.length > 0 && selectedItems.every(it => it.status === CheckStatus.PASS);
              nextMaterials[matIdx].status = allPass ? 'pass' : 'pending';
              if (allPass && (nextMaterials[matIdx].failQty || 0) > 0) {
                  nextMaterials[matIdx].passQty = nextMaterials[matIdx].inspectQty;
                  nextMaterials[matIdx].failQty = 0;
              }
          }
      }

      nextMaterials[matIdx].items = matItems;
      setFormData(prev => ({ ...prev, materials: nextMaterials }));
  };

  const toggleMaterialItemSelection = (matIdx: number, itemIdx: number) => {
      setFormData(prev => {
          const nextMaterials = [...(prev.materials || [])];
          if (!nextMaterials[matIdx]) return prev;
          const matItems = [...(nextMaterials[matIdx].items || [])];
          const cur = matItems[itemIdx];
          if (!cur) return prev;
          matItems[itemIdx] = { ...cur, isSelected: !(cur.isSelected !== false) };
          const updatedMat = { ...nextMaterials[matIdx], items: matItems };
          syncMaterialStatusFromSelectedItems(updatedMat, matItems);
          nextMaterials[matIdx] = updatedMat;
          return { ...prev, materials: nextMaterials };
      });
  };

  const setAllMaterialItemsSelection = (matIdx: number, selected: boolean) => {
      setFormData(prev => {
          const nextMaterials = [...(prev.materials || [])];
          if (!nextMaterials[matIdx]) return prev;
          const matItems = (nextMaterials[matIdx].items || []).map(it => ({ ...it, isSelected: selected }));
          const updatedMat = { ...nextMaterials[matIdx], items: matItems };
          syncMaterialStatusFromSelectedItems(updatedMat, matItems);
          nextMaterials[matIdx] = updatedMat;
          return { ...prev, materials: nextMaterials };
      });
  };

  const loadMissingTemplateItemsForMaterial = (matIdx: number) => {
      setFormData(prev => {
          const nextMaterials = [...(prev.materials || [])];
          if (!nextMaterials[matIdx]) return prev;
          const merged = mergeMissingGroupTemplateItems(
              nextMaterials[matIdx].items,
              sqcTpl,
              nextMaterials[matIdx].category
          );
          const updatedMat = { ...nextMaterials[matIdx], items: merged };
          syncMaterialStatusFromSelectedItems(updatedMat, merged);
          nextMaterials[matIdx] = updatedMat;
          return { ...prev, materials: nextMaterials };
      });
  };

  const handleEditImage = (images: string[], index: number, context: any) => {
      setEditorState({ images, index, context });
  };

  const onImageSave = async (index: number, newImageUrl: string) => {
      if (!editorState) return;
      const { type, matIdx, itemIdx } = editorState.context || {};
      setFormAlert(null);
      setIsProcessingImages(true);
      setImageUploadProgress(0);
      try {
          const res = await fetch(newImageUrl);
          const blob = await res.blob();
          const file = new File([blob], `edited_${Date.now()}.jpg`, { type: 'image/jpeg' });
          const uploadedUrl = await uploadQMSImage(file, {
              entityId: formData.id || 'new',
              ma_ct: formData.ma_ct,
              type: 'INSPECTION',
              role: type || 'MAIN'
          }, undefined, undefined, (percent) => {
              setImageUploadProgress(percent);
          });

          const newImages = [...editorState.images];
          newImages[index] = uploadedUrl;
          setEditorState({ ...editorState, images: newImages });

          if (type === 'MAIN') {
              setFormData(prev => ({ ...prev, images: newImages }));
          } else if (type === 'DELIVERY') {
              setFormData(prev => ({ ...prev, deliveryNoteImages: newImages }));
          } else if (type === 'REPORT') {
              setFormData(prev => ({ ...prev, reportImages: newImages }));
          } else if (type === 'MATERIAL' && matIdx !== undefined) {
              setFormData(prev => {
                  const nextMaterials = [...(prev.materials || [])];
                  if (nextMaterials[matIdx]) {
                      nextMaterials[matIdx] = { ...nextMaterials[matIdx], images: newImages };
                  }
                  return { ...prev, materials: nextMaterials };
              });
          } else if (type === 'ITEM' && matIdx !== undefined && itemIdx !== undefined) {
              setFormData(prev => {
                  const nextMaterials = [...(prev.materials || [])];
                  if (nextMaterials[matIdx] && nextMaterials[matIdx].items) {
                      const nextItems = [...(nextMaterials[matIdx].items || [])];
                      if (nextItems[itemIdx]) {
                          nextItems[itemIdx] = { ...nextItems[itemIdx], images: newImages };
                          nextMaterials[matIdx] = { ...nextMaterials[matIdx], items: nextItems };
                      }
                  }
                  return { ...prev, materials: nextMaterials };
              });
          }
      } catch (err: any) {
          setFormAlert({ type: 'error', title: 'Lỗi lưu ảnh chỉnh sửa', message: extractFormErrorMessage(err, 'Không thể tải ảnh chỉnh sửa lên Google Drive.') });
      } finally {
          setIsProcessingImages(false);
          setImageUploadProgress(null);
      }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0 || !activeUploadContext) return;
    setFormAlert(null);
    setIsProcessingImages(true);
    setImageUploadProgress(0);
    try {
        const result = await uploadQMSImagesBatch(files, {
            entityId: formData.id || 'new',
            ma_ct: formData.ma_ct,
            type: 'INSPECTION',
            role: activeUploadContext.type
        }, (percent) => {
            setImageUploadProgress(percent);
        });

        const { type, matIdx, itemIdx } = activeUploadContext;
        if (result.uploadedUrls.length > 0) {
            if (type === 'MAIN') {
                setFormData(prev => ({ ...prev, images: [...(prev.images || []), ...result.uploadedUrls] }));
            } else if (type === 'DELIVERY') {
                setFormData(prev => ({ ...prev, deliveryNoteImages: [...(prev.deliveryNoteImages || []), ...result.uploadedUrls] }));
            } else if (type === 'REPORT') {
                setFormData(prev => ({ ...prev, reportImages: [...(prev.reportImages || []), ...result.uploadedUrls] }));
            } else if (type === 'MATERIAL' && matIdx !== undefined) {
                setFormData(prev => {
                    const nextMaterials = [...(prev.materials || [])];
                    if (nextMaterials[matIdx]) {
                        nextMaterials[matIdx] = { ...nextMaterials[matIdx], images: [...(nextMaterials[matIdx].images || []), ...result.uploadedUrls] };
                    }
                    return { ...prev, materials: nextMaterials };
                });
            } else if (type === 'ITEM' && matIdx !== undefined && itemIdx !== undefined) {
                setFormData(prev => {
                    const nextMaterials = [...(prev.materials || [])];
                    if (nextMaterials[matIdx] && nextMaterials[matIdx].items) {
                        const nextItems = [...(nextMaterials[matIdx].items || [])];
                        if (nextItems[itemIdx]) {
                            nextItems[itemIdx] = { ...nextItems[itemIdx], images: [...(nextItems[itemIdx].images || []), ...result.uploadedUrls] };
                            nextMaterials[matIdx] = { ...nextMaterials[matIdx], items: nextItems };
                        }
                    }
                    return { ...prev, materials: nextMaterials };
                });
            }
        }

        if (result.failed.length > 0) {
            setFormAlert({
                type: result.uploadedUrls.length > 0 ? 'warning' : 'error',
                title: result.uploadedUrls.length > 0 ? 'Một số ảnh tải lên thất bại' : 'Lỗi tải ảnh lên Google Drive',
                message: result.failed.map(f => `${f.name}: ${f.error}`).join('\n')
            });
        }
    } catch (err: any) {
        console.error("ISO-UPLOAD: Failed", err);
        setFormAlert({ type: 'error', title: 'Lỗi tải ảnh', message: extractFormErrorMessage(err, 'Không thể tải ảnh lên Google Drive.') });
    } finally {
        setIsProcessingImages(false);
        setImageUploadProgress(null);
        e.target.value = '';
    }
  };

  const handleSubmit = async () => {
    setFormAlert(null);
    if (!formData.po_number || !formData.supplier) {
        setFormAlert({ type: 'warning', title: 'Thiếu thông tin', message: 'Vui lòng nhập Mã PO và Nhà cung cấp.' });
        return;
    }
    if (!formData.booking_id && !formData.booking_code && !(formData as any).bookingId && !(formData as any).bookingCode) {
        setFormAlert({ type: 'warning', title: 'Thiếu Mã Book QC', message: 'Vui lòng chọn Mã Book QC từ lịch M03 trước khi lưu hoặc gửi phiếu nghiệm thu SQC.' });
        return;
    }
    if (!formData.signature) {
        setFormAlert({ type: 'warning', title: 'Thiếu chữ ký', message: 'QC bắt buộc phải ký tên xác nhận báo cáo.' });
        return;
    }

    const invalidQtySum = formData.materials?.find(m => !isQtySumEqual(m.passQty, m.failQty, m.inspectQty));
    if (invalidQtySum) {
        setFormAlert({ type: 'warning', title: 'Sai lệch số lượng', message: `Vật tư "${invalidQtySum.name || 'chưa đặt tên'}" có tổng số lượng Đạt và Lỗi phải đúng bằng Số lượng kiểm tra.` });
        return;
    }

    setIsSaving(true);
    setUploadProgress(0);
    try {
        const totalInspected = sumQty((formData.materials || []).map((mat: any) => mat.inspectQty));
        const totalPassed = sumQty((formData.materials || []).map((mat: any) => mat.passQty));
        const totalFailed = sumQty((formData.materials || []).map((mat: any) => mat.failQty));

        const rawDraft: Inspection = normalizePayloadQuantities({
            ...JSON.parse(JSON.stringify(formData)),
            booking_id: formData.booking_id,
            booking_code: formData.booking_code,
            status: InspectionStatus.PENDING,
            inspectedQuantity: totalInspected,
            passedQuantity: totalPassed,
            failedQuantity: totalFailed,
            updatedAt: new Date().toISOString()
        });
        const workingDraft = sanitizeMaterialInspectionPayloadForSave(rawDraft);

        const preparedInspection = await preprocessInspectionPayloadForStorage(workingDraft, (pct) => {
            setUploadProgress(pct);
        });
        setFormData({
            ...preparedInspection,
            materials: normalizeMaterialsForForm(preparedInspection.materials || []),
            items: [],
        });

        await onSave(preparedInspection);
        clearDraft();
    } catch (e: any) {
        console.error("ISO-SAVE-VT:", e);
        if (e?.partialPayload) {
            setFormData(e.partialPayload);
        }
        setFormAlert({
            type: 'error',
            title: 'Lỗi lưu báo cáo SQC-VT',
            message: extractFormErrorMessage(e)
        });
    } finally {
        setIsSaving(false);
    }
  };

  return (
    <div className="flex flex-col h-full bg-slate-50 dark:bg-slate-800/50 md:rounded-lg overflow-hidden animate-in slide-in-from-bottom duration-300 relative no-scroll-x" style={{ fontFamily: '"Times New Roman", Times, serif' }}>
      {hasDraft && (
          <div className="absolute top-4 left-1/2 -translate-x-1/2 z-[100] w-[90%] max-w-md animate-in slide-in-from-top-4 duration-500">
              <div className="bg-white dark:bg-slate-900/80 backdrop-blur-md border border-blue-200 dark:border-slate-700 p-3 rounded-2xl shadow-xl flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                      <div className="bg-blue-100 dark:bg-blue-900/30 p-1.5 rounded-lg">
                        <AlertCircle className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                      </div>
                      <div className="flex flex-col">
                          <span className="text-[10px] font-black text-slate-700 dark:text-slate-300 uppercase tracking-tight">Phát hiện bản nháp</span>
                          <span className="text-[8px] text-slate-500 dark:text-slate-400 dark:text-slate-500 font-bold">Dữ liệu SQC VT bạn đang nhập chưa được lưu.</span>
                      </div>
                  </div>
                  <div className="flex gap-2">
                      <button type="button" onClick={clearDraft} className="min-h-[44px] lg:min-h-[34px] px-3 py-1.5 text-[10px] font-black text-slate-500 dark:text-slate-400 uppercase tracking-widest hover:text-red-500 rounded-xl">Xóa</button>
                      <button type="button" onClick={recoverDraft} className="min-h-[44px] lg:min-h-[34px] px-3.5 py-1.5 bg-blue-600 text-white rounded-xl text-[10px] font-black uppercase tracking-widest shadow-md shadow-blue-200 active:scale-95 transition-all">Khôi phục</button>
                  </div>
              </div>
          </div>
      )}
      {(isProcessingImages || isLookupLoading || isSaving) && (
          <div className="absolute inset-0 z-[200] bg-slate-900/40 backdrop-blur-sm flex items-center justify-center">
              <div className="bg-white dark:bg-slate-900 p-8 rounded-[2rem] shadow-2xl flex flex-col items-center gap-5 w-[80%] max-w-sm border border-white/20">
                  <div className="relative flex items-center justify-center">
                      <Loader2 className="w-16 h-16 text-blue-600 dark:text-blue-400 animate-spin opacity-20" />
                      {isSaving ? (
                          <div className="absolute flex flex-col items-center justify-center">
                              <span className="text-xl font-black text-blue-600 dark:text-blue-400 font-mono tracking-tighter">{uploadProgress}%</span>
                          </div>
                      ) : isProcessingImages && imageUploadProgress !== null ? (
                          <div className="absolute flex flex-col items-center justify-center">
                              <span className="text-sm font-black text-blue-600 dark:text-blue-400 font-mono tracking-tighter">{imageUploadProgress}%</span>
                          </div>
                      ) : (
                          <Loader2 className="absolute w-8 h-8 text-blue-600 dark:text-blue-400 animate-spin" />
                      )}
                  </div>
                  
                  <div className="w-full space-y-2">
                    <p className="text-[11px] font-black text-slate-700 dark:text-slate-300 uppercase tracking-widest text-center">
                        {isLookupLoading ? "Đang truy xuất dữ liệu Plan..." : isSaving ? "Đang tải dữ liệu & ảnh lên server..." : isProcessingImages ? "Đang tải ảnh..." : "Đang xử lý hình ảnh..."}
                    </p>
                    
                    {isSaving && (
                        <div className="w-full h-1.5 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden border border-slate-200 dark:border-slate-700">
                            <div 
                                className="h-full bg-blue-600 transition-all duration-300 ease-out" 
                                style={{ width: `${uploadProgress}%` }}
                            />
                        </div>
                    )}
                    {isProcessingImages && imageUploadProgress !== null && (
                        <div className="w-full h-1.5 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden border border-slate-200 dark:border-slate-700">
                            <div 
                                className="h-full bg-blue-600 dark:bg-blue-500 transition-all duration-300 ease-out" 
                                style={{ width: `${imageUploadProgress}%` }}
                            />
                        </div>
                    )}
                  </div>
              </div>
          </div>
      )}

      <div className="flex-1 overflow-y-auto p-4 space-y-4 no-scrollbar pb-28">
        <FormAlertBanner alert={formAlert} onClose={() => setFormAlert(null)} />
        {/* I. THÔNG TIN QUẢN LÝ */}
        <section className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-700 shadow-sm space-y-4">
            <div className="flex justify-between items-center border-b border-teal-50 dark:border-slate-800 pb-2 mb-1 gap-2">
                <h3 className="text-teal-800 dark:text-teal-300 font-bold uppercase tracking-widest flex items-center gap-2 text-xs"><Box className="w-4 h-4 shrink-0"/> I. THÔNG TIN GIA CÔNG VẬT TƯ</h3>
                <div className="flex items-center gap-2 shrink-0">
                    <button onClick={() => setShowHistory(true)} className="min-h-[44px] lg:min-h-[34px] px-3 py-1.5 bg-slate-100 dark:bg-slate-800 hover:bg-teal-100 text-slate-600 dark:text-slate-300 rounded-lg font-bold uppercase text-[10px] flex items-center gap-1.5 shadow-sm" type="button"><History className="w-3.5 h-3.5" /> Lịch sử</button>
                </div>
            </div>
            <BookingSelectorField
                bookingId={formData.booking_id}
                bookingCode={formData.booking_code}
                sqcType="SQC_VT"
                currentPoNumber={formData.po_number}
                currentSupplierName={formData.supplier}
                onSelectBooking={handleSelectBooking}
                onClearBooking={handleClearBooking}
            />
            <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                <div className="space-y-1">
                    <label className="block text-[9px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-widest ml-1">Mã PO / Chứng từ *</label>
                    <div className="relative flex items-center">
                        <input
                            value={formData.po_number}
                            onChange={e => handleInputChange('po_number', e.target.value.toUpperCase())}
                            onBlur={handlePoBlur}
                            onKeyDown={e => {
                                if (e.key === 'Enter') {
                                    e.preventDefault();
                                    void lookupAndApplyPoMaterials(formData.po_number || '', { force: true });
                                }
                            }}
                            className="w-full pl-3 pr-12 py-2 border border-slate-300 dark:border-slate-600 rounded-md focus:ring-1 ring-teal-500 outline-none font-bold text-xs min-h-[44px] lg:min-h-[38px] shadow-inner bg-white dark:bg-slate-900"
                            placeholder="Mã PO / PR..."
                        />
                        <button onClick={() => setShowScanner(true)} className="absolute right-0.5 min-w-[44px] min-h-[44px] lg:min-w-[34px] lg:min-h-[34px] flex items-center justify-center text-slate-500 hover:text-teal-600 dark:text-slate-400 rounded-md" type="button" aria-label="Quét mã QR"><QrCode className="w-4 h-4"/></button>
                    </div>
                </div>
                <div>
                    <label className="block text-[9px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-widest mb-1 ml-1">Nhà Thầu / Cung Cấp *</label>
                    <input value={formData.supplier || ''} onChange={e => handleInputChange('supplier', e.target.value)} className="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-md font-bold focus:ring-1 ring-teal-500 outline-none text-xs min-h-[44px] lg:min-h-[38px] uppercase shadow-inner bg-white dark:bg-slate-900" placeholder="Tên đơn vị..."/>
                </div>
                <div>
                    <label className="block text-[9px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-widest mb-1 ml-1">Địa chỉ nhà cung cấp</label>
                    <div className="flex gap-1.5 items-center">
                        <input value={formData.supplierAddress || ''} onChange={e => handleInputChange('supplierAddress', e.target.value)} className="flex-1 px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-md font-bold text-xs min-h-[44px] lg:min-h-[38px] shadow-inner bg-white dark:bg-slate-900" placeholder="Địa chỉ..."/>
                        <button onClick={handleGetLocation} disabled={isGettingLocation} className="min-w-[44px] min-h-[44px] lg:min-w-[38px] lg:min-h-[38px] flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 text-slate-500 dark:text-slate-400 hover:text-teal-600 shrink-0" type="button" aria-label="Lấy vị trí GPS"><Locate className="w-4 h-4" /></button>
                        {formData.location && (
                            <a href={`https://www.google.com/maps/search/?api=1&query=${formData.location}`} target="_blank" rel="noopener noreferrer" className="min-w-[44px] min-h-[44px] lg:min-w-[38px] lg:min-h-[38px] flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 text-teal-600 shrink-0" aria-label="Xem bản đồ">
                                <MapPin className="w-4 h-4" />
                            </a>
                        )}
                    </div>
                </div>
                <div>
                    <label className="block text-[9px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-widest mb-1 ml-1">Ngày kiểm tra *</label>
                    <input type="date" value={formData.date} onChange={e => handleInputChange('date', e.target.value)} className="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-md font-bold outline-none text-xs min-h-[44px] lg:min-h-[38px] shadow-inner bg-white dark:bg-slate-900"/>
                </div>
            </div>

            {/* Evidence Row */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-2 border-t border-slate-50 dark:border-slate-800">
                <div className="space-y-1.5 bg-slate-50 dark:bg-slate-800/50 p-2.5 rounded-xl border border-slate-100 dark:border-slate-800">
                    <div className="text-[9px] font-black text-blue-600 dark:text-blue-400 uppercase flex items-center justify-between gap-2"><span>ẢNH HIỆN TRƯỜNG</span><div className="flex gap-1"><button onClick={() => { setActiveUploadContext({ type: 'MAIN' }); cameraInputRef.current?.click(); }} className="min-w-[44px] min-h-[44px] lg:min-w-[34px] lg:min-h-[34px] flex items-center justify-center rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:text-blue-600 dark:text-blue-400" type="button" aria-label="Chụp ảnh hiện trường"><Camera className="w-4 h-4"/></button><button onClick={() => { setActiveUploadContext({ type: 'MAIN' }); fileInputRef.current?.click(); }} className="min-w-[44px] min-h-[44px] lg:min-w-[34px] lg:min-h-[34px] flex items-center justify-center rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:text-blue-600 dark:text-blue-400" type="button" aria-label="Tải ảnh hiện trường"><ImageIcon className="w-4 h-4"/></button></div></div>
                    <div className="flex gap-2 overflow-x-auto no-scrollbar min-h-[48px] py-1">
                        {formData.images?.map((img, i) => (
                            <div key={i} className="relative group shrink-0">
                                <img src={getProxyImageUrl(img)} className="w-12 h-12 rounded-lg border border-slate-200 dark:border-slate-700 object-cover cursor-zoom-in" onClick={() => handleEditImage(formData.images!, i, { type: 'MAIN' })} referrerPolicy="no-referrer" />
                                <button
                                    onClick={() => setFormData(prev => ({ ...prev, images: prev.images?.filter((_, idx) => idx !== i) }))}
                                    className="absolute -top-1 -right-1 bg-red-600 text-white w-6 h-6 flex items-center justify-center rounded-full opacity-100 lg:opacity-0 lg:group-hover:opacity-100 transition-opacity shadow-sm"
                                    type="button"
                                    aria-label="Xóa ảnh"
                                >
                                    <X className="w-3 h-3" />
                                </button>
                            </div>
                        ))}
                    </div>
                </div>
                <div className="space-y-1.5 bg-slate-50 dark:bg-slate-800/50 p-2.5 rounded-xl border border-slate-100 dark:border-slate-800">
                    <div className="text-[9px] font-black text-indigo-600 dark:text-indigo-400 uppercase flex items-center justify-between gap-2"><span>PHIẾU GIAO HÀNG</span><div className="flex gap-1"><button onClick={() => { setActiveUploadContext({ type: 'DELIVERY' }); cameraInputRef.current?.click(); }} className="min-w-[44px] min-h-[44px] lg:min-w-[34px] lg:min-h-[34px] flex items-center justify-center rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:text-indigo-600" type="button" aria-label="Chụp phiếu giao hàng"><Camera className="w-4 h-4"/></button><button onClick={() => { setActiveUploadContext({ type: 'DELIVERY' }); fileInputRef.current?.click(); }} className="min-w-[44px] min-h-[44px] lg:min-w-[34px] lg:min-h-[34px] flex items-center justify-center rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:text-indigo-600" type="button" aria-label="Tải phiếu giao hàng"><ImageIcon className="w-4 h-4"/></button></div></div>
                    <div className="flex gap-2 overflow-x-auto no-scrollbar min-h-[48px] py-1">
                        {formData.deliveryNoteImages?.map((img, i) => (
                            <div key={i} className="relative group shrink-0">
                                <img src={getProxyImageUrl(img)} className="w-12 h-12 rounded-lg border border-slate-200 dark:border-slate-700 object-cover cursor-zoom-in" onClick={() => handleEditImage(formData.deliveryNoteImages!, i, { type: 'DELIVERY' })} referrerPolicy="no-referrer" />
                                <button
                                    onClick={() => setFormData(prev => ({ ...prev, deliveryNoteImages: prev.deliveryNoteImages?.filter((_, idx) => idx !== i) }))}
                                    className="absolute -top-1 -right-1 bg-red-600 text-white w-6 h-6 flex items-center justify-center rounded-full opacity-100 lg:opacity-0 lg:group-hover:opacity-100 transition-opacity shadow-sm"
                                    type="button"
                                    aria-label="Xóa ảnh"
                                >
                                    <X className="w-3 h-3" />
                                </button>
                            </div>
                        ))}
                    </div>
                </div>
                <div className="space-y-1.5 bg-slate-50 dark:bg-slate-800/50 p-2.5 rounded-xl border border-slate-100 dark:border-slate-800">
                    <div className="text-[9px] font-black text-emerald-600 dark:text-emerald-400 uppercase flex items-center justify-between gap-2"><span>BÁO CÁO NCC</span><div className="flex gap-1"><button onClick={() => { setActiveUploadContext({ type: 'REPORT' }); cameraInputRef.current?.click(); }} className="min-w-[44px] min-h-[44px] lg:min-w-[34px] lg:min-h-[34px] flex items-center justify-center rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:text-emerald-600" type="button" aria-label="Chụp báo cáo NCC"><Camera className="w-4 h-4"/></button><button onClick={() => { setActiveUploadContext({ type: 'REPORT' }); fileInputRef.current?.click(); }} className="min-w-[44px] min-h-[44px] lg:min-w-[34px] lg:min-h-[34px] flex items-center justify-center rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:text-emerald-600" type="button" aria-label="Tải báo cáo NCC"><ImageIcon className="w-4 h-4"/></button></div></div>
                    <div className="flex gap-2 overflow-x-auto no-scrollbar min-h-[48px] py-1">
                        {formData.reportImages?.map((img, i) => (
                            <div key={i} className="relative group shrink-0">
                                <img src={getProxyImageUrl(img)} className="w-12 h-12 rounded-lg border border-slate-200 dark:border-slate-700 object-cover cursor-zoom-in" onClick={() => handleEditImage(formData.reportImages!, i, { type: 'REPORT' })} referrerPolicy="no-referrer" />
                                <button
                                    onClick={() => setFormData(prev => ({ ...prev, reportImages: prev.reportImages?.filter((_, idx) => idx !== i) }))}
                                    className="absolute -top-1 -right-1 bg-red-600 text-white w-6 h-6 flex items-center justify-center rounded-full opacity-100 lg:opacity-0 lg:group-hover:opacity-100 transition-opacity shadow-sm"
                                    type="button"
                                    aria-label="Xóa ảnh"
                                >
                                    <X className="w-3 h-3" />
                                </button>
                            </div>
                        ))}
                    </div>
                </div>
            </div>

            {/* DANH MỤC TÀI LIỆU HỖ TRỢ */}
            <div className="pt-4 border-t border-slate-100 dark:border-slate-800 space-y-3">
                <h3 className="text-slate-700 dark:text-slate-300 font-bold uppercase tracking-widest flex items-center gap-2 text-[10px]"><FileCheck className="w-3.5 h-3.5 text-blue-500 dark:text-blue-400"/> DANH MỤC TÀI LIỆU HỖ TRỢ</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
                    {(formData.supportingDocs || []).map(doc => (
                        <button key={doc.id} onClick={() => toggleDoc(doc.id)} className={`min-h-[44px] flex items-center gap-2 p-2.5 rounded-xl border transition-all text-left ${doc.verified ? 'bg-blue-50 dark:bg-blue-900/20 border-blue-200 dark:border-blue-800 text-blue-700 dark:text-blue-300 shadow-sm' : 'bg-slate-50 dark:bg-slate-800/50 border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400'}`} type="button">
                            {doc.verified ? <CheckSquare className="w-4 h-4 shrink-0" /> : <Square className="w-4 h-4 shrink-0" />}
                            <span className="text-[10px] font-bold uppercase leading-tight">{doc.name}</span>
                        </button>
                    ))}
                </div>
                <div className="flex gap-2 pt-2 max-w-2xl">
                    <input value={newDocName} onChange={e => setNewDocName(e.target.value)} className="flex-1 min-h-[44px] lg:min-h-[38px] px-3 py-2 border border-slate-200 dark:border-slate-700 rounded-lg text-xs outline-none focus:ring-1 ring-blue-100 shadow-inner bg-white dark:bg-slate-900" placeholder="Thêm tài liệu hỗ trợ khác..."/>
                    <button type="button" onClick={addCustomDoc} className="min-h-[44px] lg:min-h-[38px] px-5 py-2 bg-slate-800 text-white rounded-lg text-[10px] font-black uppercase tracking-widest active:scale-95 transition-all shadow-md shrink-0">Thêm</button>
                </div>
                <BookingReferenceDocsCard
                    bookingCode={formData.booking_code}
                    supportingDocs={formData.supportingDocs}
                    referenceDocs={formData.referenceDocs}
                />
            </div>
        </section>

        {/* II. DANH MỤC VẬT TƯ GIA CÔNG */}
        <section className="space-y-3">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 px-1">
                <h3 className="font-bold text-slate-700 dark:text-slate-300 uppercase tracking-widest flex items-center gap-2 text-xs">
                    <ClipboardList className="w-4 h-4 text-teal-600"/> II. DANH MỤC VẬT TƯ GIA CÔNG ({formData.materials?.length || 0})
                </h3>
                <div className="flex flex-wrap items-center gap-2">
                    <div className="relative flex-1 sm:flex-initial">
                        <input 
                            type="text" 
                            placeholder="Tìm vật tư..." 
                            value={matSearchInput}
                            onChange={e => setMatSearchInput(e.target.value)}
                            onBlur={handleCommitMatSearch}
                            onKeyDown={handleKeyDownMatSearch}
                            className="pl-8 pr-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-xs w-full sm:w-52 min-h-[44px] lg:min-h-[38px] outline-none focus:ring-1 ring-teal-100 shadow-sm"
                        />
                        <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400 dark:text-slate-500" />
                    </div>
                    <button onClick={handleAddMaterial} className="min-h-[44px] lg:min-h-[38px] bg-teal-600 text-white rounded-lg shadow active:scale-95 transition-all flex items-center gap-1.5 px-4 hover:bg-teal-700 shrink-0" type="button">
                        <Plus className="w-4 h-4"/> <span className="text-[11px] font-bold uppercase">Thêm Vật Tư</span>
                    </button>
                </div>
            </div>
            
            <div className="space-y-3">
                {filteredMaterials.map((mat, filteredIdx) => {
                    const realIdx = (formData.materials || []).findIndex(m => m.id === mat.id);
                    const matIdx = realIdx >= 0 ? realIdx : filteredIdx;
                    const isExp = expandedMaterial === mat.id;
                    const passRate = calcQtyRatePercent(mat.passQty, mat.inspectQty, 1);
                    const failRate = calcQtyRatePercent(mat.failQty, mat.inspectQty, 1);
                    
                    const allMatItems = mat.items || [];
                    const selectedMatItems = allMatItems.filter(it => it.isSelected !== false);
                    const hasFail = selectedMatItems.some(it => it.status === CheckStatus.FAIL);
                    const hasCond = selectedMatItems.some(it => it.status === CheckStatus.CONDITIONAL);
                    const allPass = selectedMatItems.length > 0 && selectedMatItems.every(it => it.status === CheckStatus.PASS);

                    const currentCat = String(mat.category || '').trim();
                    const categoryOptions = [
                        ...(currentCat && !sqcGroups.some(g => g.toLowerCase() === currentCat.toLowerCase())
                            ? [{ value: currentCat, label: currentCat, description: 'Từ PO / Booking — chọn nhóm để nạp tiêu chí' }]
                            : []),
                        ...sqcGroups.map(g => ({
                            value: g,
                            label: g,
                            description: `${sqcGroupCounts.get(g) || 0} tiêu chí`,
                        })),
                    ];
                    const matchingGroupTemplates = currentCat
                        ? sqcTpl.filter(t => String(t?.category || '').trim().toLowerCase() === currentCat.toLowerCase())
                        : [];
                    const existingLabelsSet = new Set(
                        allMatItems.map(it => String(it?.label || it?.name || '').trim().toLowerCase()).filter(Boolean)
                    );
                    const missingGroupCount = matchingGroupTemplates.filter(t => {
                        const k = String(t?.label || t?.name || '').trim().toLowerCase();
                        return k && !existingLabelsSet.has(k);
                    }).length;
                    const allSelected = allMatItems.length > 0 && selectedMatItems.length === allMatItems.length;
                    
                    return (
                    <div key={mat.id} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-700 shadow-sm overflow-hidden">
                        <div className={`p-3 flex items-center justify-between cursor-pointer transition-colors ${isExp ? 'bg-teal-50/50 border-b border-teal-100' : 'bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800/50 dark:bg-slate-800/50'}`} onClick={() => setExpandedMaterial(isExp ? null : mat.id)}>
                            <div className="flex items-center gap-3 flex-1 overflow-hidden">
                                <div className={`w-8 h-8 rounded-lg flex items-center justify-center text-[10px] font-bold shrink-0 shadow-sm tabular-nums ${isExp ? 'bg-teal-600 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 dark:text-slate-500'}`}>{filteredIdx + 1}</div>
                                <div className="flex-1 overflow-hidden">
                                    <div className="flex items-center gap-2">
                                        <h4 className="font-bold text-slate-800 dark:text-slate-200 uppercase tracking-tight truncate text-xs">{mat.name || 'HẠNG MỤC MỚI'}</h4>
                                        <div className="flex gap-1 shrink-0">
                                            {allPass && <span className="bg-green-600 text-white px-2 py-0.5 rounded-full text-[7px] font-black uppercase tracking-widest shadow-sm flex items-center gap-1"><CheckCircle className="w-2.5 h-2.5"/> ĐẠT</span>}
                                            {hasFail && <span className="bg-red-600 text-white px-2 py-0.5 rounded-full text-[7px] font-black uppercase tracking-widest shadow-sm flex items-center gap-1 animate-pulse"><AlertTriangle className="w-2.5 h-2.5"/> NCR</span>}
                                            {hasCond && <span className="bg-amber-500 text-white px-2 py-0.5 rounded-full text-[7px] font-black uppercase tracking-widest shadow-sm flex items-center gap-1"><Info className="w-2.5 h-2.5"/> CĐK</span>}
                                        </div>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2 mt-0.5 text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
                                        {mat.materialCode && <span className="font-bold font-mono text-slate-600 dark:text-slate-300 uppercase">{mat.materialCode}</span>}
                                        {mat.projectCode && <span className="font-bold text-blue-700 dark:text-blue-400 uppercase">{mat.projectCode}</span>}
                                        <span className="font-bold uppercase">SL: {mat.deliveryQty} {mat.unit}</span>
                                        <span aria-hidden="true">·</span>
                                        <span className="font-bold text-green-600 dark:text-green-500 uppercase">{passRate}% ĐẠT</span>
                                        {allMatItems.length > 0 && (
                                            <>
                                                <span aria-hidden="true">·</span>
                                                <span className="font-semibold text-teal-600 dark:text-teal-400">Chọn {selectedMatItems.length}/{allMatItems.length} tiêu chí</span>
                                            </>
                                        )}
                                    </div>
                                </div>
                            </div>
                            <div className="flex items-center gap-1.5">
                                <button onClick={(e) => { e.stopPropagation(); setDeleteMatIdx(matIdx); }} className="min-w-[44px] min-h-[44px] lg:min-w-[36px] lg:min-h-[36px] flex items-center justify-center text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 rounded-md" type="button" aria-label="Xóa vật tư"><Trash2 className="w-4 h-4"/></button>
                                {isExp ? <ChevronUp className="w-5 h-5 text-teal-500"/> : <ChevronDown className="w-5 h-5 text-slate-400 dark:text-slate-500"/>}
                            </div>
                        </div>
                        {isExp && (
                            <div className="p-4 space-y-4 bg-white dark:bg-slate-900 border-t border-slate-50 dark:border-slate-800">
                                {/* CLASSIFICATION MATRIX */}
                                <div className="bg-slate-50 dark:bg-slate-800/50 p-4 rounded-xl border border-slate-200 dark:border-slate-700 grid grid-cols-1 md:grid-cols-12 gap-4 shadow-inner">
                                    <div className="md:col-span-3 space-y-1.5">
                                        <label className="text-[9px] font-black text-slate-400 dark:text-slate-500 uppercase tracking-widest ml-1 flex items-center gap-1.5">
                                            PHÂN LOẠI
                                        </label>
                                        <Combobox
                                            value={mat.scope || 'COMMON'}
                                            onChange={val => updateMaterial(matIdx, 'scope', val || 'COMMON')}
                                            allowClear={false}
                                            ariaLabel="Phân loại"
                                            options={[
                                                { value: 'COMMON', label: 'DÙNG CHUNG' },
                                                { value: 'PROJECT', label: 'CÔNG TRÌNH' },
                                            ]}
                                        />
                                    </div>
                                    <div className="md:col-span-3 space-y-1.5">
                                        <label className="text-[9px] font-black text-slate-400 dark:text-slate-500 uppercase tracking-widest ml-1 flex items-center gap-1.5">
                                            MÃ DỰ ÁN
                                        </label>
                                        <div className="relative flex items-center">
                                            <input 
                                                value={mat.projectCode || ''} 
                                                onChange={e => updateMaterial(matIdx, 'projectCode', e.target.value.toUpperCase())} 
                                                onBlur={() => mat.scope === 'PROJECT' && lookupMaterialProject(mat.projectCode || '', matIdx)}
                                                disabled={mat.scope === 'COMMON'}
                                                className={`w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-lg font-bold text-xs min-h-[44px] lg:min-h-[40px] outline-none transition-all shadow-sm ${mat.scope === 'COMMON' ? 'bg-slate-100 dark:bg-slate-800 text-slate-400 dark:text-slate-500' : 'bg-white dark:bg-slate-900 focus:ring-2 ring-teal-100'}`} 
                                                placeholder="Mã CT..."
                                            />
                                        </div>
                                    </div>
                                    <div className="md:col-span-6 space-y-1.5">
                                        <label className="text-[9px] font-black text-slate-400 dark:text-slate-500 uppercase tracking-widest ml-1 flex items-center gap-1.5">
                                            TÊN CÔNG TRÌNH
                                        </label>
                                        <div className="relative flex items-center">
                                            <input 
                                                value={mat.projectName || ''} 
                                                readOnly 
                                                className="w-full px-3 py-2 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg font-bold text-xs min-h-[44px] lg:min-h-[40px] text-slate-500 dark:text-slate-400 uppercase truncate" 
                                                placeholder="..."
                                            />
                                            {isLookupLoading && mat.scope === 'PROJECT' && <Loader2 className="absolute right-3 w-4 h-4 animate-spin text-teal-500" />}
                                        </div>
                                    </div>
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
                                  <div className="sm:col-span-4 md:col-span-3">
                                      <label className="text-[9px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-widest block mb-1">Chủng loại (Nhóm vật tư)</label>
                                      <Combobox
                                          value={currentCat || null}
                                          onChange={val => updateMaterial(matIdx, 'category', val || '')}
                                          allowClear={true}
                                          placeholder="Chọn chủng loại..."
                                          searchPlaceholder="Tìm nhóm vật tư..."
                                          ariaLabel="Chủng loại vật tư"
                                          options={categoryOptions}
                                      />
                                  </div>
                                  <div className="sm:col-span-3 md:col-span-2">
                                      <label className="text-[9px] font-black text-blue-600 dark:text-blue-400 uppercase tracking-widest block mb-1">Loại kiểm</label>
                                      <Combobox
                                          value={mat.inspectType || '100%'}
                                          onChange={val => updateMaterial(matIdx, 'inspectType', (val || '100%') as any)}
                                          allowClear={false}
                                          ariaLabel="Loại kiểm"
                                          options={[
                                              { value: '100%', label: '100%' },
                                              { value: 'AQL', label: 'AQL' },
                                          ]}
                                      />
                                  </div>
                                  <div className="sm:col-span-5 md:col-span-7">
                                      <label className="text-[9px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-widest block mb-1">Tên Vật Tư Gia Công *</label>
                                      <input value={mat.name} onChange={e => updateMaterial(matIdx, 'name', e.target.value)} className="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-md font-bold focus:ring-1 ring-teal-500 outline-none text-xs min-h-[44px] lg:min-h-[38px] shadow-sm uppercase bg-white dark:bg-slate-900" placeholder="Tên sản phẩm..."/>
                                  </div>
                                </div>
                                
                                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-3 bg-slate-50 dark:bg-slate-800/50 p-3 rounded-xl border border-slate-200 dark:border-slate-700 shadow-inner">
                                    <div className="space-y-1">
                                        <label className="text-[9px] font-bold text-slate-500 dark:text-slate-400 uppercase block text-center">SL Giao(DN)</label>
                                        <input onKeyDown={(e) => { 
    
    // Also prevent invalid characters like 'e', '+', '-' if it's supposed to be positive numbers
    if (['e', 'E', '+', '-'].includes(e.key)) {
        e.preventDefault();
    }
}} type="text" inputMode="decimal" value={mat.deliveryQty} onChange={e => updateMaterial(matIdx, 'deliveryQty', e.target.value)} className="w-full px-2 py-1.5 border border-slate-300 dark:border-slate-600 rounded-md font-bold text-center bg-white dark:bg-slate-900 text-xs min-h-[44px] lg:min-h-[38px] shadow-sm tabular-nums"/>
                                    </div>
                                    <div className="space-y-1">
                                        <label className="text-[9px] font-bold text-slate-500 dark:text-slate-400 uppercase block text-center">ĐVT</label>
                                        <div className="relative">
                                            <input 
                                                list="unit-list" 
                                                value={mat.unit} 
                                                onChange={e => updateMaterial(matIdx, 'unit', e.target.value.toUpperCase())} 
                                                className="w-full px-2 py-1.5 border border-slate-300 dark:border-slate-600 rounded-md font-black text-center bg-white dark:bg-slate-900 text-xs min-h-[44px] lg:min-h-[38px] shadow-sm uppercase" 
                                                placeholder="Tìm/Thêm..."
                                            />
                                            <datalist id="unit-list">
                                                {UNIT_OPTIONS.map(opt => <option key={opt} value={opt} />)}
                                            </datalist>
                                        </div>
                                    </div>
                                    <div className="space-y-1">
                                        <label className="text-[9px] font-bold text-teal-600 dark:text-teal-400 uppercase block text-center">SL Kiểm tra</label>
                                        <input onKeyDown={(e) => { 
    
    // Also prevent invalid characters like 'e', '+', '-' if it's supposed to be positive numbers
    if (['e', 'E', '+', '-'].includes(e.key)) {
        e.preventDefault();
    }
}} type="text" inputMode="decimal" value={mat.inspectQty} onChange={e => updateMaterial(matIdx, 'inspectQty', e.target.value)} className="w-full px-2 py-1.5 border border-teal-300 rounded-md font-bold text-center bg-white dark:bg-slate-900 text-xs min-h-[44px] lg:min-h-[38px] shadow-sm text-teal-700 dark:text-teal-300 tabular-nums"/>
                                    </div>
                                    <div className="space-y-1">
                                        <label className="text-[9px] font-bold text-green-600 dark:text-green-500 uppercase flex items-center justify-between px-1"><span>Đạt</span><span className="text-[8px] bg-green-100 dark:bg-green-900/30 px-1 rounded tabular-nums">{passRate}%</span></label>
                                        <input onKeyDown={(e) => { 
    
    // Also prevent invalid characters like 'e', '+', '-' if it's supposed to be positive numbers
    if (['e', 'E', '+', '-'].includes(e.key)) {
        e.preventDefault();
    }
}} type="text" inputMode="decimal" value={mat.passQty} onChange={e => updateMaterial(matIdx, 'passQty', e.target.value)} className="w-full px-2 py-1.5 border border-green-300 rounded-md font-bold text-center text-green-700 dark:text-green-400 bg-white dark:bg-slate-900 text-xs min-h-[44px] lg:min-h-[38px] shadow-sm tabular-nums"/>
                                    </div>
                                    <div className="space-y-1 col-span-2 sm:col-span-1">
                                        <label className="text-[9px] font-bold text-red-600 dark:text-red-400 uppercase flex items-center justify-between px-1"><span>Lỗi</span><span className="text-[8px] bg-red-100 px-1 rounded tabular-nums">{failRate}%</span></label>
                                        <input onKeyDown={(e) => { 
    
    // Also prevent invalid characters like 'e', '+', '-' if it's supposed to be positive numbers
    if (['e', 'E', '+', '-'].includes(e.key)) {
        e.preventDefault();
    }
}} type="text" inputMode="decimal" value={mat.failQty} onChange={e => updateMaterial(matIdx, 'failQty', e.target.value)} className="w-full px-2 py-1.5 border border-red-300 rounded-md font-bold text-center text-red-700 dark:text-red-400 bg-white dark:bg-slate-900 text-xs min-h-[44px] lg:min-h-[38px] shadow-sm tabular-nums"/>
                                    </div>
                                </div>

                                <div className="space-y-3 mt-4 border-t border-slate-100 dark:border-slate-800 pt-4">
                                    <div className="flex flex-wrap justify-between items-center gap-2 px-1">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <h5 className="text-[10px] font-black text-slate-700 dark:text-slate-300 uppercase tracking-widest flex items-center gap-2">
                                                <CheckSquare className="w-4 h-4 text-teal-600"/> DANH MỤC HẠNG MỤC KIỂM TRA
                                            </h5>
                                            {allMatItems.length > 0 && (
                                                <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-400 tabular-nums">
                                                    · Đang chọn {selectedMatItems.length}/{allMatItems.length} mục
                                                </span>
                                            )}
                                        </div>
                                        <div className="flex flex-wrap items-center gap-1.5">
                                            {allMatItems.length > 0 && (
                                                <button
                                                    type="button"
                                                    onClick={() => setAllMaterialItemsSelection(matIdx, !allSelected)}
                                                    className="min-h-[44px] lg:min-h-[34px] px-3 py-1.5 text-[10px] font-bold uppercase tracking-wide rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 whitespace-nowrap shrink-0 transition-colors"
                                                >
                                                    {allSelected ? 'Bỏ chọn hết' : 'Chọn tất cả'}
                                                </button>
                                            )}
                                            {missingGroupCount > 0 && (
                                                <button
                                                    type="button"
                                                    onClick={() => loadMissingTemplateItemsForMaterial(matIdx)}
                                                    className="min-h-[44px] lg:min-h-[34px] px-3 py-1.5 text-[10px] font-bold uppercase tracking-wide rounded-lg border border-teal-200 dark:border-teal-800 bg-teal-50 dark:bg-teal-900/20 text-teal-700 dark:text-teal-300 hover:bg-teal-100 dark:hover:bg-teal-900/40 whitespace-nowrap shrink-0 transition-colors tabular-nums"
                                                >
                                                    + Nạp mẫu ({missingGroupCount})
                                                </button>
                                            )}
                                            <button 
                                                onClick={() => {
                                                    const newItem: CheckItem = { 
                                                        id: `chk_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
                                                        category: mat.category || '',
                                                        label: '',
                                                        status: CheckStatus.PENDING,
                                                        notes: '',
                                                        images: [],
                                                        isSelected: true
                                                    };
                                                    const nextMats = [...(formData.materials || [])];
                                                    nextMats[matIdx] = { ...nextMats[matIdx], items: [...(nextMats[matIdx].items || []), newItem] };
                                                    setFormData(prev => ({ ...prev, materials: nextMats }));
                                                }}
                                                className="min-w-[44px] min-h-[44px] lg:min-w-[34px] lg:min-h-[34px] px-2.5 flex items-center justify-center gap-1 text-teal-600 hover:bg-teal-50 dark:hover:bg-slate-800 rounded-lg border border-teal-200 dark:border-slate-700 whitespace-nowrap shrink-0"
                                                type="button"
                                                aria-label="Thêm hạng mục"
                                            >
                                                <Plus className="w-4 h-4" />
                                                <span className="text-[10px] font-bold uppercase hidden sm:inline">Thêm mục</span>
                                            </button>
                                        </div>
                                    </div>

                                    {allMatItems.length === 0 ? (
                                        <div className="p-4 rounded-xl border border-dashed border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/30 text-center space-y-1">
                                            <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                                                Chưa có hạng mục kiểm tra cho vật tư này
                                            </p>
                                            <p className="text-[11px] text-slate-500 dark:text-slate-400">
                                                Chọn Chủng loại (Nhóm vật tư) ở trên để tự động nạp tiêu chí mẫu, hoặc bấm "+ Thêm mục".
                                            </p>
                                        </div>
                                    ) : (
                                        allMatItems.map((item, itemIdx) => {
                                            const isItemSelected = item.isSelected !== false;
                                            return (
                                            <div key={item.id || itemIdx} className={`rounded-xl p-3 border transition-opacity ${
                                                !isItemSelected
                                                    ? 'bg-slate-50/80 dark:bg-slate-800/40 border-slate-200 dark:border-slate-700 opacity-65'
                                                    : item.status === CheckStatus.FAIL
                                                    ? 'border-red-300 bg-red-50 dark:bg-red-900/10 shadow-sm'
                                                    : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 shadow-sm'
                                            }`}>
                                                <div className={`flex justify-between items-center gap-2 ${isItemSelected ? 'mb-2 border-b border-slate-50 dark:border-slate-800 pb-2' : ''}`}>
                                                    <button
                                                        type="button"
                                                        onClick={() => toggleMaterialItemSelection(matIdx, itemIdx)}
                                                        aria-pressed={isItemSelected}
                                                        aria-label={isItemSelected ? `Bỏ chọn hạng mục ${item.label || ''}` : `Chọn hạng mục ${item.label || ''}`}
                                                        className="min-w-[44px] min-h-[44px] lg:min-w-[34px] lg:min-h-[34px] flex items-center justify-center rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0 transition-colors"
                                                    >
                                                        {isItemSelected ? (
                                                            <CheckSquare className="w-5 h-5 text-teal-600 dark:text-teal-400" />
                                                        ) : (
                                                            <Square className="w-5 h-5 text-slate-400 dark:text-slate-500" />
                                                        )}
                                                    </button>
                                                    <div className="flex-1 min-w-0">
                                                        {isItemSelected ? (
                                                            <input 
                                                                value={item.label || ''} 
                                                                onChange={e => updateMaterialItem(matIdx, itemIdx, 'label', e.target.value)} 
                                                                className="w-full min-h-[44px] lg:min-h-[34px] font-bold bg-transparent outline-none text-slate-800 dark:text-slate-200 uppercase text-xs" 
                                                                placeholder="Tên hạng mục..." 
                                                            />
                                                        ) : (
                                                            <div className="flex flex-wrap items-center gap-2 py-1">
                                                                <span className="font-semibold text-slate-500 dark:text-slate-400 uppercase text-xs line-through">
                                                                    {item.label || 'Hạng mục chưa đặt tên'}
                                                                </span>
                                                                <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                                                                    · Không áp dụng (sẽ không lưu)
                                                                </span>
                                                            </div>
                                                        )}
                                                    </div>
                                                    <button 
                                                        onClick={() => {
                                                            const nextMats = [...(formData.materials || [])];
                                                            nextMats[matIdx].items = (nextMats[matIdx].items || []).filter((_, i) => i !== itemIdx);
                                                            setFormData(prev => ({ ...prev, materials: nextMats }));
                                                        }}
                                                        className="min-w-[44px] min-h-[44px] lg:min-w-[34px] lg:min-h-[34px] flex items-center justify-center text-slate-400 hover:text-red-500 rounded-lg hover:bg-red-50 dark:hover:bg-red-900/20 shrink-0"
                                                        type="button"
                                                        aria-label="Xóa hạng mục"
                                                    >
                                                        <Trash2 className="w-4 h-4" />
                                                    </button>
                                                </div>
                                                
                                                {isItemSelected && (
                                                    <div className="space-y-2">
                                                        <textarea 
                                                            value={item.notes || ''}
                                                            onChange={e => updateMaterialItem(matIdx, itemIdx, 'notes', e.target.value)}
                                                            className="w-full px-3 py-2 border border-slate-200 dark:border-slate-700 rounded-lg text-xs outline-none focus:ring-1 ring-teal-100 bg-white dark:bg-slate-900"
                                                            placeholder="Ghi chú kết quả..."
                                                            rows={2}
                                                        />
                                                        
                                                        <div className="flex flex-wrap gap-2 items-center justify-between">
                                                            <div className="flex bg-slate-100 dark:bg-slate-800 p-1 rounded-lg gap-1 border border-slate-200 dark:border-slate-700 w-fit">
                                                                {[CheckStatus.PASS, CheckStatus.FAIL, CheckStatus.CONDITIONAL].map(st => (
                                                                    <button key={st} onClick={() => updateMaterialItem(matIdx, itemIdx, 'status', st)} className={`min-h-[44px] lg:min-h-[34px] px-3 py-1.5 rounded-md font-bold uppercase transition-all text-[10px] ${item.status === st ? (st === CheckStatus.PASS ? 'bg-green-600 text-white shadow-sm' : st === CheckStatus.FAIL ? 'bg-red-600 text-white shadow-sm' : 'bg-amber-500 text-white shadow-sm') : 'text-slate-500 dark:text-slate-400 hover:bg-white dark:hover:bg-slate-900'}`} type="button">{st === CheckStatus.PASS ? 'Đạt' : st === CheckStatus.FAIL ? 'Hỏng' : 'CĐK'}</button>
                                                                ))}
                                                            </div>
                                                            <div className="flex items-center gap-1.5">
                                                                <button onClick={() => { setActiveUploadContext({ type: 'ITEM', matIdx, itemIdx }); cameraInputRef.current?.click(); }} className="min-w-[44px] min-h-[44px] lg:min-w-[36px] lg:min-h-[36px] flex items-center justify-center bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-500 dark:text-slate-400 hover:text-teal-600" type="button" aria-label="Chụp ảnh hạng mục"><Camera className="w-4 h-4"/></button>
                                                                <button onClick={() => { setActiveUploadContext({ type: 'ITEM', matIdx, itemIdx }); fileInputRef.current?.click(); }} className="min-w-[44px] min-h-[44px] lg:min-w-[36px] lg:min-h-[36px] flex items-center justify-center bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-500 dark:text-slate-400 hover:text-teal-600" type="button" aria-label="Chọn ảnh hạng mục"><ImageIcon className="w-4 h-4"/></button>
                                                            </div>
                                                        </div>
                                                        
                                                        <div className="flex gap-2 overflow-x-auto no-scrollbar min-h-[48px] py-1">
                                                            {(item.images || []).map((img, i) => (
                                                                <div key={i} className="relative group shrink-0">
                                                                    <div className="cursor-zoom-in" onClick={() => handleEditImage(item.images || [], i, { type: 'ITEM', matIdx, itemIdx })}>
                                                                        <img src={getProxyImageUrl(img)} alt="Ảnh item" className="w-12 h-12 rounded-lg border border-slate-200 dark:border-slate-700 object-cover shadow-sm" referrerPolicy="no-referrer" />
                                                                    </div>
                                                                    <button type="button" aria-label="Xóa ảnh" onClick={() => {
                                                                        const nextMats = [...(formData.materials || [])];
                                                                        const nextItems = [...(nextMats[matIdx].items || [])];
                                                                        nextItems[itemIdx].images = nextItems[itemIdx].images?.filter((_, idx) => idx !== i);
                                                                        nextMats[matIdx].items = nextItems;
                                                                        setFormData(prev => ({ ...prev, materials: nextMats }));
                                                                    }} className="absolute -top-1 -right-1 bg-red-600 text-white w-6 h-6 flex items-center justify-center rounded-full opacity-100 lg:opacity-0 lg:group-hover:opacity-100 transition-opacity shadow-sm"><X className="w-3 h-3"/></button>
                                                                </div>
                                                            ))}
                                                        </div>
                                                    </div>
                                                )}
                                            </div>
                                        )})
                                    )}
                                </div>

                                {/* MATERIAL IMAGES SECTION */}
                                <div className="mt-6 pt-4 border-t border-slate-200 dark:border-slate-700 space-y-3">
                                    <div className="flex justify-between items-center px-1">
                                        <label className="text-[10px] font-black text-indigo-600 dark:text-indigo-400 uppercase tracking-widest flex items-center gap-2">
                                            <ImageIcon className="w-4 h-4"/> HÌNH ẢNH SẢN PHẨM
                                        </label>
                                        <div className="flex gap-2">
                                            <button 
                                                onClick={() => { setActiveUploadContext({ type: 'MATERIAL', matIdx }); cameraInputRef.current?.click(); }} 
                                                className="min-w-[44px] min-h-[44px] lg:min-w-[38px] lg:min-h-[38px] flex items-center justify-center bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-500 dark:text-slate-400 hover:text-indigo-600 active:scale-95 transition-all shadow-sm" 
                                                type="button"
                                                aria-label="Chụp ảnh sản phẩm"
                                            >
                                                <Camera className="w-4 h-4" />
                                            </button>
                                            <button 
                                                onClick={() => { setActiveUploadContext({ type: 'MATERIAL', matIdx }); fileInputRef.current?.click(); }} 
                                                className="min-w-[44px] min-h-[44px] lg:min-w-[38px] lg:min-h-[38px] flex items-center justify-center bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-500 dark:text-slate-400 hover:text-indigo-600 active:scale-95 transition-all shadow-sm" 
                                                type="button"
                                                aria-label="Chọn ảnh sản phẩm"
                                            >
                                                <ImageIcon className="w-4 h-4" />
                                            </button>
                                        </div>
                                    </div>
                                    <div className="flex gap-2 overflow-x-auto no-scrollbar min-h-[56px] py-2 px-1">
                                        {(mat.images || []).map((img, i) => (
                                            <div key={i} className="relative group shrink-0">
                                                <img 
                                                    src={getProxyImageUrl(img)} 
                                                    className="w-14 h-14 rounded-xl border border-slate-200 dark:border-slate-700 object-cover cursor-zoom-in shadow-md" 
                                                    onClick={() => handleEditImage(mat.images!, i, { type: 'MATERIAL', matIdx })} 
                                                    referrerPolicy="no-referrer"
                                                />
                                                <button
                                                    onClick={() => {
                                                        const nextMats = [...(formData.materials || [])];
                                                        const imgs = [...(nextMats[matIdx].images || [])];
                                                        imgs.splice(i, 1);
                                                        nextMats[matIdx].images = imgs;
                                                        setFormData(prev => ({ ...prev, materials: nextMats }));
                                                    }}
                                                    className="absolute -top-1.5 -right-1.5 bg-red-600 text-white w-6 h-6 flex items-center justify-center rounded-full opacity-100 lg:opacity-0 lg:group-hover:opacity-100 transition-opacity shadow-lg"
                                                    type="button"
                                                    aria-label="Xóa ảnh sản phẩm"
                                                >
                                                    <X className="w-3 h-3" />
                                                </button>
                                            </div>
                                        ))}
                                        {(!mat.images || mat.images.length === 0) && (
                                            <div className="flex-1 h-14 flex items-center justify-center border-2 border-dashed border-slate-100 dark:border-slate-800 rounded-2xl bg-slate-50 dark:bg-slate-800/30">
                                                <p className="text-[9px] font-bold text-slate-300 uppercase tracking-widest">CHƯA CÓ ẢNH SẢN PHẨM</p>
                                            </div>
                                        )}
                                    </div>
                                </div>

                            </div>
                        )}
                    </div>
                );})}
            </div>
        </section>

        {/* III. XÁC NHẬN */}
        <section className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-700 shadow-sm space-y-4">
            <h3 className="text-teal-800 border-b border-teal-50 pb-2 mb-1 font-bold uppercase tracking-widest flex items-center gap-2 text-xs"><PenTool className="w-4 h-4"/> III. XÁC NHẬN BÁO CÁO</h3>
            <textarea value={formData.summary} onChange={e => handleInputChange('summary', e.target.value)} className="w-full p-3 bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-xl font-medium text-slate-700 dark:text-slate-300 outline-none focus:bg-white dark:bg-slate-900 h-24 resize-none text-[11px] shadow-inner" placeholder="Nhập ghi chú / nhận xét tổng quát của QC..."/>
            <div className="pt-2">
                <SignaturePad 
                label={`QC Ký Tên (${user.name})`} 
                value={formData.signature} 
                onChange={sig => setFormData({...formData, signature: sig})} 
                uploadContext={{ entityId: formData.id || 'new', type: 'INSPECTION', role: 'SIGNATURE_QC' }}
            />
            </div>
        </section>
      </div>

      <div className="px-4 py-3 lg:pr-24 border-t border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 flex items-center justify-between gap-3 sticky bottom-0 z-40 pb-[calc(env(safe-area-inset-bottom)+0.75rem)] shadow-[0_-5px_15px_rgba(0,0,0,0.05)]">
        <button onClick={onCancel} className="min-h-[44px] lg:min-h-[40px] px-6 text-slate-500 dark:text-slate-400 font-bold uppercase tracking-widest hover:bg-slate-50 dark:hover:bg-slate-800/50 rounded-xl transition-all border border-slate-200 dark:border-slate-700 text-[10px]" type="button">HỦY BỎ</button>
        <button onClick={handleSubmit} disabled={isSaving || isProcessingImages} className="min-h-[44px] lg:min-h-[40px] flex-1 bg-teal-700 text-white font-bold uppercase tracking-widest rounded-xl shadow-lg hover:bg-teal-800 active:scale-95 flex items-center justify-center gap-2 disabled:opacity-50 text-[10px] transition-all" type="button">
            {isSaving ? <Loader2 className="w-4 h-4 animate-spin"/> : <Save className="w-4 h-4"/>}
            <span>GỬI DUYỆT SQC-VT</span>
        </button>
      </div>

      <ConfirmDialog
        open={deleteMatIdx !== null}
        variant="danger"
        title="Xóa hạng mục vật tư?"
        message="Bạn có chắc chắn muốn xóa mục vật tư này khỏi báo cáo SQC-VT không?"
        confirmLabel="Xóa mục"
        onConfirm={() => {
          if (deleteMatIdx !== null) {
            setFormData(prev => ({ ...prev, materials: prev.materials?.filter((_, i) => i !== deleteMatIdx) }));
          }
          setDeleteMatIdx(null);
        }}
        onCancel={() => setDeleteMatIdx(null)}
      />

      <ConfirmDialog
        open={pendingBookingPrefill !== null}
        variant="info"
        title="Cập nhật hạng mục từ Book QC?"
        message="Phiếu hiện đã có danh sách vật tư. Bạn có muốn thay thế danh mục vật tư theo lịch Book QC vừa chọn không?"
        confirmLabel="Thay thế danh mục"
        cancelLabel="Giữ danh mục hiện tại"
        onConfirm={() => {
          if (pendingBookingPrefill) {
            applyBookingPrefill(pendingBookingPrefill, true);
            if (pendingBookingPrefill.po_number) {
              void lookupAndApplyPoMaterials(pendingBookingPrefill.po_number, {
                keepFallbackIfEmpty: true,
                suppressAlert: true,
                force: true,
              });
            }
          }
          setPendingBookingPrefill(null);
        }}
        onCancel={() => setPendingBookingPrefill(null)}
      />

      {showScanner && <QRScannerModal onClose={() => setShowScanner(false)} onScan={data => { handleInputChange('po_number', data.toUpperCase()); setShowScanner(false); void lookupAndApplyPoMaterials(data.toUpperCase(), { force: true }); }} />}
      {editorState && <ImageEditorModal images={editorState.images} initialIndex={editorState.index} onClose={() => setEditorState(null)} onSave={onImageSave} readOnly={false}/>}
      
      <input type="file" ref={fileInputRef} className="hidden" accept="image/*" multiple onChange={handleFileUpload} />
      <input type="file" ref={cameraInputRef} className="hidden" accept="image/*" capture="environment" onChange={handleFileUpload} />
    </div>
  );
};
