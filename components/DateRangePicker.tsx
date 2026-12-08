import React, { useState, useRef, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { CalendarDays, ChevronDown, X } from 'lucide-react';

interface DateRangePickerProps {
  startDate: string;
  endDate: string;
  onStartDateChange: (date: string) => void;
  onEndDateChange: (date: string) => void;
  onRangeChange?: (startDate: string, endDate: string) => void;
  label: string;
}

function getGmt7NowParts(): { year: number; month: number; day: number } {
  const now = new Date();
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const y = Number(parts.find((p) => p.type === 'year')?.value);
    const m = Number(parts.find((p) => p.type === 'month')?.value);
    const d = Number(parts.find((p) => p.type === 'day')?.value);
    if (y && m && d) return { year: y, month: m, day: d };
  } catch {
    // fallback below
  }
  return {
    year: now.getFullYear(),
    month: now.getMonth() + 1,
    day: now.getDate(),
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function getGmt7DateStr(daysAgo = 0): string {
  const targetMs = Date.now() - daysAgo * 86400000;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(targetMs));
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // fallback below
  }
  return new Date(targetMs).toISOString().split('T')[0];
}

function getGmt7MonthBoundsStr(offsetMonths = 0): { start: string; end: string } {
  const { year, month } = getGmt7NowParts();
  const d = new Date(Date.UTC(year, month - 1 + offsetMonths, 1));
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return {
    start: `${y}-${pad2(m)}-01`,
    end: `${y}-${pad2(m)}-${pad2(lastDay)}`,
  };
}

export const DateRangePicker: React.FC<DateRangePickerProps> = ({
  startDate,
  endDate,
  onStartDateChange,
  onEndDateChange,
  onRangeChange,
  label,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [coords, setCoords] = useState<{
    top: number;
    left: number;
    width: number;
    openUpward: boolean;
  } | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const displayFormat = (dateStr: string) => {
    if (!dateStr) return '';
    const match = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (match) {
      return `${pad2(Number(match[3]))}/${pad2(Number(match[2]))}/${match[1]}`;
    }
    const date = new Date(dateStr);
    if (isNaN(date.getTime())) return dateStr;
    return `${pad2(date.getDate())}/${pad2(date.getMonth() + 1)}/${date.getFullYear()}`;
  };

  const displayValue = () => {
    if (startDate && endDate) {
      if (startDate === endDate) return displayFormat(startDate);
      return `${displayFormat(startDate)} → ${displayFormat(endDate)}`;
    }
    if (startDate) return `Từ ${displayFormat(startDate)}`;
    if (endDate) return `Đến ${displayFormat(endDate)}`;
    return 'Chọn khoảng ngày...';
  };

  const applyRange = (nextStart: string, nextEnd: string) => {
    let s = nextStart;
    let e = nextEnd;
    if (s && e && s > e) {
      [s, e] = [e, s];
    }
    if (onRangeChange) {
      onRangeChange(s, e);
    } else {
      onStartDateChange(s);
      onEndDateChange(e);
    }
  };

  const handleStartInput = (val: string) => {
    if (val && endDate && val > endDate) {
      applyRange(val, val);
    } else {
      applyRange(val, endDate);
    }
  };

  const handleEndInput = (val: string) => {
    if (val && startDate && val < startDate) {
      applyRange(val, val);
    } else {
      applyRange(startDate, val);
    }
  };

  const handleQuickDays = (startDaysAgo: number, endDaysAgo = 0) => {
    const startStr = getGmt7DateStr(startDaysAgo);
    const endStr = getGmt7DateStr(endDaysAgo);
    applyRange(startStr, endStr);
    setIsOpen(false);
  };

  const handleQuickMonth = (offsetMonths: number) => {
    const { start, end } = getGmt7MonthBoundsStr(offsetMonths);
    applyRange(start, end);
    setIsOpen(false);
  };

  const updatePosition = useCallback(() => {
    if (!triggerRef.current || typeof window === 'undefined') return;
    const rect = triggerRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 8;

    const width = Math.min(Math.max(rect.width, 310), vw - margin * 2);
    const left = Math.max(margin, Math.min(rect.left, vw - width - margin));

    const spaceBelow = vh - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const estimatedHeight = 320;
    const openUpward = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;

    setCoords({
      top: openUpward ? rect.top - 6 : rect.bottom + 6,
      left,
      width,
      openUpward,
    });
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    updatePosition();

    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        containerRef.current &&
        !containerRef.current.contains(target) &&
        (!popoverRef.current || !popoverRef.current.contains(target))
      ) {
        setIsOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setIsOpen(false);
      }
    };
    const handleReposition = () => updatePosition();

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleReposition);
    window.addEventListener('scroll', handleReposition, true);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', handleReposition);
      window.removeEventListener('scroll', handleReposition, true);
    };
  }, [isOpen, updatePosition]);

  const hasValue = Boolean(startDate || endDate);

  const popoverNode =
    isOpen && coords ? (
      <div
        ref={popoverRef}
        onMouseDown={(e) => e.stopPropagation()}
        style={{
          position: 'fixed',
          top: coords.openUpward ? undefined : coords.top,
          bottom: coords.openUpward ? window.innerHeight - coords.top : undefined,
          left: coords.left,
          width: coords.width,
        }}
        className="bg-white dark:bg-slate-900 rounded-xl shadow-2xl border border-slate-200 dark:border-slate-700 z-[260] p-3.5 animate-in fade-in zoom-in-95 duration-150"
      >
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => handleQuickDays(0, 0)}
              className="min-h-[40px] lg:min-h-[34px] py-1.5 px-2.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-800/70 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-950/50 hover:text-blue-600 dark:hover:text-blue-400 transition-colors"
            >
              Hôm nay
            </button>
            <button
              type="button"
              onClick={() => handleQuickDays(1, 1)}
              className="min-h-[40px] lg:min-h-[34px] py-1.5 px-2.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-800/70 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-950/50 hover:text-blue-600 dark:hover:text-blue-400 transition-colors"
            >
              Hôm qua
            </button>
            <button
              type="button"
              onClick={() => handleQuickDays(6, 0)}
              className="min-h-[40px] lg:min-h-[34px] py-1.5 px-2.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-800/70 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-950/50 hover:text-blue-600 dark:hover:text-blue-400 transition-colors"
            >
              7 ngày qua
            </button>
            <button
              type="button"
              onClick={() => handleQuickDays(29, 0)}
              className="min-h-[40px] lg:min-h-[34px] py-1.5 px-2.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-800/70 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-950/50 hover:text-blue-600 dark:hover:text-blue-400 transition-colors"
            >
              30 ngày qua
            </button>
            <button
              type="button"
              onClick={() => handleQuickMonth(0)}
              className="min-h-[40px] lg:min-h-[34px] py-1.5 px-2.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-800/70 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-950/50 hover:text-blue-600 dark:hover:text-blue-400 transition-colors"
            >
              Tháng này
            </button>
            <button
              type="button"
              onClick={() => handleQuickMonth(-1)}
              className="min-h-[40px] lg:min-h-[34px] py-1.5 px-2.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-800/70 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-950/50 hover:text-blue-600 dark:hover:text-blue-400 transition-colors"
            >
              Tháng trước
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2 pt-2.5 border-t border-slate-100 dark:border-slate-800">
            <div>
              <label className="text-[10px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-1 block">
                Từ ngày
              </label>
              <input
                type="date"
                value={startDate}
                onChange={(e) => handleStartInput(e.target.value)}
                className="w-full px-2.5 py-2 lg:py-1.5 min-h-[44px] lg:min-h-[38px] bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg text-xs font-semibold text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all"
              />
            </div>
            <div>
              <label className="text-[10px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-1 block">
                Đến ngày
              </label>
              <input
                type="date"
                value={endDate}
                min={startDate || undefined}
                onChange={(e) => handleEndInput(e.target.value)}
                className="w-full px-2.5 py-2 lg:py-1.5 min-h-[44px] lg:min-h-[38px] bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg text-xs font-semibold text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all"
              />
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 pt-1">
            <button
              type="button"
              disabled={!hasValue}
              onClick={() => {
                applyRange('', '');
                setIsOpen(false);
              }}
              className="min-h-[38px] lg:min-h-[34px] px-3 py-1.5 text-xs font-semibold text-red-600 dark:text-red-400 bg-red-50/70 dark:bg-red-950/30 rounded-lg hover:bg-red-100 dark:hover:bg-red-950/50 transition-colors disabled:opacity-40 disabled:pointer-events-none"
            >
              Xóa ngày
            </button>
            <button
              type="button"
              onClick={() => setIsOpen(false)}
              className="min-h-[38px] lg:min-h-[34px] px-4 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors"
            >
              Xong
            </button>
          </div>
        </div>
      </div>
    ) : null;

  return (
    <div ref={containerRef} className="space-y-1 relative">
      <label className="text-[10px] font-black text-slate-700 dark:text-slate-200 uppercase tracking-wider pl-1 block">
        {label}
      </label>
      <div
        ref={triggerRef}
        role="button"
        tabIndex={0}
        aria-expanded={isOpen}
        aria-label={label}
        onClick={() => setIsOpen((prev) => !prev)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setIsOpen((prev) => !prev);
          }
        }}
        className={`w-full border rounded-xl px-3 py-2 min-h-[44px] lg:min-h-[40px] flex items-center justify-between gap-2 cursor-pointer transition-colors ${
          isOpen
            ? 'border-blue-500 ring-2 ring-blue-500/15 bg-white dark:bg-slate-900'
            : hasValue
            ? 'border-blue-300 dark:border-blue-700 bg-blue-50/40 dark:bg-blue-950/20'
            : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600'
        }`}
      >
        <span className="flex items-center gap-2 min-w-0">
          <CalendarDays
            className={`w-4 h-4 shrink-0 ${
              hasValue ? 'text-blue-600 dark:text-blue-400' : 'text-slate-400 dark:text-slate-500'
            }`}
          />
          <span
            className={`text-xs font-semibold truncate font-mono tabular-nums ${
              hasValue ? 'text-slate-900 dark:text-slate-100' : 'text-slate-400 dark:text-slate-500 font-sans'
            }`}
          >
            {displayValue()}
          </span>
        </span>
        <span className="flex items-center gap-0.5 shrink-0">
          {hasValue && (
            <button
              type="button"
              aria-label={`Xóa ${label}`}
              onClick={(e) => {
                e.stopPropagation();
                applyRange('', '');
              }}
              className="w-7 h-7 flex items-center justify-center rounded-md text-slate-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40 transition-colors"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
          <ChevronDown
            className={`w-4 h-4 text-slate-400 dark:text-slate-500 shrink-0 transition-transform ${
              isOpen ? 'rotate-180 text-blue-600 dark:text-blue-400' : ''
            }`}
          />
        </span>
      </div>

      {typeof document !== 'undefined' && popoverNode ? createPortal(popoverNode, document.body) : popoverNode}
    </div>
  );
};
