import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Search, X, Check } from 'lucide-react';

export interface ComboboxOption<T extends string = string> {
  value: T;
  label: string;
  description?: string;
}

interface ComboboxProps<T extends string = string> {
  value: T | null;
  onChange: (value: T | null) => void;
  options: ComboboxOption<T>[];
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  disabled?: boolean;
  allowClear?: boolean;
  name?: string;
  className?: string;
  ariaLabel?: string;
}

function normalizeVietnamese(str: string): string {
  return str
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .trim();
}

export function Combobox<T extends string = string>({
  value,
  onChange,
  options,
  placeholder = 'Chọn...',
  searchPlaceholder = 'Tìm nhanh...',
  emptyText = 'Không tìm thấy kết quả',
  disabled = false,
  allowClear = true,
  name,
  className = '',
  ariaLabel,
}: ComboboxProps<T>) {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [coords, setCoords] = useState<{
    top: number;
    left: number;
    width: number;
    maxHeight: number;
    openUpward: boolean;
  } | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);

  const selectedOption = useMemo(
    () => (value !== null ? options.find((opt) => opt.value === value) || null : null),
    [options, value]
  );

  const filteredOptions = useMemo(() => {
    if (!query.trim()) return options;
    const normQuery = normalizeVietnamese(query);
    return options.filter((opt) => {
      const normLabel = normalizeVietnamese(opt.label);
      const normVal = normalizeVietnamese(opt.value);
      const normDesc = opt.description ? normalizeVietnamese(opt.description) : '';
      return normLabel.includes(normQuery) || normVal.includes(normQuery) || normDesc.includes(normQuery);
    });
  }, [options, query]);

  const updatePosition = useCallback(() => {
    if (!triggerRef.current || typeof window === 'undefined') return;
    const rect = triggerRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 8;

    const minWidth = Math.min(Math.max(rect.width, 240), vw - margin * 2);
    const left = Math.max(margin, Math.min(rect.left, vw - minWidth - margin));

    const spaceBelow = vh - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const openUpward = spaceBelow < 240 && spaceAbove > spaceBelow;
    const availableHeight = Math.max(180, Math.min(320, openUpward ? spaceAbove - 6 : spaceBelow - 6));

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

    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        containerRef.current &&
        !containerRef.current.contains(target) &&
        (!dropdownRef.current || !dropdownRef.current.contains(target))
      ) {
        setIsOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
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

  const handleToggleOpen = () => {
    if (disabled) return;
    setIsOpen((prev) => !prev);
  };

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
        <div className="p-2 border-b border-slate-100 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/40 shrink-0">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={searchPlaceholder}
              className="w-full min-h-[44px] lg:min-h-[36px] pl-8 pr-10 lg:pr-7 py-2 lg:py-1.5 text-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="absolute right-1 top-1/2 -translate-y-1/2 min-w-[36px] min-h-[36px] lg:min-w-[28px] lg:min-h-[28px] flex items-center justify-center rounded text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                aria-label="Xóa từ khóa lọc"
              >
                <X className="w-4 h-4 lg:w-3.5 lg:h-3.5" />
              </button>
            )}
          </div>
        </div>

        <div className="overflow-y-auto flex-1 p-1 scrollbar-thin">
          {filteredOptions.length === 0 ? (
            <div className="px-3 py-4 text-center text-xs text-slate-500 dark:text-slate-400">
              {emptyText}
            </div>
          ) : (
            filteredOptions.map((opt) => {
              const isSelected = opt.value === value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => {
                    if (isSelected) {
                      if (allowClear) onChange(null);
                    } else {
                      onChange(opt.value);
                    }
                    setIsOpen(false);
                    setQuery('');
                  }}
                  className={`w-full min-h-[44px] lg:min-h-[36px] flex items-center justify-between gap-2 px-3 py-2.5 lg:py-2 text-sm rounded-md text-left transition-colors ${
                    isSelected
                      ? 'bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 font-semibold'
                      : 'text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="whitespace-normal break-words leading-snug">{opt.label}</div>
                    {opt.description && (
                      <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                        {opt.description}
                      </div>
                    )}
                  </div>
                  {isSelected && <Check className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />}
                </button>
              );
            })
          )}
        </div>
      </div>
    ) : null;

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      {name && <input type="hidden" name={name} value={value ?? ''} />}
      <div className="relative flex items-center">
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          aria-label={ariaLabel || placeholder}
          aria-expanded={isOpen}
          onClick={handleToggleOpen}
          className={`w-full min-h-[44px] lg:min-h-[40px] flex items-center justify-between gap-2 px-3 py-2 text-xs font-semibold bg-slate-50 dark:bg-slate-800/60 border rounded-xl text-left transition-colors focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600 ${
            isOpen
              ? 'border-blue-500 bg-white dark:bg-slate-900'
              : value !== null
              ? 'border-blue-300 dark:border-blue-700 bg-blue-50/40 dark:bg-blue-950/20'
              : 'border-slate-200 dark:border-slate-700'
          } ${disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer hover:border-slate-300 dark:hover:border-slate-600'}`}
        >
          <span
            className={`truncate ${
              selectedOption
                ? 'text-slate-900 dark:text-slate-100 font-semibold'
                : 'text-slate-400 dark:text-slate-500'
            }`}
          >
            {selectedOption ? selectedOption.label : placeholder}
          </span>
          <span className="flex items-center gap-0.5 shrink-0">
            {allowClear && value !== null && !disabled && (
              <span
                role="button"
                tabIndex={-1}
                aria-label="Xóa lựa chọn"
                onClick={(e) => {
                  e.stopPropagation();
                  onChange(null);
                  setQuery('');
                }}
                className="w-7 h-7 inline-flex items-center justify-center rounded-md hover:bg-red-50 dark:hover:bg-red-950/40 text-slate-400 hover:text-red-600 transition-colors"
              >
                <X className="w-3.5 h-3.5" />
              </span>
            )}
            <ChevronDown
              className={`w-4 h-4 text-slate-400 transition-transform ${isOpen ? 'rotate-180 text-blue-600 dark:text-blue-400' : ''}`}
            />
          </span>
        </button>
      </div>

      {typeof document !== 'undefined' && dropdownNode ? createPortal(dropdownNode, document.body) : dropdownNode}
    </div>
  );
}
