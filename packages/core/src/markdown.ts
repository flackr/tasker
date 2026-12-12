import type { Task } from './types.js';
import { sortTasksByCategory } from './watch/categories.js';

export interface ParsedMarkdownTask {
  summary: string;
  completed: boolean;
  category?: string;
}

export interface MarkdownImportTaskCreate {
  summary: string;
  completed: boolean;
  categories: string[];
}

export interface MarkdownImportPlan {
  toCreate: MarkdownImportTaskCreate[];
  toUpdate: Task[];
  toDelete: Task[];
  unchangedCount: number;
  newCategories: string[];
}

export interface PlanMarkdownImportOptions {
  mode: 'add' | 'replace';
  categoryOrder?: string[];
}

function expandIndent(prefix: string): number {
  let count = 0;
  for (let i = 0; i < prefix.length; i++) {
    count += prefix[i] === '\t' ? 2 : 1;
  }
  return count;
}

function cleanCategoryLabel(raw: string): string {
  let label = raw.trim();
  // Strip optional markdown bold/italic wrappers like **Produce** or __Produce__
  label = label.replace(/^(\*\*|__)(.+)\1$/, '$2').trim();
  // Strip optional trailing colon like "Produce:"
  label = label.replace(/:+$/, '').trim();
  return label;
}

function normalizeKey(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function resolveCanonicalCategory(
  category: string,
  categoryOrder: string[],
): string {
  const target = category.trim().toLowerCase();
  for (const existing of categoryOrder) {
    if (existing.trim().toLowerCase() === target) {
      return existing;
    }
  }
  return category.trim();
}

function resolvePrimaryCategory(task: Task, categoryOrder: string[]): string | null {
  if (task.categories.length === 0) return null;
  const normalizedOrder = categoryOrder.map((c) => c.trim().toLowerCase());
  let bestIdx = normalizedOrder.length;
  let bestLabel = '';

  for (const cat of task.categories) {
    const idx = normalizedOrder.indexOf(cat.trim().toLowerCase());
    if (idx !== -1 && idx < bestIdx) {
      bestIdx = idx;
      bestLabel = categoryOrder[idx];
    }
  }

  if (bestLabel) return bestLabel;
  return task.categories[0].trim() || null;
}

/**
 * Parses a Markdown checkbox list into structured task items.
 *
 * Supported formats:
 * - Flat checklists:
 *   `- [ ] Apples`
 *   `- [x] Milk`
 * - Top-level non-checkable category bullets with indented checkbox sublists:
 *   `- Produce`
 *   `  - [ ] Apples`
 *   `  - [x] Bananas`
 * - Markdown headings (`# Produce`, `## Dairy`) followed by checkbox items.
 */
export function parseMarkdownTasks(markdown: string): ParsedMarkdownTask[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const results: ParsedMarkdownTask[] = [];

  let headingCategory: string | null = null;
  let bulletCategory: string | null = null;
  let bulletCategoryIndent = -1;

  for (const rawLine of lines) {
    if (!rawLine.trim()) {
      continue;
    }

    // Markdown heading (# Category, ## Category, etc.)
    const headingMatch = /^\s*#{1,6}\s+(.+?)\s*#*$/.exec(rawLine);
    if (headingMatch) {
      const label = cleanCategoryLabel(headingMatch[1]);
      headingCategory = label || null;
      bulletCategory = null;
      bulletCategoryIndent = -1;
      continue;
    }

    // Checkbox list item: optional indent, bullet (-, *, +), [ ] / [x] / [X], summary
    const checkboxMatch = /^([ \t]*)[-*+]\s+\[([ xX])\]\s*(.*)$/.exec(rawLine);
    if (checkboxMatch) {
      const indent = expandIndent(checkboxMatch[1]);
      const completed = checkboxMatch[2].toLowerCase() === 'x';
      const summary = checkboxMatch[3].trim();
      if (!summary) {
        continue;
      }

      let category: string | undefined;
      if (bulletCategory !== null && indent > bulletCategoryIndent) {
        category = bulletCategory;
      } else {
        // Returned to same or shallower indent than the last bullet category
        bulletCategory = null;
        bulletCategoryIndent = -1;
        if (headingCategory !== null) {
          category = headingCategory;
        }
      }

      results.push({
        summary,
        completed,
        ...(category ? { category } : {}),
      });
      continue;
    }

    // Non-checkable bullet item (acts as category header for indented checkbox sublists)
    const bulletMatch = /^([ \t]*)[-*+]\s+(.+)$/.exec(rawLine);
    if (bulletMatch) {
      const indent = expandIndent(bulletMatch[1]);
      const label = cleanCategoryLabel(bulletMatch[2]);
      if (label) {
        bulletCategory = label;
        bulletCategoryIndent = indent;
      }
      continue;
    }
  }

  return results;
}

/**
 * Serializes tasks to a clean Markdown checkbox list.
 * Categorized tasks are emitted under top-level non-checkable category bullets
 * with 2-space indented checkbox sublists; uncategorized tasks are emitted as
 * top-level checkboxes so categories remain optional and lossless on round-trip.
 */
export function serializeTasksToMarkdown(
  tasks: Task[],
  categoryOrder: string[] = [],
): string {
  if (tasks.length === 0) return '';

  const sorted = sortTasksByCategory(tasks, categoryOrder);
  const groups: Array<{ category: string | null; tasks: Task[] }> = [];
  const groupMap = new Map<string, { category: string | null; tasks: Task[] }>();

  for (const task of sorted) {
    const category = resolvePrimaryCategory(task, categoryOrder);
    const key = category === null ? '__uncategorized__' : `cat:${category.toLowerCase()}`;
    let group = groupMap.get(key);
    if (!group) {
      group = { category, tasks: [] };
      groupMap.set(key, group);
      groups.push(group);
    }
    group.tasks.push(task);
  }

  const lines: string[] = [];
  for (const group of groups) {
    if (group.category !== null) {
      lines.push(`- ${group.category}`);
      for (const task of group.tasks) {
        const mark = task.status === 'COMPLETED' ? 'x' : ' ';
        lines.push(`  - [${mark}] ${task.summary}`);
      }
    } else {
      for (const task of group.tasks) {
        const mark = task.status === 'COMPLETED' ? 'x' : ' ';
        lines.push(`- [${mark}] ${task.summary}`);
      }
    }
  }

  return lines.join('\n');
}

/**
 * Plans a Markdown import against existing tasks, matching existing tasks by
 * normalized summary so matched tasks keep their UID, raw ICS, notes, and metadata
 * rather than being deleted and recreated.
 *
 * - In `'add'` mode: unmatched existing tasks are kept intact (`toDelete` is empty).
 * - In `'replace'` mode: unmatched existing tasks are placed in `toDelete`.
 */
export function planMarkdownImport(
  existingTasks: Task[],
  parsedItems: ParsedMarkdownTask[],
  options: PlanMarkdownImportOptions,
): MarkdownImportPlan {
  const categoryOrder = options.categoryOrder ?? [];
  const existingPool = new Map<string, Task[]>();

  for (const task of existingTasks) {
    const key = normalizeKey(task.summary);
    const bucket = existingPool.get(key);
    if (bucket) {
      bucket.push(task);
    } else {
      existingPool.set(key, [task]);
    }
  }

  const toCreate: MarkdownImportTaskCreate[] = [];
  const toUpdate: Task[] = [];
  let unchangedCount = 0;

  const knownCategoriesLower = new Set(
    categoryOrder.map((c) => c.trim().toLowerCase()),
  );
  const newCategories: string[] = [];

  for (const item of parsedItems) {
    const canonicalCategory = item.category
      ? resolveCanonicalCategory(item.category, categoryOrder)
      : undefined;

    if (canonicalCategory) {
      const lower = canonicalCategory.toLowerCase();
      if (!knownCategoriesLower.has(lower)) {
        knownCategoriesLower.add(lower);
        newCategories.push(canonicalCategory);
      }
    }

    const key = normalizeKey(item.summary);
    const bucket = existingPool.get(key);
    const matched = bucket && bucket.length > 0 ? bucket.shift()! : undefined;

    if (matched) {
      const nextStatus: Task['status'] = item.completed ? 'COMPLETED' : 'NEEDS-ACTION';
      const nextCategories = canonicalCategory
        ? [canonicalCategory]
        : matched.categories.slice();
      const categoriesChanged =
        nextCategories.length !== matched.categories.length ||
        nextCategories.some((c, idx) => c !== matched.categories[idx]);
      const statusChanged = matched.status !== nextStatus;
      const summaryChanged = matched.summary !== item.summary;

      if (statusChanged || categoriesChanged || summaryChanged) {
        toUpdate.push({
          ...matched,
          summary: item.summary,
          status: nextStatus,
          percentComplete: item.completed ? 100 : 0,
          completedAt: item.completed ? matched.completedAt : undefined,
          categories: nextCategories,
        });
      } else {
        unchangedCount += 1;
      }
    } else {
      toCreate.push({
        summary: item.summary,
        completed: item.completed,
        categories: canonicalCategory ? [canonicalCategory] : [],
      });
    }
  }

  const toDelete: Task[] = [];
  if (options.mode === 'replace') {
    for (const remaining of existingPool.values()) {
      for (const task of remaining) {
        toDelete.push(task);
      }
    }
  }

  return {
    toCreate,
    toUpdate,
    toDelete,
    unchangedCount,
    newCategories,
  };
}
