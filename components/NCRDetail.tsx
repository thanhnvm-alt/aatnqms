
import React, { useState, useRef, useEffect, useMemo } from 'react';
import { NCR, User, DefectLibraryItem, NCRComment, Role, ModuleId, hasPermission } from '../types';
import { 
    ArrowLeft, Calendar, User as UserIcon, AlertTriangle, 
    CheckCircle2, Clock, MessageSquare, Camera, Paperclip, 
    Send, Loader2, BrainCircuit, Maximize2, Plus, 
    X, FileText, Image as ImageIcon, Save, Sparkles, BookOpen,
    ChevronDown, Filter, RefreshCw, ShieldCheck, PenTool, AlertOctagon,
    Edit3, Search, Download
} from 'lucide-react';
import { ImageEditorModal } from './ImageEditorModal';
import { fetchDefectLibrary, saveNcrMapped, uploadQMSImage, createNotification, fetchUsers, fetchRoles } from '../services/apiService';
import { generateNCRSuggestions } from '../services/geminiService';
import { getProxyImageUrl } from '../src/utils';
import { Combobox, ConfirmDialog } from '../src/components/qms';
import { PdfExportModal } from '../src/components/PdfExportModal';

interface NCRDetailProps {
  ncr: NCR;
  user: User;
  onBack: () => void;
  onViewInspection: (id: string) => void;
  onUpdate?: () => void;
}

export const NCRDetail: React.FC<NCRDetailProps> = ({ ncr: initialNcr, user, onBack, onViewInspection, onUpdate }) => {
  const [ncr, setNcr] = useState<NCR>(initialNcr);
  const [formData, setFormData] = useState<NCR>(initialNcr);
  const [isEditing, setIsEditing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isAiLoading, setIsAiLoading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  
  const [newComment, setNewComment] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [commentAttachments, setCommentAttachments] = useState<string[]>([]);
  
  const [library, setLibrary] = useState<DefectLibraryItem[]>([]);
  const [showLibrary, setShowLibrary] = useState(false);

  const [lightboxState, setLightboxState] = useState<{ images: string[]; index: number; context?: string } | null>(null);
  const [showCloseConfirm, setShowCloseConfirm] = useState(false);
  const [showPdfModal, setShowPdfModal] = useState(false);

  const commentFileRef = useRef<HTMLInputElement>(null);
  const commentCameraRef = useRef<HTMLInputElement>(null);
  const beforeFileRef = useRef<HTMLInputElement>(null);
  const beforeCameraRef = useRef<HTMLInputElement>(null);
  const afterFileRef = useRef<HTMLInputElement>(null);
  const afterCameraRef = useRef<HTMLInputElement>(null);

  const [roles, setRoles] = useState<Role[]>([]);

  useEffect(() => {
    let active = true;
    fetchRoles()
      .then(data => {
        if (active && data) {
          setRoles(data);
        }
      })
      .catch(err => console.error('Failed to load roles in NCRDetail:', err));
    return () => { active = false; };
  }, []);

  // --- ISO RBAC (CRITICAL) ---
  const normalizedNcrStatus = String(formData.status || 'OPEN').trim().toUpperCase() === 'IN_PROGRESS'
    ? 'CORRECTED'
    : String(formData.status || 'OPEN').trim().toUpperCase();
  const isAdmin = String(user.role || '').toUpperCase() === 'ADMIN';
  const isManager = String(user.role || '').toUpperCase() === 'MANAGER';
  const isQA = String(user.role || '').toUpperCase() === 'QA' || String(user.role || '').toUpperCase() === 'QC_LEAD';
  const isOwner = ncr.createdBy === user.name;

  const isClosed = normalizedNcrStatus === 'CLOSED';
  const isVerified = normalizedNcrStatus === 'VERIFIED';
  const isLocked = isClosed;

  // Dynamic evaluation using role-permission matrix with static fallback and department restriction
  const isQAQCDept = isAdmin || (
    user.phong_ban && (
      user.phong_ban.toUpperCase().includes('QA') || 
      user.phong_ban.toUpperCase().includes('QC') || 
      user.phong_ban.toUpperCase().includes('CHẤT LƯỢNG') ||
      user.phong_ban.toUpperCase().includes('CHAT LUONG')
    )
  );

  const canApprove = !isClosed && (
    isAdmin || 
    (
      isQAQCDept && (
        hasPermission(user, roles, 'NCR_LIST', 'SIGN2') || 
        hasPermission(user, roles, 'NCR_LIST', 'SIGN1') ||
        (roles.length === 0 && (isAdmin || isManager || isQA))
      )
    )
  );

  const canModify = !isClosed && (
    isAdmin || 
    hasPermission(user, roles, 'NCR_LIST', 'EDIT') || 
    isOwner ||
    (roles.length === 0 && isAdmin)
  );

  useEffect(() => {
      fetchDefectLibrary().then(setLibrary);
  }, []);

  useEffect(() => {
      setNcr(initialNcr);
      setFormData(initialNcr);
  }, [initialNcr]);

  const handleRunAI = async () => {
      if (!formData.issueDescription || isLocked) return;
      setIsAiLoading(true);
      try {
          const result = await generateNCRSuggestions(formData.issueDescription, 'General');
          setFormData(prev => ({ ...prev, rootCause: result.rootCause, solution: result.solution }));
          setIsEditing(true);
      } catch (error) { alert("Lỗi khi gọi AI."); } finally { setIsAiLoading(false); }
  };

  const handleSaveChanges = async () => {
      if (isLocked) return;
      
      const targetId = formData.inspection_id || ncr.inspection_id;
      if (!targetId) {
          alert("Lỗi: Không tìm thấy liên kết tới Phiếu kiểm tra gốc.");
          return;
      }

      setIsSaving(true);
      setUploadProgress(0);
      try {
          const entityId = formData.id || 'new';
          
          interface UploadTask {
            url: string;
            role: string;
            path: 'BEFORE' | 'AFTER';
            originalIndex: number;
          }

          const tasks: UploadTask[] = [];
          (formData.imagesBefore || []).forEach((img, idx) => {
              if (img.startsWith('data:')) tasks.push({ url: img, role: 'BEFORE', path: 'BEFORE', originalIndex: idx });
          });
          (formData.imagesAfter || []).forEach((img, idx) => {
              if (img.startsWith('data:')) tasks.push({ url: img, role: 'AFTER', path: 'AFTER', originalIndex: idx });
          });

          const totalTasks = tasks.length;
          let completedCount = 0;

          // Function to update local formData state to reflect server URLs as they finish
          const updateStateWithUrl = (task: UploadTask, serverUrl: string) => {
              setFormData(prev => {
                  const next = { ...prev };
                  if (task.path === 'BEFORE') {
                      const nextImgs = [...(next.imagesBefore || [])];
                      nextImgs[task.originalIndex] = serverUrl;
                      next.imagesBefore = nextImgs;
                  } else {
                      const nextImgs = [...(next.imagesAfter || [])];
                      nextImgs[task.originalIndex] = serverUrl;
                      next.imagesAfter = nextImgs;
                  }
                  return next;
              });
          };

          const nextBefore = [...(formData.imagesBefore || [])];
          const nextAfter = [...(formData.imagesAfter || [])];

          if (totalTasks > 0) {
              await Promise.all(tasks.map(async (task) => {
                  const serverUrl = await uploadQMSImage(task.url, { entityId, type: 'NCR', role: task.role });
                  if (task.path === 'BEFORE') {
                      nextBefore[task.originalIndex] = serverUrl;
                  } else {
                      nextAfter[task.originalIndex] = serverUrl;
                  }
                  completedCount++;
                  setUploadProgress(Math.round((completedCount / totalTasks) * 100));
              }));
          }

          const oldStatus = String(ncr.status || 'OPEN').toUpperCase();
          let finalStatus = String(formData.status || 'OPEN').toUpperCase();
          if (finalStatus === 'IN_PROGRESS') finalStatus = 'CORRECTED';
          if (finalStatus !== 'CLOSED' && finalStatus !== 'VERIFIED') {
              if (nextAfter.length > 0) {
                  finalStatus = 'CORRECTED';
              } else if (formData.responsiblePerson?.trim()) {
                  finalStatus = 'ASSIGNED';
              } else {
                  finalStatus = 'OPEN';
              }
          }

          const dataToSave: NCR = {
              ...formData,
              imagesBefore: nextBefore,
              imagesAfter: nextAfter,
              status: finalStatus,
              inspection_id: targetId,
              createdBy: formData.createdBy || ncr.createdBy || user.name,
              updatedAt: new Date().toISOString()
          };

          const savedNcr = await saveNcrMapped(dataToSave);
          const mergedNcr = savedNcr && savedNcr.id ? { ...dataToSave, ...savedNcr } : dataToSave;

          if (finalStatus === 'CLOSED' && oldStatus !== 'CLOSED') {
              const allUsers = await fetchUsers();
              const creator = allUsers.find((u: any) => u.name === ncr.createdBy);
              if (creator && creator.id !== user.id) {
                await createNotification({
                  userId: creator.id,
                  type: 'NCR',
                  title: 'NCR đã đóng',
                  message: `NCR ${ncr.id} đã được đóng bởi ${user.name}`,
                  link: { view: 'NCR_LIST' as any, id: ncr.id }
                });
              }
          }
          setFormData(mergedNcr);
          setNcr(mergedNcr);
          setIsEditing(false);
          if (onUpdate) onUpdate();
          alert("Đã lưu thay đổi thành công.");
      } catch (error: any) { 
          console.error("Save Error:", error);
          alert("Lỗi khi tải ảnh hoặc lưu dữ liệu: " + (error?.message || "Thất bại")); 
      } finally {
          setIsSaving(false);
      }
  };

  const handleVerify = async () => {
      if (!formData.imagesAfter || formData.imagesAfter.length === 0) {
          alert("THẨM TRA BỊ CHẶN: Hồ sơ thiếu Hình ảnh minh chứng xử lý (Images After).");
          return;
      }
      const missingFields = [];
      if (!formData.rootCause?.trim()) missingFields.push("Nguyên nhân (Root Cause)");
      if (!formData.solution?.trim()) missingFields.push("Biện pháp (Action Plan)");
      if (!formData.responsiblePerson?.trim()) missingFields.push("Người phụ trách");
      if (missingFields.length > 0) {
          alert(`YÊU CẦU BỔ SUNG: ${missingFields.join(', ')}.`);
          return;
      }
      const targetId = formData.inspection_id || ncr.inspection_id;
      if (!targetId) {
          alert("Lỗi: Không tìm thấy liên kết tới Phiếu kiểm tra gốc.");
          return;
      }

      setIsSaving(true);
      try {
          const entityId = formData.id || 'new';
          const resolvedBefore = await Promise.all((formData.imagesBefore || []).map(async (img) => img.startsWith('data:') ? uploadQMSImage(img, { entityId, type: 'NCR', role: 'BEFORE' }) : img));
          const resolvedAfter = await Promise.all((formData.imagesAfter || []).map(async (img) => img.startsWith('data:') ? uploadQMSImage(img, { entityId, type: 'NCR', role: 'AFTER' }) : img));
          const curDbStatus = String(ncr.status || 'OPEN').trim().toUpperCase();
          if (curDbStatus === 'OPEN' || curDbStatus === 'ASSIGNED' || curDbStatus === 'PENDING') {
              await saveNcrMapped({
                  ...formData,
                  imagesBefore: resolvedBefore,
                  imagesAfter: resolvedAfter,
                  status: 'CORRECTED',
                  inspection_id: targetId,
                  createdBy: formData.createdBy || ncr.createdBy || user.name,
                  updatedAt: new Date().toISOString()
              });
          }
          const verifiedData: NCR = {
              ...formData,
              imagesBefore: resolvedBefore,
              imagesAfter: resolvedAfter,
              status: 'VERIFIED',
              inspection_id: targetId,
              createdBy: formData.createdBy || ncr.createdBy || user.name,
              updatedAt: new Date().toISOString()
          };
          const saved = await saveNcrMapped(verifiedData);
          const merged = saved && saved.id ? { ...verifiedData, ...saved } : verifiedData;
          setNcr(merged);
          setFormData(merged);
          setIsEditing(false);
          if (onUpdate) onUpdate();
          alert("Đã thẩm tra đạt (VERIFIED). Có thể tiến hành Đóng NCR.");
      } catch (error: any) {
          alert("Lỗi khi thẩm tra NCR: " + (error?.message || "Thất bại"));
      } finally {
          setIsSaving(false);
      }
  };

  const handleApprove = async () => {
      // ISO-VALIDATION: Hình ảnh xử lý là bắt buộc
      if (!formData.imagesAfter || formData.imagesAfter.length === 0) {
          alert("PHÊ DUYỆT BỊ CHẶN: Hồ sơ thiếu Hình ảnh minh chứng xử lý (Images After).");
          return;
      }

      // ISO-VALIDATION: Thông tin phân tích là bắt buộc
      const missingFields = [];
      if (!formData.rootCause?.trim()) missingFields.push("Nguyên nhân (Root Cause)");
      if (!formData.solution?.trim()) missingFields.push("Biện pháp (Action Plan)");
      if (!formData.responsiblePerson?.trim()) missingFields.push("Người phụ trách");

      if (missingFields.length > 0) {
          alert(`YÊU CẦU BỔ SUNG: ${missingFields.join(', ')}.`);
          return;
      }

      const targetId = formData.inspection_id || ncr.inspection_id;
      if (!targetId) {
          alert("Lỗi: Không tìm thấy liên kết tới Phiếu kiểm tra gốc.");
          return;
      }

      setShowCloseConfirm(true);
  };

  const confirmCloseNcr = async () => {
      const targetId = formData.inspection_id || ncr.inspection_id;
      if (!targetId) return;
      setShowCloseConfirm(false);
      
      setIsSaving(true);
      try {
          const entityId = formData.id || 'new';
          const resolvedBefore = await Promise.all((formData.imagesBefore || []).map(async (img) => img.startsWith('data:') ? uploadQMSImage(img, { entityId, type: 'NCR', role: 'BEFORE' }) : img));
          const resolvedAfter = await Promise.all((formData.imagesAfter || []).map(async (img) => img.startsWith('data:') ? uploadQMSImage(img, { entityId, type: 'NCR', role: 'AFTER' }) : img));
          const approvedData: NCR = { 
              ...formData, 
              imagesBefore: resolvedBefore,
              imagesAfter: resolvedAfter,
              status: 'CLOSED',
              inspection_id: targetId,
              createdBy: formData.createdBy || ncr.createdBy || user.name,
              closedBy: user.name,
              closedDate: new Date().toISOString()
          };
          
          const saved = await saveNcrMapped(approvedData);
          const merged = saved && saved.id ? { ...approvedData, ...saved } : approvedData;
          
          setNcr(merged);
          setFormData(merged);
          setIsEditing(false);
          if (onUpdate) onUpdate();
          alert("NCR đã được phê duyệt và đóng thành công.");
      } catch (error: any) { 
          console.error("Approve Error:", error);
          alert("Lỗi khi phê duyệt: " + (error?.message || "Database từ chối yêu cầu.")); 
      } finally { setIsSaving(false); }
  };

  const handleAddImage = async (e: React.ChangeEvent<HTMLInputElement>, type: 'BEFORE' | 'AFTER' | 'COMMENT') => {
      if (isLocked && type !== 'COMMENT') return;
      const files = e.target.files;
      if (!files || files.length === 0) return;
      
      try {
          const base64Images = await Promise.all(
              Array.from(files).map(async (file: File) => await uploadQMSImage(file, { entityId: "new", type: "COMMENT", role: "ATTACHMENT" }))
          );
          
          if (type === 'COMMENT') {
              setCommentAttachments(prev => [...prev, ...base64Images]);
          } else {
              setFormData(prev => {
                  const field = type === 'BEFORE' ? 'imagesBefore' : 'imagesAfter';
                  const newImages = [...(prev[field] as string[] || []), ...base64Images];
                  let newStatus = String(prev.status || 'OPEN').toUpperCase();
                  if (newStatus !== 'CLOSED' && newStatus !== 'VERIFIED' && type === 'AFTER') {
                      newStatus = newImages.length > 0 ? 'CORRECTED' : (prev.responsiblePerson?.trim() ? 'ASSIGNED' : 'OPEN');
                  }
                  return { ...prev, [field]: newImages, status: newStatus };
              });
              setIsEditing(true);
          }
      } catch (err) {
          console.error("ISO-NCR-LOCAL: Failed", err);
          alert("Lỗi xử lý ảnh.");
      } finally {
          e.target.value = '';
      }
  };

  const removeImage = (index: number, type: 'BEFORE' | 'AFTER') => {
      if (isLocked) return;
      setFormData(prev => {
          const field = type === 'BEFORE' ? 'imagesBefore' : 'imagesAfter';
          const newList = (prev[field] || []).filter((_, i) => i !== index);
          let newStatus = String(prev.status || 'OPEN').toUpperCase();
          if (newStatus !== 'CLOSED' && newStatus !== 'VERIFIED' && type === 'AFTER') {
              newStatus = newList.length > 0 ? 'CORRECTED' : (prev.responsiblePerson?.trim() ? 'ASSIGNED' : 'OPEN');
          }
          return { ...prev, [field]: newList, status: newStatus };
      });
      setIsEditing(true);
  };

  const handlePostComment = async () => {
      if (!newComment.trim() && commentAttachments.length === 0) return;
      const targetId = formData.inspection_id || ncr.inspection_id || '';
      setIsSubmitting(true);
      setUploadProgress(0);
      try {
          const entityId = formData.id || 'new';
          
          const processedAttachments: string[] = [];
          if (commentAttachments.length > 0) {
              await Promise.all(commentAttachments.map(async (img, idx) => {
                  if (img.startsWith('data:')) {
                      const url = await uploadQMSImage(img, { entityId, type: 'NCR', role: 'COMMENT' });
                      processedAttachments[idx] = url;
                  } else {
                      processedAttachments[idx] = img;
                  }
                  setUploadProgress(Math.round(((idx + 1) / commentAttachments.length) * 100));
              }));
          }

          const newCommentObj: NCRComment = {
              id: `cmt_${Date.now()}`,
              userId: user.id,
              userName: user.name,
              userAvatar: user.avatar,
              content: newComment,
              createdAt: new Date().toISOString(),
              attachments: processedAttachments.filter(Boolean)
          };
          const updatedComments = [...(formData.comments || []), newCommentObj];
          const updatedNcr = {
            ...formData,
            comments: updatedComments,
            inspection_id: targetId,
            createdBy: formData.createdBy || ncr.createdBy || user.name,
          };
          
          await saveNcrMapped(updatedNcr);
          
          // Notify participants
          const allUsers = await fetchUsers();
          const targets = [];
          // Notify creator if not commenter
          if (ncr.createdBy !== user.name) {
            const creator = allUsers.find((u: any) => u.name === ncr.createdBy);
            if (creator) targets.push(creator.id);
          }
          // Notify responsible person if not commenter
          if (ncr.responsiblePerson && ncr.responsiblePerson !== user.name) {
            const resp = allUsers.find((u: any) => u.name === ncr.responsiblePerson);
            if (resp) targets.push(resp.id);
          }

          for (const tId of [...new Set(targets)]) {
            await createNotification({
              userId: tId,
              type: 'COMMENT',
              title: 'Bình luận NCR mới',
              message: `${user.name} vừa bình luận trong NCR ${ncr.id}`,
              link: { view: 'NCR_LIST' as any, id: ncr.id }
            });
          }

          setFormData(updatedNcr);
          setNcr(updatedNcr);
          setNewComment('');
          setCommentAttachments([]);
      } catch (e) { 
          console.error("ISO-COMMENT: Error", e);
          alert("Lỗi khi gửi bình luận (Lỗi tải ảnh)."); 
      } finally { 
          setIsSubmitting(false); 
      }
  };

  const openGallery = (images: string[], index: number, context?: string) => {
      setLightboxState({ images, index, context });
  };

  const handleEditCommentImage = (index: number) => {
      setLightboxState({ images: commentAttachments, index, context: 'PENDING_COMMENT' });
  };

  const updateCommentImage = async (index: number, updatedImage: string) => {
    // Just store edited data URL locally for comment attachments
    setCommentAttachments(prev => {
        const next = [...prev];
        next[index] = updatedImage;
        return next;
    });
  };

  return (
    <div className="flex flex-col h-full bg-slate-50 dark:bg-slate-800/50 overflow-hidden relative" style={{ fontFamily: '"Times New Roman", Times, serif' }}>
      {(isAiLoading || isSaving || isSubmitting) && (
          <div className="absolute inset-0 z-[200] bg-slate-900/40 backdrop-blur-sm flex items-center justify-center p-6 text-center">
              <div className="bg-white dark:bg-slate-900 p-8 rounded-[2rem] shadow-2xl flex flex-col items-center gap-5 w-full max-w-sm border border-white/20 animate-in zoom-in duration-300">
                  <div className="relative flex items-center justify-center">
                      <Loader2 className="w-16 h-16 text-blue-600 dark:text-blue-400 animate-spin opacity-20" />
                      {(isSaving || isSubmitting) && (
                          <div className="absolute flex flex-col items-center justify-center">
                              <span className="text-xl font-black text-blue-600 dark:text-blue-400 font-mono tracking-tighter">{uploadProgress}%</span>
                          </div>
                      )}
                      {isAiLoading && <Loader2 className="absolute w-8 h-8 text-blue-600 dark:text-blue-400 animate-spin" />}
                  </div>
                  
                  <div className="w-full space-y-2">
                    <p className="text-[11px] font-black text-slate-700 dark:text-slate-300 uppercase tracking-widest">
                        {isAiLoading ? "AI đang phân tích dữ liệu..." : (isSaving || isSubmitting) ? "Đang tải dữ liệu & ảnh lên server..." : "Đang xử lý..."}
                    </p>
                    
                    {(isSaving || isSubmitting) && (
                        <div className="w-full h-1.5 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden border border-slate-200 dark:border-slate-700">
                            <div 
                                className="h-full bg-blue-600 transition-all duration-300 ease-out" 
                                style={{ width: `${uploadProgress}%` }}
                            />
                        </div>
                    )}
                  </div>
              </div>
          </div>
      )}
      {/* HEADER ACTION BAR */}
      <div className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-700 p-3 sticky top-0 z-30 shadow-sm shrink-0 flex items-center gap-3 w-full">
          <div className="flex items-center gap-2 shrink-0">
              <button onClick={onBack} className="min-w-[44px] min-h-[44px] lg:min-w-[38px] lg:min-h-[38px] flex items-center justify-center gap-1.5 text-slate-600 dark:text-slate-400 font-bold text-xs px-2 py-1.5 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors active:scale-95"><ArrowLeft className="w-4 h-4"/></button>
              <div className="flex flex-col">
                  <span className="text-[10px] font-black text-slate-400 dark:text-slate-500 uppercase tracking-widest leading-none">Báo cáo lỗi NCR</span>
                  <span className="text-[11px] font-black text-slate-800 dark:text-slate-200 uppercase font-mono">#{ncr.id.split('-').pop()}</span>
              </div>
          </div>
          <div className="flex-1 min-w-0 flex items-center justify-end gap-2 overflow-x-auto no-scrollbar">
              <button
                type="button"
                onClick={() => setShowPdfModal(true)}
                className="shrink-0 flex items-center justify-center min-w-[44px] min-h-[44px] lg:min-w-0 lg:min-h-[38px] md:w-auto md:px-3 lg:px-4 py-2 bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 rounded-xl text-[10px] font-black uppercase border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 transition-all active:scale-95 shadow-sm"
                title="Xuất PDF báo cáo NCR"
                aria-label="Xuất PDF"
              >
                  <Download className="w-4 h-4" />
                  <span className="hidden md:inline ml-2">Xuất PDF</span>
              </button>
              <button 
                onClick={() => onViewInspection(ncr.inspection_id || '')}
                className="shrink-0 flex items-center justify-center min-w-[44px] min-h-[44px] lg:min-w-0 lg:min-h-[38px] md:w-auto md:px-3 lg:px-4 py-2 bg-indigo-50 text-indigo-600 rounded-xl text-[10px] font-black uppercase border border-indigo-100 hover:bg-indigo-600 hover:text-white transition-all active:scale-95 shadow-sm"
                title="Xem phiếu QC gốc"
              >
                  <FileText className="w-4 h-4" />
                  <span className="hidden md:inline ml-2">Phiếu QC</span>
              </button>

              {canApprove && !isVerified && (
                  <button 
                    onClick={handleVerify} 
                    disabled={isSaving} 
                    className="shrink-0 flex items-center justify-center min-w-[44px] min-h-[44px] lg:min-w-0 lg:min-h-[38px] md:w-auto md:px-3 lg:px-4 py-2 bg-cyan-600 text-white rounded-xl text-[10px] font-black uppercase shadow-lg active:scale-95 hover:bg-cyan-700 transition-all"
                    title="Thẩm tra đạt (VERIFIED)"
                  >
                      {isSaving ? <Loader2 className="w-4 h-4 animate-spin"/> : <ShieldCheck className="w-4 h-4" />} 
                      <span className="hidden md:inline ml-2">Thẩm tra</span>
                  </button>
              )}
              {canApprove && isVerified && (
                  <button 
                    onClick={handleApprove} 
                    disabled={isSaving} 
                    className="shrink-0 flex items-center justify-center min-w-[44px] min-h-[44px] lg:min-w-0 lg:min-h-[38px] md:w-auto md:px-3 lg:px-4 py-2 bg-emerald-600 text-white rounded-xl text-[10px] font-black uppercase shadow-lg shadow-emerald-900/10 active:scale-95 hover:bg-emerald-700 transition-all"
                    title="Phê duyệt & Đóng NCR"
                  >
                      {isSaving ? <Loader2 className="w-4 h-4 animate-spin"/> : <ShieldCheck className="w-4 h-4" />} 
                      <span className="hidden md:inline ml-2">Đóng NCR</span>
                  </button>
              )}
              {isEditing ? (
                  <>
                    <button onClick={() => { setFormData(ncr); setIsEditing(false); }} className="shrink-0 min-h-[44px] lg:min-h-[38px] px-3.5 py-2 text-slate-500 dark:text-slate-400 font-bold text-xs lg:text-[10px] hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl">Hủy</button>
                    <button onClick={handleSaveChanges} disabled={isSaving} className="shrink-0 flex items-center justify-center min-w-[44px] min-h-[44px] lg:min-w-0 lg:min-h-[38px] md:w-auto md:px-3 lg:px-4 py-2 bg-blue-600 text-white rounded-xl text-[10px] font-black uppercase shadow-lg shadow-blue-900/10 active:scale-95 transition-all" title="Lưu cập nhật">
                        {isSaving ? <Loader2 className="w-4 h-4 animate-spin"/> : <Save className="w-4 h-4"/>}
                        <span className="hidden md:inline ml-2">Lưu</span>
                    </button>
                  </>
              ) : (
                  canModify && <button onClick={() => setIsEditing(true)} className="shrink-0 flex items-center justify-center min-w-[44px] min-h-[44px] lg:min-w-0 lg:min-h-[38px] md:w-auto md:px-3 lg:px-4 py-2 bg-slate-900 text-white rounded-xl text-[10px] font-black uppercase shadow-lg active:scale-95 transition-all" title="Sửa hồ sơ">
                      <Edit3 className="w-4 h-4"/>
                      <span className="hidden md:inline ml-2">Sửa</span>
                  </button>
              )}
          </div>
      </div>

      <div className="flex-1 overflow-y-auto p-4 space-y-4 no-scrollbar pb-24">
        <div className="max-w-5xl mx-auto space-y-4">
            
            {/* STATUS & ISSUE DESCRIPTION CARD */}
            <div className={`rounded-[2rem] p-6 border shadow-sm relative overflow-hidden transition-all duration-500 ${formData.status === 'CLOSED' ? 'bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 shadow-xl shadow-slate-900/5'}`}>
                {formData.status === 'CLOSED' && (
                    <div className="absolute -right-6 -top-6 p-10 opacity-10 pointer-events-none rotate-12">
                        <CheckCircle2 className="w-32 h-32 text-green-600 dark:text-green-500" />
                    </div>
                )}
                
                <div className="space-y-4 relative z-10">
                    <div className="flex flex-wrap items-center gap-2">
                        {isEditing ? (
                            <div className="w-40">
                                <Combobox
                                    value={formData.severity || 'MINOR'}
                                    onChange={val => setFormData({...formData, severity: (val || 'MINOR') as any})}
                                    allowClear={false}
                                    ariaLabel="Mức độ NCR"
                                    options={[
                                        { value: 'MINOR', label: 'MINOR' },
                                        { value: 'MAJOR', label: 'MAJOR' },
                                        { value: 'CRITICAL', label: 'CRITICAL' },
                                    ]}
                                />
                            </div>
                        ) : (
                            <span className={`px-3 py-1 rounded-lg text-[9px] font-black uppercase border tracking-widest shadow-sm ${formData.severity === 'CRITICAL' ? 'bg-red-600 text-white border-red-700' : formData.severity === 'MAJOR' ? 'bg-orange-50 text-orange-700 border-orange-200' : 'bg-blue-50 dark:bg-slate-800/80 text-blue-700 border-blue-100 dark:border-slate-700'}`}>{formData.severity}</span>
                        )}
                        
                        <span className={`border px-3 py-1 rounded-lg text-[9px] font-black uppercase tracking-[0.2em] shadow-sm ${formData.status === 'CLOSED' ? 'bg-green-600 text-white border-green-600' : 'bg-blue-600 text-white border-blue-600'}`}>{formData.status}</span>
                    </div>
                    
                    <div>
                        {isEditing ? (
                            <textarea value={formData.issueDescription} onChange={e => setFormData({...formData, issueDescription: e.target.value})} className="w-full text-base font-black text-slate-800 dark:text-slate-200 bg-slate-50 dark:bg-slate-800/50 border-2 border-blue-500 outline-none resize-none p-4 rounded-2xl shadow-inner transition-all uppercase" rows={2} />
                        ) : (
                            <h1 className="text-xl font-black text-slate-900 dark:text-slate-100 uppercase leading-tight tracking-tight">{formData.issueDescription}</h1>
                        )}
                    </div>

                    <div className="grid grid-cols-2 md:grid-cols-4 gap-4 pt-2">
                        <div><p className="text-[8px] font-black text-slate-400 dark:text-slate-500 uppercase tracking-widest mb-1">Người phụ trách</p><p className="text-[11px] font-black text-slate-800 dark:text-slate-200 uppercase">{formData.responsiblePerson || '---'}</p></div>
                        <div><p className="text-[8px] font-black text-slate-400 dark:text-slate-500 uppercase tracking-widest mb-1">Hạn xử lý (Deadline)</p><p className={`text-[11px] font-black font-mono ${formData.deadline && new Date(formData.deadline) < new Date() && !isClosed ? 'text-red-600 dark:text-red-400' : 'text-slate-800 dark:text-slate-200'}`}>{formData.deadline || 'ASAP'}</p></div>
                        <div><p className="text-[8px] font-black text-slate-400 dark:text-slate-500 uppercase tracking-widest mb-1">Người báo cáo</p><p className="text-[11px] font-black text-slate-800 dark:text-slate-200 uppercase">{formData.createdBy}</p></div>
                        <div><p className="text-[8px] font-black text-slate-400 dark:text-slate-500 uppercase tracking-widest mb-1">Ngày ghi nhận</p><p className="text-[11px] font-black text-slate-800 dark:text-slate-200 font-mono">{new Date(formData.createdDate).toLocaleDateString('vi-VN')}</p></div>
                    </div>

                    {isClosed && (
                        <div className="mt-4 pt-4 border-t border-green-200 dark:border-green-800 flex gap-6">
                            <div><p className="text-[8px] font-black text-green-600 dark:text-green-500 uppercase tracking-widest mb-1">Người phê duyệt đóng</p><p className="text-[11px] font-black text-green-800 uppercase">{formData.closedBy}</p></div>
                            <div><p className="text-[8px] font-black text-green-600 dark:text-green-500 uppercase tracking-widest mb-1">Thời gian đóng</p><p className="text-[11px] font-black text-green-800 font-mono">{new Date(formData.closedDate!).toLocaleString('vi-VN')}</p></div>
                        </div>
                    )}
                </div>
            </div>

            {/* TECHNICAL ANALYSIS SECTION */}
            <div className="bg-white dark:bg-slate-900 rounded-[2rem] border border-slate-200 dark:border-slate-700 shadow-sm overflow-hidden flex flex-col">
                <div className="p-4 border-b border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 bg-slate-50 dark:bg-slate-800/50">
                    <div className="flex items-center gap-2"><BrainCircuit className="w-5 h-5 text-purple-600" /><h3 className="text-xs font-black text-slate-800 dark:text-slate-200 uppercase tracking-widest">Phân tích Kỹ thuật & Hành động</h3></div>
                    {isEditing && (
                        <button onClick={handleRunAI} disabled={isAiLoading || !formData.issueDescription} className="min-h-[44px] lg:min-h-[36px] bg-slate-900 text-white px-3.5 py-2 rounded-xl text-[10px] font-black uppercase flex items-center gap-2 shadow-lg active:scale-95 disabled:opacity-30 transition-all">
                            {isAiLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin"/> : <Sparkles className="w-3.5 h-3.5 text-purple-400" />} 
                            AI PHÂN TÍCH FISHBONE
                        </button>
                    )}
                </div>
                <div className="p-6 space-y-6">
                    <div className="space-y-2">
                        <label className="text-[9px] font-black text-slate-400 dark:text-slate-500 uppercase tracking-[0.2em] ml-2 flex items-center gap-1.5"><AlertTriangle className="w-3.5 h-3.5 text-red-500 dark:text-red-400" /> Root Cause (Nguyên nhân gốc rễ)</label>
                        {isEditing ? (
                            <textarea value={formData.rootCause} onChange={e => setFormData({...formData, rootCause: e.target.value})} className="w-full p-4 bg-slate-50 dark:bg-slate-800/50 rounded-2xl border-2 border-slate-100 dark:border-slate-800 text-[12px] font-medium outline-none focus:border-blue-200 dark:border-slate-700 transition-all" rows={2} />
                        ) : (
                            <div className="p-4 bg-slate-50 dark:bg-slate-800/50 rounded-2xl text-[12px] font-bold text-slate-700 dark:text-slate-300 italic leading-relaxed border border-slate-100 dark:border-slate-800 shadow-inner">
                                {formData.rootCause || 'Đang chờ phân tích kỹ thuật...'}
                            </div>
                        )}
                    </div>
                    <div className="space-y-2">
                        <label className="text-[9px] font-black text-slate-400 dark:text-slate-500 uppercase tracking-[0.2em] ml-2 flex items-center gap-1.5"><CheckCircle2 className="w-3.5 h-3.5 text-green-500 dark:text-green-400" /> Action Plan (Biện pháp xử lý)</label>
                        {isEditing ? (
                            <textarea value={formData.solution} onChange={e => setFormData({...formData, solution: e.target.value})} className="w-full p-4 bg-blue-50 dark:bg-slate-800/30 rounded-2xl border-2 border-blue-50 text-[12px] font-black outline-none focus:border-blue-200 dark:border-slate-700 text-blue-900 transition-all" rows={2} />
                        ) : (
                            <div className="p-4 bg-blue-50 dark:bg-slate-800/30 rounded-2xl border border-blue-100 dark:border-slate-700 text-[12px] font-black text-blue-900 leading-relaxed shadow-inner">
                                {formData.solution || 'Chưa cập nhật biện pháp khắc phục.'}
                            </div>
                        )}
                    </div>
                </div>
            </div>

            {/* VISUAL EVIDENCE GRID */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div className="bg-white dark:bg-slate-900 rounded-[2rem] border border-slate-200 dark:border-slate-700 shadow-sm overflow-hidden flex flex-col">
                    <div className="p-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between bg-red-50 dark:bg-red-900/20">
                        <label className="text-[10px] font-black text-red-600 dark:text-red-400 uppercase tracking-widest flex items-center gap-2">
                            <AlertOctagon className="w-4 h-4"/> HIỆN TRẠNG LỖI (BEFORE)
                        </label>
                        {isEditing && !isLocked && (
                            <div className="flex gap-2">
                                <button onClick={() => beforeCameraRef.current?.click()} className="min-w-[44px] min-h-[44px] lg:min-w-[38px] lg:min-h-[38px] p-2 bg-white dark:bg-slate-900 text-red-600 dark:text-red-400 rounded-xl border border-red-100 shadow-sm active:scale-90 transition-all flex items-center justify-center"><Camera className="w-4 h-4"/></button>
                                <button onClick={() => beforeFileRef.current?.click()} className="min-w-[44px] min-h-[44px] lg:min-w-[38px] lg:min-h-[38px] p-2 bg-white dark:bg-slate-900 text-red-600 dark:text-red-400 rounded-xl border border-red-100 shadow-sm active:scale-90 transition-all flex items-center justify-center"><Plus className="w-4 h-4"/></button>
                            </div>
                        )}
                    </div>
                    <div className="p-5 grid grid-cols-2 gap-3">
                        {formData.imagesBefore?.map((img, idx) => (
                            <div key={idx} className="aspect-square rounded-2xl overflow-hidden border border-slate-100 dark:border-slate-800 relative group cursor-zoom-in shadow-sm hover:border-red-400 transition-all" onClick={() => openGallery(formData.imagesBefore!, idx)}>
                                <img src={getProxyImageUrl(img)} className="w-full h-full object-cover" referrerPolicy="no-referrer" />
                                {isEditing && !isLocked && <button onClick={(e) => { e.stopPropagation(); removeImage(idx, 'BEFORE'); }} className="absolute top-1.5 right-1.5 z-10 min-w-[44px] min-h-[44px] lg:min-w-[32px] lg:min-h-[32px] bg-red-600 text-white p-1.5 rounded-full shadow-xl flex items-center justify-center"><X className="w-4 h-4"/></button>}
                                <div className="absolute inset-0 bg-black/10 lg:opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center"><Maximize2 className="text-white w-6 h-6" /></div>
                            </div>
                        ))}
                    </div>
                </div>

                <div className="bg-white dark:bg-slate-900 rounded-[2rem] border border-slate-200 dark:border-slate-700 shadow-sm overflow-hidden flex flex-col">
                    <div className="p-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between bg-green-50 dark:bg-green-900/20">
                        <label className="text-[10px] font-black text-green-600 dark:text-green-500 uppercase tracking-widest flex items-center gap-2">
                            <CheckCircle2 className="w-4 h-4"/> MINH CHỨNG XỬ LÝ (AFTER)
                        </label>
                        {!isLocked && (
                            <div className="flex gap-2">
                                <button onClick={() => afterCameraRef.current?.click()} className="min-w-[44px] min-h-[44px] lg:min-w-[38px] lg:min-h-[38px] p-2 bg-white dark:bg-slate-900 text-green-600 dark:text-green-500 rounded-xl border border-green-100 shadow-sm active:scale-90 transition-all flex items-center justify-center" type="button"><Camera className="w-4 h-4"/></button>
                                <button onClick={() => afterFileRef.current?.click()} className="min-w-[44px] min-h-[44px] lg:min-w-[38px] lg:min-h-[38px] p-2 bg-white dark:bg-slate-900 text-green-600 dark:text-green-500 rounded-xl border border-green-100 shadow-sm active:scale-90 transition-all flex items-center justify-center" type="button"><ImageIcon className="w-5 h-5"/></button>
                            </div>
                        )}
                    </div>
                    <div className="p-5 grid grid-cols-2 gap-3">
                        {formData.imagesAfter?.map((img, idx) => (
                            <div key={idx} className="aspect-square rounded-2xl overflow-hidden border border-slate-100 dark:border-slate-800 relative group cursor-zoom-in shadow-sm hover:border-green-400 transition-all" onClick={() => openGallery(formData.imagesAfter!, idx)}>
                                <img src={getProxyImageUrl(img)} className="w-full h-full object-cover" referrerPolicy="no-referrer" />
                                {!isLocked && <button onClick={(e) => { e.stopPropagation(); removeImage(idx, 'AFTER'); }} className="absolute top-1.5 right-1.5 z-10 min-w-[44px] min-h-[44px] lg:min-w-[32px] lg:min-h-[32px] bg-red-600 text-white p-1.5 rounded-full shadow-xl flex items-center justify-center"><X className="w-4 h-4"/></button>}
                                <div className="absolute inset-0 bg-black/10 lg:opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center"><Maximize2 className="text-white w-6 h-6" /></div>
                            </div>
                        ))}
                    </div>
                </div>
            </div>

            {/* DISCUSSION SECTION */}
            <div className="bg-white dark:bg-slate-900 rounded-[2.5rem] border border-slate-200 dark:border-slate-700 shadow-sm overflow-hidden flex flex-col mb-10">
                <div className="p-4 border-b border-slate-100 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 flex items-center gap-2">
                    <MessageSquare className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                    <h3 className="text-xs font-black text-slate-800 dark:text-slate-200 uppercase tracking-widest">Nhật ký xử lý & Thảo luận</h3>
                </div>
                <div className="p-6 space-y-6 max-h-[500px] overflow-y-auto no-scrollbar">
                    {formData.comments?.map((comment) => (
                        <div key={comment.id} className="flex gap-4 animate-in slide-in-from-left-2 duration-300">
                            <img src={comment.userAvatar ? getProxyImageUrl(comment.userAvatar) : `https://ui-avatars.com/api/?name=${encodeURIComponent(comment.userName)}`} className="w-10 h-10 rounded-xl border border-slate-200 dark:border-slate-700 shrink-0 shadow-sm" alt="" referrerPolicy="no-referrer" />
                            <div className="flex-1 space-y-2">
                                <div className="flex justify-between items-center px-1">
                                    <span className="font-black text-slate-800 dark:text-slate-200 text-[11px] uppercase tracking-tight">{comment.userName}</span>
                                    <span className="text-[9px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest">{new Date(comment.createdAt).toLocaleString('vi-VN')}</span>
                                </div>
                                <div className="bg-slate-50 dark:bg-slate-800/50 p-4 rounded-[1.5rem] rounded-tl-none border border-slate-100 dark:border-slate-800 text-[12px] text-slate-700 dark:text-slate-300 font-medium whitespace-pre-wrap leading-relaxed shadow-sm">{comment.content}</div>
                                {comment.attachments && comment.attachments.length > 0 && (
                                    <div className="flex gap-3 flex-wrap pt-2">
                                        {comment.attachments.map((att, idx) => (
                                            <img key={idx} src={getProxyImageUrl(att)} onClick={() => openGallery(comment.attachments!, idx)} className="w-20 h-20 object-cover rounded-2xl border border-slate-200 dark:border-slate-700 shadow-sm cursor-zoom-in transition-all hover:scale-110 shrink-0" referrerPolicy="no-referrer" />
                                        ))}
                                    </div>
                                )}
                            </div>
                        </div>
                    ))}
                </div>

                {!isLocked && (
                    <div className="p-4 bg-slate-50 dark:bg-slate-800/50 border-t border-slate-100 dark:border-slate-800 space-y-4">
                        {commentAttachments.length > 0 && (
                            <div className="flex gap-3 overflow-x-auto no-scrollbar py-1">
                                {commentAttachments.map((img, idx) => (
                                    <div key={idx} className="relative w-20 h-20 shrink-0 group">
                                        <img src={getProxyImageUrl(img)} className="w-full h-full object-cover rounded-2xl border-2 border-blue-200 dark:border-slate-700 shadow-lg cursor-pointer" onClick={() => handleEditCommentImage(idx)} referrerPolicy="no-referrer" />
                                        <button onClick={() => setCommentAttachments(prev => prev.filter((_, i) => i !== idx))} className="absolute -top-2 -right-2 min-w-[36px] min-h-[36px] bg-red-600 text-white p-1 rounded-full shadow-xl active:scale-90 transition-all flex items-center justify-center"><X className="w-4 h-4"/></button>
                                    </div>
                                ))}
                            </div>
                        )}
                        <div className="flex gap-3 items-end">
                            <div className="flex-1 relative">
                                <textarea 
                                    value={newComment} 
                                    onChange={(e) => setNewComment(e.target.value)} 
                                    onPaste={(e) => {
                                        const items = e.clipboardData.items;
                                        for (let i = 0; i < items.length; i++) {
                                            if (items[i] && items[i].type && items[i].type.indexOf("image") !== -1) {
                                                const file = items[i].getAsFile();
                                                if (file) {
                                                    e.preventDefault();
                                                    const event = { target: { files: [file] } } as unknown as React.ChangeEvent<HTMLInputElement>;
                                                    handleAddImage(event, 'COMMENT');
                                                }
                                            }
                                        }
                                    }}
                                    placeholder="Nhập ý kiến phản hồi hoặc tiến độ xử lý..." 
                                    className="w-full pl-5 pr-28 py-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-[2rem] text-[12px] font-bold focus:ring-4 focus:ring-blue-100 outline-none resize-none min-h-[70px] shadow-inner transition-all" 
                                />
                                <div className="absolute right-2.5 bottom-2.5 flex items-center gap-1.5">
                                    <button onClick={() => commentCameraRef.current?.click()} className="min-w-[44px] min-h-[44px] p-2.5 text-slate-400 dark:text-slate-500 hover:text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:bg-slate-800/80 rounded-xl transition-all border border-transparent hover:border-blue-100 dark:border-slate-700 active:scale-90 flex items-center justify-center" title="Chụp ảnh"><Camera className="w-5 h-5"/></button>
                                    <button onClick={() => commentFileRef.current?.click()} className="min-w-[44px] min-h-[44px] p-2.5 text-slate-400 dark:text-slate-500 hover:text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:bg-slate-800/80 rounded-xl transition-all border border-transparent hover:border-blue-100 dark:border-slate-700 active:scale-90 flex items-center justify-center" title="Chọn ảnh"><ImageIcon className="w-5 h-5"/></button>
                                </div>
                            </div>
                            <button onClick={handlePostComment} disabled={isSubmitting || (!newComment.trim() && commentAttachments.length === 0)} className="w-14 h-14 bg-blue-600 text-white rounded-[1.5rem] shadow-xl shadow-blue-500/30 flex items-center justify-center active:scale-95 disabled:opacity-30 transition-all shrink-0 hover:bg-blue-700"><Send className="w-6 h-6" /></button>
                        </div>
                    </div>
                )}
            </div>
        </div>
      </div>

      {lightboxState && (
          <ImageEditorModal 
              images={lightboxState.images} 
              initialIndex={lightboxState.index} 
              onClose={() => setLightboxState(null)} 
              onSave={lightboxState.context === 'PENDING_COMMENT' ? (idx, updated) => updateCommentImage(idx, updated) : undefined}
              readOnly={lightboxState.context !== 'PENDING_COMMENT'} 
          />
      )}
      <input type="file" ref={commentFileRef} className="hidden" multiple accept="image/*" onChange={(e) => handleAddImage(e, 'COMMENT')} />
      <input type="file" ref={commentCameraRef} className="hidden" capture="environment" accept="image/*" onChange={(e) => handleAddImage(e, 'COMMENT')} />
      <input type="file" ref={beforeFileRef} className="hidden" multiple accept="image/*" onChange={(e) => handleAddImage(e, 'BEFORE')} />
      <input type="file" ref={beforeCameraRef} className="hidden" capture="environment" accept="image/*" onChange={(e) => handleAddImage(e, 'BEFORE')} />
      <input type="file" ref={afterFileRef} className="hidden" multiple accept="image/*" onChange={(e) => handleAddImage(e, 'AFTER')} />
      <input type="file" ref={afterCameraRef} className="hidden" capture="environment" accept="image/*" onChange={(e) => handleAddImage(e, 'AFTER')} />

      <ConfirmDialog
        open={showCloseConfirm}
        variant="warning"
        title="Phê duyệt và đóng NCR?"
        message="Xác nhận phê duyệt và đóng báo cáo NCR này? Hồ sơ sẽ bị khóa vĩnh viễn theo chuẩn ISO."
        confirmLabel="Đóng NCR"
        onConfirm={confirmCloseNcr}
        onCancel={() => setShowCloseConfirm(false)}
      />
      <PdfExportModal
        open={showPdfModal}
        onClose={() => setShowPdfModal(false)}
        mode="ncr"
        ncr={formData}
        user={user}
      />
    </div>
  );
};
