import { CheckItem, CheckStatus, MaterialIQC } from '../../types.js';

export const MATERIAL_CENTRIC_INSPECTION_TYPES = new Set([
  'IQC',
  'SQC_VT',
  'SQC_MAT',
]);

export function isMaterialCentricInspectionType(type?: string | null): boolean {
  const key = String(type || '').trim().toUpperCase();
  return MATERIAL_CENTRIC_INSPECTION_TYPES.has(key);
}

/**
 * Determine whether a checklist item appears to be an untouched template placeholder
 * (status is PENDING/empty and no notes, images, or NCR attached).
 */
export function isUnassessedCheckItem(item: any): boolean {
  if (!item || typeof item !== 'object') return true;
  const st = String(item.status || CheckStatus.PENDING).trim().toUpperCase();
  const hasNotes = Boolean(String(item.notes || '').trim());
  const hasImages = Array.isArray(item.images) && item.images.length > 0;
  const hasNcr = Boolean(item.ncr && typeof item.ncr === 'object' && Object.keys(item.ncr).length > 0);
  return (st === '' || st === CheckStatus.PENDING) && !hasNotes && !hasImages && !hasNcr;
}

/**
 * Normalize items inside each material when loading into the form.
 * Existing saved items default to selected (isSelected !== false).
 */
export function normalizeMaterialItemsForForm(items?: CheckItem[]): CheckItem[] {
  if (!Array.isArray(items)) return [];
  return items.map((item) => ({
    ...item,
    isSelected: item?.isSelected !== false,
  }));
}

/**
 * Normalize materials list when loading or recovering a draft in IQC / SQC-VT forms.
 */
export function normalizeMaterialsForForm(materials?: MaterialIQC[]): MaterialIQC[] {
  if (!Array.isArray(materials)) return [];
  return materials.map((mat) => ({
    ...mat,
    items: normalizeMaterialItemsForForm(mat?.items),
  }));
}

/**
 * Filter a material's checklist items to ONLY selected items (isSelected !== false)
 * and strip the transient UI flag `isSelected` before saving.
 */
export function sanitizeSelectedMaterialItemsForSave(items?: CheckItem[]): CheckItem[] {
  if (!Array.isArray(items)) return [];
  const result: CheckItem[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.isSelected === false) continue;
    const { isSelected: _transientSelected, ...cleanItem } = item as CheckItem & { isSelected?: boolean };
    result.push(cleanItem);
  }
  return result;
}

/**
 * Build selected criteria list when a user picks a material group ("Chủng loại").
 * All criteria matching that category start pre-selected (isSelected: true) so QC can uncheck unused ones.
 */
export function buildGroupTemplateItems(
  templateList: CheckItem[] | undefined,
  categoryValue: string | null | undefined
): CheckItem[] {
  const targetCat = String(categoryValue || '').trim();
  if (!targetCat || !Array.isArray(templateList) || templateList.length === 0) return [];
  const normTarget = targetCat.toLowerCase();
  return templateList
    .filter((i) => String(i?.category || '').trim().toLowerCase() === normTarget)
    .map((i, idx) => ({
      ...i,
      id: `chk_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 9)}`,
      status: CheckStatus.PENDING,
      notes: '',
      images: [],
      isSelected: true,
    }));
}

/**
 * Merge missing template criteria for a material's category without overwriting
 * existing checked/assessed items (useful when editing an older report or re-adding unchecked items).
 */
export function mergeMissingGroupTemplateItems(
  existingItems: CheckItem[] | undefined,
  templateList: CheckItem[] | undefined,
  categoryValue: string | null | undefined
): CheckItem[] {
  const current = Array.isArray(existingItems) ? [...existingItems] : [];
  const targetCat = String(categoryValue || '').trim().toLowerCase();
  if (!targetCat || !Array.isArray(templateList)) return current;

  const existingLabels = new Set(
    current.map((it) => String(it?.label || it?.name || '').trim().toLowerCase()).filter(Boolean)
  );

  const missing = templateList
    .filter((t) => String(t?.category || '').trim().toLowerCase() === targetCat)
    .filter((t) => {
      const key = String(t?.label || t?.name || '').trim().toLowerCase();
      return !key || !existingLabels.has(key);
    })
    .map((t, idx) => ({
      ...t,
      id: `chk_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 9)}`,
      status: CheckStatus.PENDING,
      notes: '',
      images: [],
      isSelected: true,
    }));

  return [...current, ...missing];
}

/**
 * Sanitize an entire inspection payload before saving (used on both client form submit and server-side saveInspection).
 * For IQC / SQC_VT / SQC_MAT:
 *  - Filters each material's `items` to only selected items (`isSelected !== false`) and strips `isSelected`.
 *  - Strips redundant/leftover top-level `items` template dump when `materials.length > 0` or when top-level items are unassessed.
 */
export function sanitizeMaterialInspectionPayloadForSave<T extends Record<string, any>>(payload: T): T {
  if (!payload || typeof payload !== 'object') return payload;
  if (!isMaterialCentricInspectionType(payload.type)) return payload;

  const nextMaterials = Array.isArray(payload.materials)
    ? payload.materials.map((mat: any) => ({
        ...mat,
        items: sanitizeSelectedMaterialItemsForSave(mat?.items),
      }))
    : payload.materials;

  const topItems = Array.isArray(payload.items) ? payload.items : [];
  const hasMaterials = Array.isArray(nextMaterials) && nextMaterials.length > 0;
  const isAllUnassessedTopItems =
    topItems.length > 0 && topItems.every((it: any) => isUnassessedCheckItem(it));

  const nextItems = hasMaterials || isAllUnassessedTopItems ? [] : topItems;

  return {
    ...payload,
    materials: nextMaterials,
    items: nextItems,
  };
}

/**
 * Resolve which top-level `inspection.items` should be displayed in Detail & PDF views.
 * For IQC / SQC_VT / SQC_MAT:
 *  - When `materials` exist, hide top-level `items` (prevents showing the 128-row common template dump)
 *    while preserving all items inside each material (`mat.items`).
 *  - If no `materials` exist yet and `items` is purely an untouched template dump (all PENDING, no notes/images), hide it as well.
 */
export function resolveDisplayTopLevelItems(inspection?: {
  type?: string;
  materials?: any[];
  items?: any[];
} | null): CheckItem[] {
  if (!inspection) return [];
  const topItems = Array.isArray(inspection.items) ? inspection.items : [];
  if (topItems.length === 0) return [];

  if (isMaterialCentricInspectionType(inspection.type)) {
    const hasMaterials = Array.isArray(inspection.materials) && inspection.materials.length > 0;
    if (hasMaterials) {
      return [];
    }
    const isAllUnassessed = topItems.every((it: any) => isUnassessedCheckItem(it));
    if (isAllUnassessed) {
      return [];
    }
  }

  return topItems;
}

/**
 * Match a raw category/group string (e.g. from PO/ERP material lookup) against the
 * configured template groups from Settings (case-insensitive). Returns the exact Settings
 * group label on match, or '' so the Combobox displays "Chọn chủng loại..." cleanly.
 */
export function resolveMatchedTemplateCategory(
  rawCategory: string | null | undefined,
  templateGroups: string[]
): string {
  const clean = String(rawCategory || '').trim();
  if (!clean || !Array.isArray(templateGroups) || templateGroups.length === 0) return '';
  const norm = clean.toLowerCase();
  const matched = templateGroups.find((g) => String(g || '').trim().toLowerCase() === norm);
  return matched || '';
}

