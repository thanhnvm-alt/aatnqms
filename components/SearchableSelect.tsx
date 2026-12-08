import React, { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { Search, ChevronDown, Check, X } from 'lucide-react';
import { removeVietnameseTones } from '../lib/utils';

interface SearchableSelectProps {
  label: string;
  values: string[];
  options: string[];
  onChange: (vals: string[]) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  className?: string;
  optionLabels?: Record<string, string>;
  disabled?: boolean;
}

export const SearchableSelect: React.FC<SearchableSelectProps> = ({
  label,
  values,
  options,
  onChange,
  placeholder = '- TẤT CẢ -',
  searchPlaceholder = 'Tìm nhanh...',
  className = '',
  optionLabels,
  disabled,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [coords, setCoords] = useState<{
    top: number;
    left: number;
    width: number;
    maxHeight: number;
    openUpward: boolean;
  } | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);

  const getLabel = useCallback((opt: string) => optionLabels?.[opt] || opt, [optionLabels]);

  const filteredOptions = useMemo(() => {
    if (!search.trim()) return options;

    const cleanSearch = removeVietnameseTones(search.toLowerCase().trim());
    const searchWords = cleanSearch.split(/\s+/).filter(Boolean);

    return options.filter((opt) => {
      const optLower = removeVietnameseTones(opt.toLowerCase());
      const labelLower = removeVietnameseTones(getLabel(opt).toLowerCase());

      if (optLower.includes(cleanSearch) || labelLower.includes(cleanSearch)) return true;

      if (searchWords.length > 1) {
        return searchWords.every((word: string) => optLower.includes(word) || labelLower.includes(word));
      }

      return false;
    });
  }, [options, search, getLabel]);

  const updatePosition = useCallback(() => {
    if (!triggerRef.current || typeof window === 'undefined') return;
    const rect = triggerRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 8;

    const minWidth = Math.min(Math.max(rect.width, 280), vw - margin * 2);
    const left = Math.max(margin, Math.min(rect.left, vw - minWidth - margin));

    const spaceBelow = vh - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const openUpward = spaceBelow < 240 && spaceAbove > spaceBelow;
    const availableHeight = Math.max(180, Math.min(340, openUpward ? spaceAbove - 6 : spaceBelow - 6));

    setCoords({
      top: openUpward ? rect.top - 6 : rect.bottom + 6,
      left,
      width: minWidth,
      maxHeight: availableHeight,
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
        (!dropdownRef.current || !dropdownRef.current.contains(target))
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

  const handleToggle = (opt: string) => {
    if (disabled) return;
    if (values.includes(opt)) {
      onChange(values.filter((v) => v !== opt));
    } else {
      onChange([...values, opt]);
    }
  };

  const handleSelectAllFiltered = () => {
    if (disabled || filteredOptions.length === 0) return;
    const merged = Array.from(new Set([...values, ...filteredOptions]));
    onChange(merged);
  };

  const displayValue = useMemo(() => {
    if (values.length === 0) return placeholder;
    if (values.length === 1) return getLabel(values[0]);
    return `${getLabel(values[0])} (+${values.length - 1})`;
  }, [values, placeholder, getLabel]);

  const allFilteredSelected =
    filteredOptions.length > 0 && filteredOptions.every((opt) => values.includes(opt));

  const dropdownNode =
    isOpen && coords ? (
      <div
        ref={dropdownRef}
        onMouseDown={(e) => e.stopPropagation()}
        style={{
          position: 'fixed',
          top: coords.openUpward ? undefined : coords.top,
          bottom: coords.openUpward ? window.innerHeight - coords.top : undefined,
          left: coords.left,
          width: coords.width,
          maxHeight: coords.maxHeight,
        }}
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-2xl z-[260] flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-150"
      >
        <div className="p-2 border-b border-slate-100 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/40 shrink-0 space-y-1.5">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400 dark:text-slate-500 pointer-events-none" />
            <input
              autoFocus
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={searchPlaceholder}
              className="w-full pl-8 pr-8 py-2 lg:py-1.5 min-h-[44px] lg:min-h-[36px] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-xs font-semibold text-slate-800 dark:text-slate-100 outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
              onClick={(e) => e.stopPropagation()}
            />
            {search && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setSearch('');
                }}
                aria-label="Xóa từ khóa"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 w-7 h-7 flex items-center justify-center rounded-md text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          <div className="flex items-center justify-between gap-2 px-1 text-[10px] font-bold">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onChange([]);
              }}
              className={`px-2 py-1 rounded-md transition-colors ${
                values.length === 0
                  ? 'bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400'
                  : 'text-slate-500 dark:text-slate-400 hover:bg-slate-200/70 dark:hover:bg-slate-700'
              }`}
            >
              - TẤT CẢ -
            </button>
            {filteredOptions.length > 1 && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (allFilteredSelected) {
                    const filteredSet = new Set(filteredOptions);
                    onChange(values.filter((v) => !filteredSet.has(v)));
                  } else {
                    handleSelectAllFiltered();
                  }
                }}
                className="px-2 py-1 rounded-md text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30 transition-colors"
              >
                {allFilteredSelected ? 'Bỏ chọn kết quả' : `Chọn tất cả (${filteredOptions.length})`}
              </button>
            )}
          </div>
        </div>

        <div className="overflow-y-auto flex-1 p-1.5 space-y-0.5 scrollbar-thin">
          {filteredOptions.length > 0 ? (
            filteredOptions.map((opt) => {
              const selected = values.includes(opt);
              const optLabel = getLabel(opt);
              return (
                <button
                  type="button"
                  key={opt}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleToggle(opt);
                  }}
                  className={`w-full text-left px-3 py-2 lg:py-1.5 min-h-[44px] lg:min-h-[36px] text-xs font-semibold flex items-center justify-between gap-2 rounded-lg transition-colors ${
                    selected
                      ? 'bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300'
                      : 'text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <span className="whitespace-normal break-words leading-snug flex-1">{optLabel}</span>
                  <span
                    className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 transition-colors ${
                      selected
                        ? 'bg-blue-600 border-blue-600 text-white'
                        : 'border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900'
                    }`}
                  >
                    {selected && <Check className="w-3 h-3 stroke-[3]" />}
                  </span>
                </button>
              );
            })
          ) : (
            <div className="p-4 text-center text-[11px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-wider">
              Không tìm thấy kết quả
            </div>
          )}
        </div>
      </div>
    ) : null;

  return (
    <div
      className={`space-y-1 relative ${className} ${disabled ? 'opacity-50 pointer-events-none' : ''}`}
      ref={containerRef}
    >
      <div className="flex items-center justify-between px-1">
        <label className="text-[10px] font-black text-slate-700 dark:text-slate-200 uppercase tracking-wider">
          {label}
        </label>
        {values.length > 0 && (
          <span className="text-[10px] font-bold font-mono tabular-nums text-blue-600 dark:text-blue-400">
            {values.length} đã chọn
          </span>
        )}
      </div>
      <div
        ref={triggerRef}
        role="button"
        tabIndex={disabled ? -1 : 0}
        aria-expanded={isOpen}
        aria-label={label}
        title={values.length > 0 ? values.map(getLabel).join(', ') : placeholder}
        onClick={() => !disabled && setIsOpen((prev) => !prev)}
        onKeyDown={(e) => {
          if (!disabled && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            setIsOpen((prev) => !prev);
          }
        }}
        className={`w-full px-3 py-2 bg-slate-50 dark:bg-slate-800/60 border rounded-xl text-xs font-semibold flex items-center justify-between gap-2 transition-all min-h-[44px] lg:min-h-[40px] ${
          isOpen
            ? 'border-blue-500 ring-2 ring-blue-500/15 bg-white dark:bg-slate-900'
            : values.length > 0
            ? 'border-blue-300 dark:border-blue-700 bg-blue-50/40 dark:bg-blue-950/20'
            : 'border-slate-200 dark:border-slate-700'
        } ${disabled ? 'cursor-not-allowed' : 'cursor-pointer hover:border-slate-300 dark:hover:border-slate-600'}`}
      >
        <span
          className={`truncate ${
            values.length > 0 ? 'text-slate-900 dark:text-slate-100' : 'text-slate-400 dark:text-slate-500'
          }`}
        >
          {displayValue}
        </span>
        <span className="flex items-center gap-0.5 shrink-0">
          {values.length > 0 && !disabled && (
            <button
              type="button"
              aria-label={`Xóa lọc ${label}`}
              onClick={(e) => {
                e.stopPropagation();
                onChange([]);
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

      {typeof document !== 'undefined' && dropdownNode ? createPortal(dropdownNode, document.body) : dropdownNode}
    </div>
  );
};
