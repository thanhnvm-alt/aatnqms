
import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { getProxyImageUrl } from '../src/utils';
import { fetchDefectLibrary, uploadQMSImage } from '../services/apiService';
import { DefectLibraryItem } from '../types';
import { 
  X, ChevronLeft, ChevronRight, PenTool, Undo2, 
  Check, ZoomIn, ZoomOut, Download, Loader2, 
  Move, AlertCircle, Maximize2, RotateCw, 
  RotateCcw, Sliders, Trash2, Type,
  Search, MessageSquare, History, Palette, Layers
} from 'lucide-react';
import { ConfirmDialog } from '../src/components/qms';

interface ImageEditorModalProps {
  images: string[];
  initialIndex: number;
  onSave?: (index: number, updatedImage: string) => void;
  onClose: () => void;
  readOnly?: boolean;
}

export const ImageEditorModal: React.FC<ImageEditorModalProps> = ({ 
  images, 
  initialIndex, 
  onSave, 
  onClose, 
  readOnly = false 
}) => {
  const [currentIndex, setCurrentIndex] = useState(initialIndex);
  const [rotation, setRotation] = useState<number>(0); // 0, 90, 180, 270 degrees
  const rotationRef = useRef<number>(0);
  rotationRef.current = rotation;

  const [isEditing, setIsEditing] = useState(false);
  const [mode, setMode] = useState<'draw' | 'text' | 'pan'>('draw');
  
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isPanning, setIsPanning] = useState(false);
  const [initialDistance, setInitialDistance] = useState<number | null>(null);
  const [showCloseConfirm, setShowCloseConfirm] = useState(false);
  const [initialZoom, setInitialZoom] = useState<number>(1);
  const startPan = useRef({ x: 0, y: 0 });
  const pointerDownPos = useRef({ x: 0, y: 0 });
  const didPanDrag = useRef(false);
  
  // Edit Mode State
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const canvasContainerRef = useRef<HTMLDivElement>(null);
  const [isDrawing, setIsDrawing] = useState(false);
  const [color, setColor] = useState('#ef4444'); 
  const [brushSize, setBrushSize] = useState(5);
  const [history, setHistory] = useState<string[]>([]);
  const lastTap = useRef<number>(0);
  const [isDirty, setIsDirty] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [activeText, setActiveText] = useState<{ x: number, y: number, logicX: number, logicY: number, value: string } | null>(null);
  const [showQuickLibrary, setShowQuickLibrary] = useState(false);
  const [quickTextSearchInput, setQuickTextSearchInput] = useState('');
  const [quickTextSearch, setQuickTextSearch] = useState('');

  const handleCommitQuickSearch = () => {
    setQuickTextSearch(quickTextSearchInput);
  };

  const handleQuickSearchKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
        handleCommitQuickSearch();
    }
  };
  const [defectLibrary, setDefectLibrary] = useState<DefectLibraryItem[]>([]);
  
  useEffect(() => {
    const loadLibrary = async () => {
      try {
          const data = await fetchDefectLibrary();
          setDefectLibrary(data || []);
      } catch (err) {
          console.error("Failed to load defect library for editor:", err);
      }
    };
    loadLibrary();
  }, []);

  const quickTexts = useMemo(() => {
    let list: string[] = [];
    if (defectLibrary.length > 0) {
      list = defectLibrary.map(item => `${item.name}${item.code ? ` - ${item.code}` : ''}`.toUpperCase());
    } else {
      list = [
        "LỖI BỀ MẶT - SURFACE DEFECT",
        "KÍCH THƯỚC SAI - WRONG DIMENSION",
        "THIẾU CHI TIẾT - MISSING PARTS",
        "MÓP MÉO - DEFORMATION",
        "SAI MÀU SẮC - COLOR MISMATCH",
        "CẦN SỬA CHỮA - REPAIR NEEDED",
        "ĐÃ KIỂM TRA - CHECKED",
        "KHÔNG ĐẠT - NG"
      ];
    }
    return Array.from(new Set(list));
  }, [defectLibrary]);
  
  // Loading & Error State
  const [isLoadingImage, setIsLoadingImage] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  // --- VIEW MODE LOGIC ---

  const getDistance = (touches: React.TouchList) => {
    if (touches.length < 2) return 0;
    return Math.sqrt(
      Math.pow(touches[0].clientX - touches[1].clientX, 2) +
      Math.pow(touches[0].clientY - touches[1].clientY, 2)
    );
  };

  const handleWheel = useCallback((e: React.WheelEvent) => {
    if (loadError) return;
    if (Math.abs(e.deltaY) < 1 && Math.abs(e.deltaX) < 1) return;
    const factor = e.deltaY < 0 ? 1.15 : 0.87;
    setZoom((prev) => {
      const next = Math.min(8, Math.max(1, Number((prev * factor).toFixed(2))));
      if (next <= 1.02) {
        setPan({ x: 0, y: 0 });
        return 1;
      }
      return next;
    });
  }, [loadError]);

  const adjustZoomBy = useCallback((delta: number) => {
    setZoom((prev) => {
      const next = Math.min(8, Math.max(1, Number((prev + delta).toFixed(2))));
      if (next <= 1.02) {
        setPan({ x: 0, y: 0 });
        return 1;
      }
      return next;
    });
  }, []);

  const resetZoomPan = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const handlePointerDown = (e: React.MouseEvent | React.TouchEvent) => {
    if ('touches' in e && e.touches.length === 2) {
        setIsPanning(false);
        didPanDrag.current = true;
        setInitialDistance(getDistance(e.touches));
        setInitialZoom(zoom);
        return;
    }

    const clientX = 'touches' in e ? e.touches[0].clientX : (e as React.MouseEvent).clientX;
    const clientY = 'touches' in e ? e.touches[0].clientY : (e as React.MouseEvent).clientY;
    pointerDownPos.current = { x: clientX, y: clientY };
    didPanDrag.current = false;

    if (isEditing) {
        if (isLoadingImage || loadError) return;
        
        if (mode === 'pan') {
          setIsPanning(true);
          startPan.current = { x: clientX - pan.x, y: clientY - pan.y };
          return;
        }

        if (mode === 'text') {
            handleTextClick(e);
        } else {
            startDrawing(e);
        }
    } else if (zoom > 1) {
        setIsPanning(true);
        startPan.current = { x: clientX - pan.x, y: clientY - pan.y };
    }
  };

  const handlePointerMove = (e: React.MouseEvent | React.TouchEvent) => {
    if ('touches' in e && e.touches.length === 2 && initialDistance !== null) {
        const dist = getDistance(e.touches);
        if (dist > 0) {
            const scale = dist / initialDistance;
            const newZoom = Math.min(8, Math.max(1, Number((initialZoom * scale).toFixed(2))));
            setZoom(newZoom);
            if (newZoom <= 1.02) setPan({ x: 0, y: 0 });
        }
        return;
    }

    const clientX = 'touches' in e ? e.touches[0].clientX : (e as React.MouseEvent).clientX;
    const clientY = 'touches' in e ? e.touches[0].clientY : (e as React.MouseEvent).clientY;
    if (
      Math.abs(clientX - pointerDownPos.current.x) > 5 ||
      Math.abs(clientY - pointerDownPos.current.y) > 5
    ) {
      didPanDrag.current = true;
    }

    if (isEditing) {
        if (isLoadingImage || loadError) return;

        if (isPanning && zoom > 1) {
            setPan({
                x: clientX - startPan.current.x,
                y: clientY - startPan.current.y
            });
            return;
        }

        if (mode === 'text') return;
        draw(e);
    } else if (isPanning && zoom > 1) {
        setPan({
            x: clientX - startPan.current.x,
            y: clientY - startPan.current.y
        });
    }
  };

  const handlePointerUp = () => {
    setInitialDistance(null);
    
    // Double tap / double click on canvas/image to toggle zoom (only when not dragging)
    if (!didPanDrag.current && !isEditing && !loadError) {
      const now = Date.now();
      if (now - lastTap.current < 300) {
        if (zoom > 1.05) {
          setZoom(1);
          setPan({ x: 0, y: 0 });
        } else {
          setZoom(2.2);
        }
        lastTap.current = 0;
      } else {
        lastTap.current = now;
      }
    }

    if (isEditing) {
        if (isPanning) setIsPanning(false);
        else if (mode === 'draw') stopDrawing();
    } else {
        setIsPanning(false);
    }
  };

  const initCanvas = useCallback(() => {
    if (isEditing && canvasRef.current) {
      setLoadError(null);
      setIsLoadingImage(true);

      const canvas = canvasRef.current;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      
      if (!ctx) {
          setLoadError("Không thể khởi tạo bộ xử lý hình ảnh.");
          setIsLoadingImage(false);
          return;
      }

      const img = new Image();
      img.crossOrigin = "anonymous"; 
      
      img.onload = () => {
        try {
            const canvas = canvasRef.current;
            if (!canvas) return;
            
            const dpr = window.devicePixelRatio || 1;
            const currentRotation = rotationRef.current;
            
            // Swap dimensions if rotation is 90 or 270
            const isRotated90or270 = currentRotation === 90 || currentRotation === 270;
            const targetWidth = isRotated90or270 ? img.height : img.width;
            const targetHeight = isRotated90or270 ? img.width : img.height;

            canvas.width = targetWidth * dpr;
            canvas.height = targetHeight * dpr;
            canvas.style.width = `${targetWidth}px`;
            canvas.style.height = `${targetHeight}px`;
            
            ctx.scale(dpr, dpr);
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';

            if (currentRotation !== 0) {
                ctx.translate(targetWidth / 2, targetHeight / 2);
                ctx.rotate((currentRotation * Math.PI) / 180);
                ctx.drawImage(img, -img.width / 2, -img.height / 2);
            } else {
                ctx.drawImage(img, 0, 0);
            }
            
            setHistory([canvas.toDataURL('image/jpeg', 1.0)]); // Use 1.0 quality for no compression
            setIsDirty(false);
            
            // Reset state rotation after physical application on canvas to avoid double rotation rendering
            setRotation(0);
        } catch (err: any) {
            setLoadError("Lỗi xử lý HD: " + (err.message || "Unknown error"));
        } finally {
            setIsLoadingImage(false);
        }
      };

      img.onerror = (e) => {
          console.error("Lỗi tải ảnh:", e, "Source:", img.src);
          setLoadError("Lỗi tải ảnh: không thể truy cập tài nguyên.");
          setIsLoadingImage(false);
      };

      // Use proxy to bypass CORS and Authentication issues
      const imageUrl = images[currentIndex];
      const baseSrc = getProxyImageUrl(imageUrl);
      img.src =
        retryNonce > 0 && baseSrc && !baseSrc.startsWith('data:') && !baseSrc.startsWith('blob:')
          ? `${baseSrc}${baseSrc.includes('?') ? '&' : '?'}_r=${retryNonce}`
          : baseSrc;
    }
  }, [isEditing, currentIndex, images, retryNonce]);

  useEffect(() => {
    initCanvas();
    if (isEditing) {
        setZoom(1);
        setPan({ x: 0, y: 0 });
    }
  }, [initCanvas, isEditing]);

  useEffect(() => {
    setRotation(0);
    setLoadError(null);
    setSaveError(null);
    setRetryNonce(0);
  }, [currentIndex]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (activeText) return;
      if (e.key === 'Escape') {
        if (isDirty) setShowCloseConfirm(true);
        else onClose();
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        adjustZoomBy(0.5);
      } else if (e.key === '-') {
        e.preventDefault();
        adjustZoomBy(-0.5);
      } else if (e.key === '0') {
        e.preventDefault();
        resetZoomPan();
      } else if (!isEditing && images.length > 1 && e.key === 'ArrowLeft') {
        setZoom(1); setPan({ x: 0, y: 0 });
        setCurrentIndex(prev => (prev === 0 ? images.length - 1 : prev - 1));
      } else if (!isEditing && images.length > 1 && e.key === 'ArrowRight') {
        setZoom(1); setPan({ x: 0, y: 0 });
        setCurrentIndex(prev => (prev === images.length - 1 ? 0 : prev + 1));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeText, adjustZoomBy, resetZoomPan, isDirty, isEditing, images.length, onClose]);

  const rotateCanvas90Deg = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    setIsProcessing(true);
    const tempImg = new Image();
    tempImg.onload = () => {
      try {
        const originalWidth = canvas.width;
        const originalHeight = canvas.height;
        
        canvas.width = originalHeight;
        canvas.height = originalWidth;

        const styleW = canvas.style.width;
        const styleH = canvas.style.height;
        canvas.style.width = styleH;
        canvas.style.height = styleW;

        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.save();
        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.rotate((90 * Math.PI) / 180);
        ctx.drawImage(tempImg, -originalWidth / 2, -originalHeight / 2);
        ctx.restore();

        const state = canvas.toDataURL('image/jpeg', 1.0);
        setHistory(prev => [...prev, state]);
        setIsDirty(true);
      } catch (err) {
        console.error("Failed to rotate canvas image:", err);
      } finally {
        setIsProcessing(false);
      }
    };
    tempImg.src = canvas.toDataURL('image/jpeg', 1.0);
  };

  const handleRotate = () => {
    if (isEditing) {
      rotateCanvas90Deg();
    } else {
      setRotation(r => (r + 90) % 360);
    }
  };

  const handleUndo = () => {
    if (history.length > 1 && canvasRef.current && !isLoadingImage) {
      const newHistory = [...history];
      newHistory.pop();
      const prevState = newHistory[newHistory.length - 1];
      
      const canvas = canvasRef.current;
      const ctx = canvas.getContext('2d');
      const img = new Image();
      
      img.onload = () => {
        const dpr = window.devicePixelRatio || 1;
        
        // Dynamically match the canvas resolution and style dimensions of the historical image state
        canvas.width = img.width;
        canvas.height = img.height;
        canvas.style.width = `${img.width / dpr}px`;
        canvas.style.height = `${img.height / dpr}px`;

        ctx?.save();
        ctx?.setTransform(1, 0, 0, 1, 0, 0);
        ctx?.clearRect(0, 0, canvas.width, canvas.height);
        ctx?.restore();
        ctx?.drawImage(img, 0, 0, canvas.width / dpr, canvas.height / dpr);
        setHistory(newHistory);
        if (newHistory.length === 1) setIsDirty(false);
      };
      img.src = prevState;
    }
  };

  const handleCommitEdit = async () => {
    if (canvasRef.current && onSave && isDirty && !loadError) {
      try {
          setSaveError(null);
          setIsProcessing(true);
          // Do not compress the image aggressively, keep high quality and upload to storage
          const updatedDataUrl = canvasRef.current.toDataURL('image/jpeg', 0.95);
          const uploadedUrl = await uploadQMSImage(updatedDataUrl, { role: 'EDITED_IMAGE' });
          await onSave(currentIndex, uploadedUrl);
          setIsEditing(false);
          setIsDirty(false);
          setHistory([]);
      } catch (error: any) {
          setSaveError(error?.message || 'Không thể lưu ảnh lên Google Drive.');
      } finally {
          setIsProcessing(false);
      }
    } else {
        setIsEditing(false);
    }
  };

  const handleTextClick = (e: React.MouseEvent | React.TouchEvent) => {
    if (!isEditing || !canvasRef.current || isLoadingImage || loadError || activeText) return;
    
    const canvas = canvasRef.current;
    const rect = canvas.getBoundingClientRect();
    const clientX = 'touches' in e ? e.touches[0].clientX : (e as React.MouseEvent).clientX;
    const clientY = 'touches' in e ? e.touches[0].clientY : (e as React.MouseEvent).clientY;
    
    const dpr = window.devicePixelRatio || 1;
    const logicX = (clientX - rect.left) * ((canvas.width / dpr) / rect.width);
    const logicY = (clientY - rect.top) * ((canvas.height / dpr) / rect.height);

    setActiveText({
      x: clientX,
      y: clientY,
      logicX,
      logicY,
      value: ''
    });
  };

  const commitTextToCanvas = (textValue: string) => {
    if (!activeText || !textValue.trim() || !canvasRef.current) {
        setActiveText(null);
        return;
    }

    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    
    const dpr = window.devicePixelRatio || 1;
    ctx.font = `bold ${brushSize * 4}px Inter, sans-serif`;
    ctx.fillStyle = color;
    ctx.fillText(textValue, activeText.logicX, activeText.logicY);
    saveToHistory();
    setActiveText(null);
  };

  const startDrawing = (e: React.MouseEvent | React.TouchEvent) => {
    if (!isEditing || !canvasRef.current || isLoadingImage || loadError) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const rect = canvas.getBoundingClientRect();
    const clientX = 'touches' in e ? e.touches[0].clientX : (e as React.MouseEvent).clientX;
    const clientY = 'touches' in e ? e.touches[0].clientY : (e as React.MouseEvent).clientY;
    
    const dpr = window.devicePixelRatio || 1;
    const x = (clientX - rect.left) * ( (canvas.width / dpr) / rect.width);
    const y = (clientY - rect.top) * ( (canvas.height / dpr) / rect.height);
    
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.strokeStyle = color;
    ctx.lineWidth = brushSize;
    setIsDrawing(true);
  };

  const draw = (e: React.MouseEvent | React.TouchEvent) => {
    if (!isDrawing || !canvasRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const rect = canvas.getBoundingClientRect();
    const clientX = 'touches' in e ? e.touches[0].clientX : (e as React.MouseEvent).clientX;
    const clientY = 'touches' in e ? e.touches[0].clientY : (e as React.MouseEvent).clientY;
    
    const dpr = window.devicePixelRatio || 1;
    const x = (clientX - rect.left) * ( (canvas.width / dpr) / rect.width);
    const y = (clientY - rect.top) * ( (canvas.height / dpr) / rect.height);
    
    ctx.lineTo(x, y);
    ctx.stroke();
  };

  const stopDrawing = () => { if (isDrawing) { setIsDrawing(false); saveToHistory(); } };

  const saveToHistory = () => {
    if (canvasRef.current && !isLoadingImage && !loadError) {
      const state = canvasRef.current.toDataURL('image/jpeg', 0.8);
      setHistory(prev => [...prev, state].slice(-10));
      setIsDirty(true);
    }
  };

  const handleDownload = () => {
    const link = document.createElement('a');
    link.download = `AATN_HD_ISO_${Date.now()}.jpg`;
    link.href = getProxyImageUrl(images[currentIndex]);
    link.click();
  };

  const handleNext = () => {
      setZoom(1); setPan({x:0,y:0});
      setCurrentIndex(prev => (prev === images.length - 1 ? 0 : prev + 1));
  };

  const handlePrev = () => {
      setZoom(1); setPan({x:0,y:0});
      setCurrentIndex(prev => (prev === 0 ? images.length - 1 : prev - 1));
  };

  return (
    <div className="fixed inset-0 h-[100dvh] w-screen z-[500] bg-[#0c1421] flex flex-col animate-in fade-in duration-300 overflow-hidden touch-none selection:bg-blue-500/30" style={{ fontFamily: 'Inter, sans-serif' }}>
      {/* HEADER: Clean & Professional Dark Style */}
      <div className="min-h-14 pt-[env(safe-area-inset-top)] flex items-center justify-between px-3 sm:px-4 py-1 text-white bg-[#0f172a]/90 backdrop-blur-xl border-b border-white/5 shrink-0 z-[60]">
        <div className="flex items-center gap-2 sm:gap-3">
          <button onClick={() => { if (isDirty) setShowCloseConfirm(true); else onClose(); }} aria-label="Đóng" className="min-w-[44px] min-h-[44px] flex items-center justify-center p-2.5 hover:bg-white/10 rounded-full transition-all active:scale-90"><X className="w-6 h-6" /></button>
          <div className="h-6 w-px bg-white/10 mx-1"></div>
          <div>
            <h3 className="font-black text-[10px] uppercase tracking-[0.2em] text-white/90 leading-none">
                {isEditing ? 'ISO EDITOR MODE' : 'REVIEW HD MODE'}
            </h3>
            <p className="text-[8px] text-blue-400 font-bold uppercase tracking-widest mt-1.5">{currentIndex + 1} / {images.length} • HD RESOLUTION</p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          
          {!isEditing && <button onClick={handleDownload} aria-label="Tải xuống HD" className="min-w-[44px] min-h-[44px] lg:min-w-[38px] lg:min-h-[38px] flex items-center justify-center p-2.5 bg-white/10 hover:bg-white/20 text-white rounded-xl transition-all border border-white/5" title="Tải xuống HD"><Download className="w-4 h-4 opacity-80" /></button>}
          
          {!readOnly && !isEditing && (
            <button onClick={() => setIsEditing(true)} disabled={!!loadError} className="min-h-[44px] lg:min-h-[38px] flex items-center gap-2 px-4 sm:px-5 py-2.5 bg-blue-600 text-white rounded-xl text-[10px] font-black uppercase shadow-lg shadow-blue-500/20 active:scale-95 disabled:opacity-50 transition-all border border-blue-500">
              <PenTool className="w-3.5 h-3.5" /> <span className="hidden sm:inline">CHỈNH SỬA ISO</span>
            </button>
          )}
          
          {isEditing && (
            <div className="flex items-center gap-2 animate-in slide-in-from-right-4">
              <button onClick={handleUndo} disabled={history.length <= 1 || isLoadingImage} aria-label="Hoàn tác" className="min-w-[44px] min-h-[44px] lg:min-w-[38px] lg:min-h-[38px] flex items-center justify-center p-2.5 bg-white/10 hover:bg-white/20 text-white rounded-xl active:scale-90 transition-all border border-white/10"><Undo2 className="w-4 h-4" /></button>
              <button onClick={handleCommitEdit} disabled={isProcessing || isLoadingImage || !!loadError} className="min-h-[44px] lg:min-h-[38px] flex items-center gap-2 px-4 sm:px-5 py-2.5 bg-emerald-600 text-white rounded-xl text-[10px] font-black uppercase shadow-lg shadow-emerald-500/20 active:scale-95 border border-emerald-500">
                {isProcessing ? <Loader2 className="w-4 h-4 animate-spin"/> : <Check className="w-4 h-4" />} <span className="hidden sm:inline">LƯU THAY ĐỔI</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* VIEWPORT: Integrated Centered Display */}
      <div 
        className="flex-1 min-h-0 relative flex items-center justify-center bg-[#0c1421] overflow-hidden select-none p-2 sm:p-4" 
        onWheel={handleWheel}
        onMouseDown={handlePointerDown} 
        onMouseMove={handlePointerMove} 
        onMouseUp={handlePointerUp} 
        onMouseLeave={handlePointerUp} 
        onTouchStart={handlePointerDown} 
        onTouchMove={handlePointerMove} 
        onTouchEnd={handlePointerUp}
      >
        {saveError && (
          <div className="mx-3 mt-2 px-3 py-2 rounded-xl bg-red-950/90 border border-red-500/40 text-red-200 text-xs flex items-center justify-between gap-2 z-50">
            <span>Lỗi lưu ảnh: {saveError}</span>
            <button type="button" onClick={() => setSaveError(null)} className="px-2 py-0.5 rounded bg-red-800/70 hover:bg-red-700 text-white text-[11px] font-semibold">
              Đóng
            </button>
          </div>
        )}
        {!isEditing ? (
          <>
            <div 
                className={`relative flex items-center justify-center ${isPanning ? '' : 'transition-transform duration-100 ease-out'} ${loadError ? 'min-w-[280px] min-h-[220px]' : ''}`}
                style={{ 
                    transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`, 
                    cursor: zoom > 1 ? (isPanning ? 'grabbing' : 'grab') : 'zoom-in' 
                }}
            >
              {(() => {
                const rawProxySrc = getProxyImageUrl(images[currentIndex]);
                const effectiveSrc =
                  retryNonce > 0 && rawProxySrc && !rawProxySrc.startsWith('data:') && !rawProxySrc.startsWith('blob:')
                    ? `${rawProxySrc}${rawProxySrc.includes('?') ? '&' : '?'}_r=${retryNonce}`
                    : rawProxySrc;
                const isRotated90 = rotation % 180 !== 0;
                return (
                  <img 
                    key={`${currentIndex}_${retryNonce}`}
                    src={effectiveSrc} 
                    alt="HD Preview" 
                    draggable={false}
                    className={`w-auto h-auto object-contain shadow-[0_30px_80px_rgba(0,0,0,0.65)] rounded-sm transition-transform duration-200 ${loadError ? 'opacity-0 w-[280px] h-[220px]' : ''}`}
                    style={{
                      imageRendering: 'auto',
                      maxWidth: isRotated90 ? 'calc(100dvh - 156px)' : '92vw',
                      maxHeight: isRotated90 ? '92vw' : 'calc(100dvh - 156px)',
                      transform: `rotate(${rotation}deg)`,
                    }} 
                    onLoad={() => setLoadError(null)}
                    onError={async () => {
                      try {
                        const probe = rawProxySrc ? await fetch(rawProxySrc, { method: 'HEAD' }) : null;
                        if (probe && probe.status === 404) {
                          setLoadError('Không tìm thấy tệp ảnh (404). Tệp tạm cũ có thể đã bị mất.');
                          return;
                        }
                        if (probe && (probe.status === 502 || probe.status === 503)) {
                          setLoadError('Không thể kết nối Google Drive hệ thống để tải ảnh.');
                          return;
                        }
                      } catch {
                        // ignore probe error
                      }
                      setLoadError('Lỗi tải tệp tin HD.');
                    }}
                  />
                );
              })()}
              {loadError && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center text-red-300 bg-slate-900/95 rounded-xl border border-red-500/30 p-6 z-30">
                      <AlertCircle className="w-10 h-10 mb-3 text-red-400" />
                      <p className="font-semibold text-xs text-center mb-4 leading-relaxed">{loadError}</p>
                      <button 
                        type="button"
                        onClick={() => {
                          setLoadError(null);
                          setRetryNonce((n) => n + 1);
                        }}
                        className="min-h-[44px] px-5 py-2 bg-blue-600 text-white rounded-xl text-xs font-semibold hover:bg-blue-700 transition-all shadow-lg active:scale-95 cursor-pointer"
                      >
                        Thử lại
                      </button>
                  </div>
              )}
            </div>

            {/* Floating Navigation Controls */}
            {images.length > 1 && (
              <div
                onMouseDown={(e) => e.stopPropagation()}
                onMouseUp={(e) => e.stopPropagation()}
                onTouchStart={(e) => e.stopPropagation()}
                onTouchEnd={(e) => e.stopPropagation()}
              >
                <button type="button" onClick={handlePrev} aria-label="Ảnh trước" className="absolute left-3 sm:left-6 top-1/2 -translate-y-1/2 w-11 h-11 sm:w-12 sm:h-12 bg-white/10 hover:bg-white/25 rounded-full backdrop-blur-xl z-40 transition-all border border-white/15 active:scale-90 flex items-center justify-center shadow-2xl group cursor-pointer"><ChevronLeft className="w-6 h-6 sm:w-7 sm:h-7 text-white/85 group-hover:text-white transition-colors" /></button>
                <button type="button" onClick={handleNext} aria-label="Ảnh tiếp theo" className="absolute right-3 sm:right-6 top-1/2 -translate-y-1/2 w-11 h-11 sm:w-12 sm:h-12 bg-white/10 hover:bg-white/25 rounded-full backdrop-blur-xl z-40 transition-all border border-white/15 active:scale-90 flex items-center justify-center shadow-2xl group cursor-pointer"><ChevronRight className="w-6 h-6 sm:w-7 sm:h-7 text-white/85 group-hover:text-white transition-colors" /></button>
              </div>
            )}

            {/* Bottom Floating Zoom & Rotation Controls */}
            {!loadError && (
                <div
                  onMouseDown={(e) => e.stopPropagation()}
                  onMouseUp={(e) => e.stopPropagation()}
                  onTouchStart={(e) => e.stopPropagation()}
                  onTouchEnd={(e) => e.stopPropagation()}
                  onWheel={(e) => e.stopPropagation()}
                  className="absolute bottom-4 sm:bottom-6 left-1/2 -translate-x-1/2 flex items-center gap-1.5 sm:gap-2.5 bg-[#0f172a]/95 backdrop-blur-2xl px-3 sm:px-4 py-1.5 rounded-full border border-white/15 z-40 shadow-2xl ring-1 ring-white/5 max-w-[94vw]"
                >
                    <button
                      type="button"
                      onClick={() => adjustZoomBy(-0.5)}
                      disabled={zoom <= 1}
                      aria-label="Thu nhỏ"
                      className="min-w-[40px] min-h-[40px] flex items-center justify-center text-white/75 hover:text-white disabled:opacity-30 transition-colors active:scale-90 cursor-pointer"
                      title="Thu nhỏ (-)"
                    >
                      <ZoomOut className="w-4.5 h-4.5"/>
                    </button>

                    <input
                      type="range"
                      min={100}
                      max={800}
                      step={10}
                      value={Math.round(zoom * 100)}
                      onChange={(e) => {
                        const val = Number(e.target.value) / 100;
                        setZoom(val);
                        if (val <= 1.02) setPan({ x: 0, y: 0 });
                      }}
                      aria-label="Tỷ lệ phóng to thu nhỏ"
                      className="hidden sm:block w-24 md:w-32 h-1.5 bg-white/20 rounded-full appearance-none accent-blue-500 cursor-pointer"
                    />

                    <button 
                        type="button"
                        onClick={resetZoomPan}
                        className="flex flex-col items-center justify-center min-w-[54px] min-h-[40px] hover:bg-white/10 px-2 py-1 rounded-xl transition-colors cursor-pointer"
                        title="Vừa màn hình (0)"
                    >
                        <span className="text-[12px] font-bold font-mono tabular-nums text-white leading-none">{Math.round(zoom * 100)}%</span>
                        <span className="text-[8px] font-bold text-blue-400 uppercase tracking-wider mt-0.5">Vừa màn</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => adjustZoomBy(0.5)}
                      disabled={zoom >= 8}
                      aria-label="Phóng to"
                      className="min-w-[40px] min-h-[40px] flex items-center justify-center text-white/75 hover:text-white disabled:opacity-30 transition-colors active:scale-90 cursor-pointer"
                      title="Phóng to (+)"
                    >
                      <ZoomIn className="w-4.5 h-4.5"/>
                    </button>

                    <div className="w-px h-5 bg-white/15" />

                    <button
                      type="button"
                      onClick={() => {
                        if (zoom > 1.05) resetZoomPan();
                        else setZoom(2);
                      }}
                      aria-label="Phóng to 200% hoặc vừa màn hình"
                      className="min-w-[40px] min-h-[40px] flex items-center justify-center text-white/75 hover:text-white transition-colors active:scale-90 cursor-pointer"
                      title={zoom > 1.05 ? 'Thu gọn vừa màn hình' : 'Phóng to nhanh 200%'}
                    >
                      <Maximize2 className="w-4 h-4" />
                    </button>

                    <button
                      type="button"
                      onClick={handleRotate}
                      aria-label="Xoay 90 độ"
                      className="min-w-[40px] min-h-[40px] flex items-center justify-center text-white/75 hover:text-white transition-colors active:scale-90 cursor-pointer"
                      title="Xoay 90°"
                    >
                      <RotateCw className="w-4 h-4" />
                    </button>
                </div>
            )}
          </>
        ) : (
          <div className="relative w-full h-full flex items-center justify-center p-6">
              {isLoadingImage && (
                  <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-[#0c1421]/90 backdrop-blur-md">
                      <div className="relative w-16 h-16 mb-6">
                          <div className="absolute inset-0 border-4 border-blue-500/20 rounded-full"></div>
                          <div className="absolute inset-0 border-4 border-blue-500 border-t-transparent rounded-full animate-spin"></div>
                      </div>
                      <p className="text-white text-[10px] font-black uppercase tracking-[0.4em]">Initializing HD Canvas...</p>
                  </div>
              )}
              {loadError ? (
                  <div className="text-red-300 p-8 text-center bg-slate-900 rounded-2xl border border-red-900/40 shadow-2xl max-w-sm space-y-4">
                      <AlertCircle className="w-12 h-12 mx-auto text-red-400" />
                      <p className="font-semibold text-xs leading-relaxed">{loadError}</p>
                      <div className="flex items-center justify-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setLoadError(null);
                            setRetryNonce((n) => n + 1);
                          }}
                          className="min-h-[40px] px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-semibold cursor-pointer"
                        >
                          Thử lại
                        </button>
                        <button
                          type="button"
                          onClick={onClose}
                          className="min-h-[40px] px-5 py-2 bg-red-600 hover:bg-red-700 text-white rounded-xl text-xs font-semibold cursor-pointer"
                        >
                          Thoát Editor
                        </button>
                      </div>
                  </div>
              ) : (
                  <div className="relative group/canvas overflow-hidden" ref={canvasContainerRef}>
                      <canvas 
                        ref={canvasRef} 
                        className="shadow-[0_60px_150px_rgba(0,0,0,0.8)] bg-white dark:bg-slate-900 cursor-crosshair touch-none rounded-sm border-2 border-white/10 max-w-[98vw] max-h-[75vh] w-auto h-auto object-contain"
                        style={{
                            transform: `scale(${zoom}) translate(${pan.x / zoom}px, ${pan.y / zoom}px)`,
                            transformOrigin: 'center',
                            transition: isPanning ? 'none' : 'transform 100ms ease-out',
                            cursor: mode === 'pan' ? (isPanning ? 'grabbing' : 'grab') : 'crosshair'
                        }}
                      />
                      <div className="absolute -top-12 left-1/2 -translate-x-1/2 opacity-0 group-hover/canvas:opacity-100 transition-opacity bg-blue-600 text-white text-[8px] font-black px-4 py-1.5 rounded-full uppercase tracking-[0.2em] pointer-events-none shadow-xl border border-blue-400">
                          ISO HD EDIT LAYER ACTIVE
                      </div>

                      {/* Floating Text Input */}
                      {activeText && (
                          <div 
                              className="fixed z-[200] pointer-events-auto animate-in fade-in zoom-in-95 duration-150"
                              style={{ left: activeText.x, top: activeText.y }}
                          >
                              <div className="bg-[#0f172a] p-3 rounded-2xl border border-white/20 shadow-[0_20px_50px_rgba(0,0,0,0.5)] backdrop-blur-xl flex flex-col gap-2 min-w-[220px] max-w-[90vw]">
                                  <div className="flex items-center justify-between text-[10px] font-black uppercase text-blue-400 tracking-widest px-1">
                                      <div className="flex items-center gap-2">
                                          <div className="w-1.5 h-1.5 bg-blue-500 rounded-full animate-pulse" />
                                          <span>Typing Annotation</span>
                                      </div>
                                      <button onClick={() => setActiveText(null)} aria-label="Đóng" className="min-w-[40px] min-h-[40px] flex items-center justify-center hover:bg-white/10 p-1 rounded-lg transition-colors"><X className="w-4 h-4 text-white/60" /></button>
                                  </div>
                                  <input 
                                      autoFocus
                                      className="w-full min-h-[44px] bg-white/10 text-white px-3 py-2 rounded-xl outline-none focus:ring-2 focus:ring-blue-500 transition-all font-bold"
                                      value={activeText.value}
                                      onChange={e => setActiveText({ ...activeText, value: e.target.value })}
                                      onKeyDown={e => {
                                          if (e.key === 'Enter') commitTextToCanvas(activeText.value);
                                          if (e.key === 'Escape') setActiveText(null);
                                      }}
                                      placeholder="Nhập nội dung..."
                                  />
                                  <div className="flex gap-2">
                                      <button 
                                          onClick={() => commitTextToCanvas(activeText.value)}
                                          className="flex-1 min-h-[44px] py-2 bg-blue-600 text-white text-[10px] font-black uppercase rounded-lg shadow-lg"
                                      >
                                          Chèn
                                      </button>
                                      <button 
                                          onClick={() => setShowQuickLibrary(!showQuickLibrary)}
                                          aria-label="Thư viện chữ mẫu"
                                          className="min-w-[44px] min-h-[44px] flex items-center justify-center p-2 bg-white/10 text-white/70 hover:text-white rounded-lg"
                                          title="Thư viện chữ mẫu"
                                      >
                                          <MessageSquare className="w-4 h-4" />
                                      </button>
                                  </div>

                                  {showQuickLibrary && (
                                      <div className="mt-2 flex flex-col gap-1 max-h-[220px] overflow-y-auto no-scrollbar border-t border-white/5 pt-2">
                                          <div className="relative mb-2 px-1">
                                              <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-white/40" />
                                              <input 
                                                  type="text"
                                                  className="w-full min-h-[40px] bg-white/10 text-white/80 pl-8 pr-2 py-1.5 rounded-lg text-[10px] font-bold outline-none border border-white/10 focus:border-blue-500/50 transition-all font-sans"
                                                  placeholder="TÌM NHANH..."
                                                  value={quickTextSearchInput}
                                                  onChange={e => setQuickTextSearchInput(e.target.value.toUpperCase())}
                                                  onBlur={handleCommitQuickSearch}
                                                  onKeyDown={handleQuickSearchKeyDown}
                                                  onClick={e => e.stopPropagation()}
                                              />
                                          </div>
                                          {quickTexts.filter(t => !quickTextSearch || t.toLowerCase().includes(quickTextSearch.toLowerCase())).map((t, idx) => (
                                              <button 
                                                  key={`${t}-${idx}`}
                                                  onClick={() => commitTextToCanvas(t)}
                                                  className="min-h-[40px] text-left px-2.5 py-2 text-[10px] font-bold text-white/75 hover:text-white hover:bg-white/10 rounded-lg transition-colors uppercase truncate"
                                              >
                                                  {t}
                                              </button>
                                          ))}
                                          {quickTexts.filter(t => !quickTextSearch || t.toLowerCase().includes(quickTextSearch.toLowerCase())).length === 0 && (
                                              <div className="text-center py-4 text-[8px] font-black uppercase text-white/20 tracking-widest">Không tìm thấy</div>
                                          )}
                                      </div>
                                  )}
                              </div>
                          </div>
                      )}
                  </div>
              )}
          </div>
        )}
      </div>

      {/* FOOTER: Professional Editing Tools - Optimized for Mobile Interaction */}
      {isEditing && !loadError && (
        <div className="px-3 py-2.5 sm:px-6 sm:py-3 pb-[max(0.625rem,env(safe-area-inset-bottom))] bg-[#0f172a]/95 backdrop-blur-3xl border-t border-white/10 shrink-0 z-50 animate-in slide-in-from-bottom duration-300">
          <div className="max-w-5xl mx-auto flex flex-col gap-3">
            
            {/* Tool Groups Bar: Scrollable on Small Screens */}
            <div className="w-full overflow-x-auto no-scrollbar pb-0.5">
              <div className="flex items-center justify-start md:justify-between min-w-max md:min-w-0 gap-4 md:gap-8">
                
                {/* 1. Mode Selector */}
                <div className="group/tools">
                  <div className="flex gap-1.5 bg-white/10 p-1.5 rounded-[1.25rem] border border-white/5 shadow-inner">
                      <button onClick={() => setMode('draw')} aria-label="Vẽ tay" className={`min-w-[44px] min-h-[44px] lg:min-w-[38px] lg:min-h-[38px] flex items-center justify-center p-2.5 rounded-xl transition-all ${mode === 'draw' ? 'bg-blue-600 text-white shadow-lg shadow-blue-500/20' : 'text-white/60 hover:bg-white/10 hover:text-white'}`} title="Vẽ tay"><PenTool className="w-4.5 h-4.5" /></button>
                      <button onClick={() => setMode('text')} aria-label="Chèn chữ" className={`min-w-[44px] min-h-[44px] lg:min-w-[38px] lg:min-h-[38px] flex items-center justify-center p-2.5 rounded-xl transition-all ${mode === 'text' ? 'bg-blue-600 text-white shadow-lg shadow-blue-500/20' : 'text-white/60 hover:bg-white/10 hover:text-white'}`} title="Chèn chữ"><Type className="w-4.5 h-4.5" /></button>
                      <button onClick={() => setMode('pan')} aria-label="Di chuyển" className={`min-w-[44px] min-h-[44px] lg:min-w-[38px] lg:min-h-[38px] flex items-center justify-center p-2.5 rounded-xl transition-all ${mode === 'pan' ? 'bg-blue-600 text-white shadow-lg shadow-blue-500/20' : 'text-white/60 hover:bg-white/10 hover:text-white'}`} title="Di chuyển"><Move className="w-4.5 h-4.5" /></button>
                  </div>
                </div>

                <div className="w-px h-8 bg-white/10"></div>

                {/* 2. Color Palette */}
                <div className="group/colors">
                  <div className="flex gap-2 bg-white/10 p-1.5 rounded-[1.25rem] border border-white/5 shadow-inner">
                      {['#ef4444', '#22c55e', '#3b82f6', '#fcd34d', '#ffffff', '#000000'].map(c => (
                          <button 
                              key={c} 
                              onClick={() => setColor(c)} 
                              aria-label={`Chọn màu ${c}`}
                              className={`w-10 h-10 lg:w-8 lg:h-8 rounded-lg border-2 transition-all active:scale-90 ${color === c ? 'scale-105 border-white shadow-lg' : 'border-transparent opacity-50 hover:opacity-100 hover:scale-105'}`} 
                              style={{ backgroundColor: c }} 
                          />
                      ))}
                  </div>
                </div>

                <div className="w-px h-8 bg-white/10"></div>

                {/* 3. Controls & Size */}
                <div className="flex items-center gap-4 flex-1 bg-white/10 p-2 rounded-[1.25rem] border border-white/5 min-w-[260px]">
                  <div className="flex items-center gap-1 px-1">
                      <button onClick={() => setZoom(z => Math.max(1, z - 0.5))} aria-label="Thu nhỏ" className="min-w-[44px] min-h-[44px] lg:min-w-[34px] lg:min-h-[34px] flex items-center justify-center p-2 text-white/60 hover:text-blue-400 transition-colors"><ZoomOut className="w-4 h-4"/></button>
                      <button onClick={() => { setZoom(1); setPan({x:0,y:0}); }} className="min-h-[44px] lg:min-h-[34px] text-[10px] font-black text-white px-2.5 min-w-[48px] text-center bg-white/10 rounded-lg py-1">{Math.round(zoom * 100)}%</button>
                      <button onClick={() => setZoom(z => Math.min(8, z + 0.5))} aria-label="Phóng to" className="min-w-[44px] min-h-[44px] lg:min-w-[34px] lg:min-h-[34px] flex items-center justify-center p-2 text-white/60 hover:text-blue-400 transition-colors"><ZoomIn className="w-4 h-4"/></button>
                  </div>
                  
                  <div className="w-px h-6 bg-white dark:bg-slate-900/10"></div>

                  <div className="flex items-center gap-4 flex-1">
                    <div className="flex flex-col gap-0.5 shrink-0">
                        <span className="text-[8px] font-black text-white/30 uppercase tracking-[0.2em] leading-none">Size</span>
                        <span className="text-[10px] font-mono font-black text-blue-400">{brushSize}px</span>
                    </div>
                    <input 
                      type="range" min="2" max="40" 
                      value={brushSize} 
                      onChange={e => setBrushSize(parseInt(e.target.value))} 
                      className="flex-1 h-1.5 bg-white dark:bg-slate-900/10 rounded-full appearance-none accent-blue-500 cursor-pointer overflow-hidden" 
                    />
                  </div>
                </div>
              </div>
            </div>
            
            {/* Status Info */}
            <div className="flex items-center justify-between text-white/30 text-[9px] font-black uppercase tracking-[0.3em] select-none border-t border-white/5 pt-2.5">
              <div className="flex gap-6">
                <span className="flex items-center gap-2"><History className="w-3 h-3 text-blue-500 dark:text-blue-400/50" /> {history.length - 1} States Saved</span>
                <span className="flex items-center gap-2"><Palette className="w-3 h-3 text-emerald-500/50" /> {color} Active</span>
              </div>
              <div className="flex gap-4">
                <span>{mode === 'draw' ? 'Touch to Draw' : mode === 'text' ? 'Click image to type' : 'Pinch to zoom / Drag to pan'}</span>
                <span className="text-white/60 text-blue-400">100% Quality Output</span>
              </div>
            </div>
          </div>
        </div>
      )}
      <ConfirmDialog
        open={showCloseConfirm}
        variant="warning"
        title="Lưu thay đổi trước khi đóng?"
        message="Ảnh đang có chỉnh sửa chưa lưu. Bạn có muốn lưu lại trước khi đóng trình chỉnh sửa?"
        confirmLabel="Lưu & Đóng"
        cancelLabel="Đóng không lưu"
        onConfirm={() => {
          setShowCloseConfirm(false);
          handleCommitEdit();
        }}
        onCancel={() => {
          setShowCloseConfirm(false);
          onClose();
        }}
      />
    </div>
  );
};
