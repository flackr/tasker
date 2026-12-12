import type { SyncConflict, Task } from '@tasker/core';
import { sortTasksByCategory } from '@tasker/core/watch';
import { isPromptApiUsable, type PromptApiAvailability } from '../ai/categorizer';
import { escapeAttr, escapeHtml } from './html';

export interface ListViewProps {
  tasks: Task[];
  categoryOrder: string[];
  conflicts: SyncConflict[];
  hideCompleted: boolean;
  focusedUid: string | null;
  promptApiAvailability: PromptApiAvailability;
  autoCategorizeProgress: string | null;
  feedbackMessage: string | null;
}

export interface AddTaskModalProps {
  categoryOrder: string[];
}

export interface NewListModalProps {
  creating: boolean;
  error: string | null;
}

interface CategoryGroup {
  label: string;
  tasks: Task[];
}

function resolvePrimaryCategory(task: Task, categoryOrder: string[]): string {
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
  if (task.categories.length > 0) return task.categories[0];
  return 'Uncategorized';
}

function groupTasksByCategory(tasks: Task[], categoryOrder: string[]): CategoryGroup[] {
  const sorted = sortTasksByCategory(tasks, categoryOrder);
  const groups: CategoryGroup[] = [];
  const groupMap = new Map<string, CategoryGroup>();

  for (const task of sorted) {
    const label = resolvePrimaryCategory(task, categoryOrder);
    let group = groupMap.get(label);
    if (!group) {
      group = { label, tasks: [] };
      groupMap.set(label, group);
      groups.push(group);
    }
    group.tasks.push(task);
  }

  return groups;
}

/**
 * Renders the static skeleton for the List tab with separate persistent slots so
 * `#inline-add-slot` is mounted once and NEVER replaced during background
 * auto-categorization or sync renders.
 */
export function renderListShell(categoryOrder: string[]): string {
  return `
    <section class="panel list-panel" data-testid="list-panel">
      <div id="list-toolbar-slot"></div>
      <div id="inline-add-slot">
        ${renderInlineAddBar(categoryOrder)}
      </div>
      <div id="list-banners-slot"></div>
      <div id="task-groups-slot" class="category-groups" data-testid="task-list"></div>
    </section>

    <button
      type="button"
      id="add-task-fab"
      class="fab"
      data-testid="add-task-fab"
      aria-label="Add task"
      title="Add task"
    >
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M12 5V19M5 12H19" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" />
      </svg>
    </button>
  `;
}

export function renderInlineAddCategoryOptions(categoryOrder: string[]): string {
  return [
    '<option value="">Uncategorized</option>',
    ...categoryOrder.map(
      (cat) => `<option value="${escapeAttr(cat)}">${escapeHtml(cat)}</option>`,
    ),
  ].join('');
}

export function renderInlineAddBar(categoryOrder: string[]): string {
  return `
    <form id="inline-add-form" class="inline-add-row" data-testid="quick-add-form">
      <span class="inline-add-icon" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <path d="M8 3V13M3 8H13" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
        </svg>
      </span>
      <input
        id="inline-add-summary"
        class="inline-add-input"
        name="summary"
        type="text"
        placeholder="Add a task…"
        aria-label="New task"
        autocomplete="off"
        data-testid="inline-add-input"
      />
      <select
        id="inline-add-category"
        class="inline-add-category"
        name="category"
        aria-label="Category"
      >${renderInlineAddCategoryOptions(categoryOrder)}</select>
      <button type="submit" class="btn-compact inline-add-submit">Add</button>
    </form>
  `;
}

export function renderListToolbar({
  tasks,
  categoryOrder,
  hideCompleted,
  promptApiAvailability,
  autoCategorizeProgress,
}: ListViewProps): string {
  const visibleTasks = hideCompleted
    ? tasks.filter((t) => t.status !== 'COMPLETED')
    : tasks;
  const completedCount = tasks.filter((t) => t.status === 'COMPLETED').length;
  const uncategorizedCount = tasks.filter((t) => t.categories.length === 0).length;
  const canAutoCategorize = isPromptApiUsable(promptApiAvailability) && categoryOrder.length > 0;

  return `
    <div class="list-toolbar">
      <span class="list-count">${visibleTasks.length} ${visibleTasks.length === 1 ? 'item' : 'items'}</span>
      <div class="list-controls">
        ${
          canAutoCategorize && !autoCategorizeProgress && uncategorizedCount > 0
            ? `<button type="button" id="run-auto-categorize" class="btn-ghost btn-compact" data-testid="run-auto-categorize">Auto-categorize (${uncategorizedCount})</button>`
            : ''
        }
        ${
          completedCount > 0
            ? `<button type="button" id="clear-completed-btn" class="btn-danger-outline btn-compact" data-testid="clear-completed-btn">Clear done (${completedCount})</button>`
            : ''
        }
        <label class="toggle-label">
          <input type="checkbox" id="toggle-hide-completed" ${hideCompleted ? 'checked' : ''} />
          <span>Hide done (${completedCount})</span>
        </label>
      </div>
    </div>
  `;
}

export function renderListBanners({
  autoCategorizeProgress,
  feedbackMessage,
  conflicts,
}: ListViewProps): string {
  return `
    ${
      autoCategorizeProgress
        ? `<div class="ai-progress-banner" role="status" data-testid="ai-progress-banner">
            <span>${escapeHtml(autoCategorizeProgress)}</span>
            <button type="button" id="stop-auto-categorize" class="btn-ghost btn-compact">Stop</button>
          </div>`
        : ''
    }
    ${
      feedbackMessage
        ? `<div class="feedback-banner" role="status" data-testid="feedback-banner">
            <span>${escapeHtml(feedbackMessage)}</span>
            <button type="button" id="dismiss-feedback" class="btn-ghost btn-compact" aria-label="Dismiss message">Dismiss</button>
          </div>`
        : ''
    }
    ${conflicts.length > 0 ? renderConflictBanners(conflicts) : ''}
  `;
}

export function renderTaskGroups({
  tasks,
  categoryOrder,
  hideCompleted,
  focusedUid,
}: ListViewProps): string {
  const visibleTasks = hideCompleted
    ? tasks.filter((t) => t.status !== 'COMPLETED')
    : tasks;
  const groups = groupTasksByCategory(visibleTasks, categoryOrder);

  return groups.length > 0
    ? groups.map((group) => renderCategoryGroup(group, focusedUid)).join('')
    : '<p class="empty">No items in this list yet. Type above to add one.</p>';
}

export function renderAddTaskModal({ categoryOrder }: AddTaskModalProps): string {
  const categoryOptions = renderInlineAddCategoryOptions(categoryOrder);

  return `
    <div class="modal-backdrop" id="add-task-backdrop" data-testid="add-task-modal">
      <div class="panel modal-card" role="dialog" aria-modal="true" aria-labelledby="add-task-title">
        <div class="panel-header">
          <h2 id="add-task-title">Add Task</h2>
          <button type="button" class="btn-ghost" id="add-task-close-x" aria-label="Close">Close</button>
        </div>
        <form id="add-task-modal-form" class="stack-form" data-testid="add-task-modal-form">
          <label>
            <span>Task</span>
            <input
              id="modal-add-summary"
              name="summary"
              type="text"
              required
              placeholder="What needs to be done?"
              aria-label="Task title"
            />
          </label>
          <label>
            <span>Category</span>
            <select name="category" aria-label="Task category">${categoryOptions}</select>
          </label>
          <label>
            <span>Notes <small class="muted">(optional)</small></span>
            <textarea name="description" rows="2" placeholder="Optional details…"></textarea>
          </label>
          <label>
            <span>Priority <small class="muted">(0 none, 1 high – 9 low)</small></span>
            <input name="priority" type="number" min="0" max="9" value="0" />
          </label>
          <div class="actions">
            <button type="submit">Add task</button>
            <button type="button" class="btn-secondary" id="add-task-cancel">Cancel</button>
          </div>
        </form>
      </div>
    </div>
  `;
}

export function renderNewListModal({ creating, error }: NewListModalProps): string {
  return `
    <div class="modal-backdrop" id="new-list-backdrop" data-testid="new-list-modal">
      <div class="panel modal-card" role="dialog" aria-modal="true" aria-labelledby="new-list-title">
        <div class="panel-header">
          <h2 id="new-list-title">New Task List</h2>
          <button type="button" class="btn-ghost" id="new-list-close-x" aria-label="Close" ${creating ? 'disabled' : ''}>Close</button>
        </div>
        <form id="new-list-form" class="stack-form" data-testid="new-list-form">
          <label>
            <span>List name</span>
            <input
              id="new-list-name"
              name="name"
              type="text"
              required
              placeholder="e.g. Groceries, Packing, Home"
              aria-label="List name"
              data-testid="new-list-name"
              ${creating ? 'disabled' : ''}
            />
          </label>
          ${error ? `<p class="form-error" role="alert" data-testid="new-list-error">${escapeHtml(error)}</p>` : ''}
          <div class="actions">
            <button type="submit" data-testid="create-list-submit" ${creating ? 'disabled' : ''}>
              ${creating ? 'Creating…' : 'Create list'}
            </button>
            <button type="button" class="btn-secondary" id="new-list-cancel" ${creating ? 'disabled' : ''}>Cancel</button>
          </div>
        </form>
      </div>
    </div>
  `;
}

export function renderImportMarkdownModal(): string {
  const example = [
    '- Produce',
    '  - [ ] Apples',
    '  - [x] Bananas',
    '- Dairy',
    '  - [ ] Milk',
  ].join('\n');

  return `
    <div class="modal-backdrop" id="import-backdrop" data-testid="import-modal">
      <div class="panel modal-card" role="dialog" aria-modal="true" aria-labelledby="import-modal-title">
        <div class="panel-header">
          <h2 id="import-modal-title">Import Markdown</h2>
          <button type="button" class="btn-ghost" id="import-close-x" aria-label="Close">Close</button>
        </div>
        <div class="stack-form">
          <label>
            <span>Markdown checklist</span>
            <textarea
              id="import-markdown-input"
              class="import-textarea"
              rows="8"
              placeholder="${escapeAttr(example)}"
              aria-label="Markdown checklist"
              data-testid="import-markdown-input"
            ></textarea>
          </label>
          <p class="import-preview muted" id="import-preview" data-testid="import-preview">
            Paste checkboxes (- [ ] Item). Optional top-level bullets with indented sublists set categories.
          </p>
          <div class="actions">
            <button type="button" id="import-add-btn" data-testid="import-add-btn" disabled>Add items</button>
            <button type="button" id="import-replace-btn" class="btn-danger" data-testid="import-replace-btn" disabled>Replace list</button>
            <button type="button" id="import-cancel-btn" class="btn-secondary">Cancel</button>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderConflictBanners(conflicts: SyncConflict[]): string {
  return `
    <div class="conflict-list" data-testid="conflict-banner">
      ${conflicts
        .map(
          (c) => `
        <div class="conflict-card" data-conflict-uid="${escapeAttr(c.uid)}">
          <div class="conflict-header">
            <strong>Sync conflict: ${escapeHtml(c.local.summary)}</strong>
            <span class="muted">Updated on another device while you were offline</span>
          </div>
          <div class="conflict-diff">
            <div>
              <span class="diff-label">Your version</span>
              <p>${escapeHtml(c.local.summary)} (${escapeHtml(c.local.status)})</p>
            </div>
            <div>
              <span class="diff-label">Server version</span>
              <p>${escapeHtml(c.server.summary)} (${escapeHtml(c.server.status)})</p>
            </div>
          </div>
          <div class="actions">
            <button type="button" class="btn-primary" data-resolve-conflict="local" data-uid="${escapeAttr(c.uid)}">Keep Local</button>
            <button type="button" class="btn-secondary" data-resolve-conflict="server" data-uid="${escapeAttr(c.uid)}">Keep Server</button>
          </div>
        </div>`,
        )
        .join('')}
    </div>
  `;
}

function renderCategoryGroup(group: CategoryGroup, focusedUid: string | null): string {
  return `
    <div class="category-group" data-category="${escapeAttr(group.label)}">
      <h3 class="category-heading">${escapeHtml(group.label)}</h3>
      <ul class="task-list">
        ${group.tasks.map((task) => renderTaskItem(task, task.uid === focusedUid)).join('')}
      </ul>
    </div>
  `;
}

function renderTaskItem(task: Task, isFocused: boolean): string {
  const completed = task.status === 'COMPLETED';
  const classes = [
    'task',
    completed ? 'completed' : '',
    task.dirty ? 'dirty' : '',
    isFocused ? 'focused' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const notes = task.description
    ? `<span class="task-notes">${escapeHtml(task.description)}</span>`
    : '';
  const dirtyTag = task.dirty
    ? '<span class="dirty-dot" title="Pending sync">Pending</span>'
    : '';

  const mainContent = isFocused
    ? `<div class="task-main">
        <input
          type="text"
          class="task-inline-input"
          data-inline-uid="${escapeAttr(task.uid)}"
          value="${escapeAttr(task.summary)}"
          aria-label="Edit task title"
        />
        ${notes}
      </div>`
    : `<button
        type="button"
        class="task-body"
        data-focus-uid="${escapeAttr(task.uid)}"
      >
        <span class="task-summary">${escapeHtml(task.summary)}</span>
        ${notes}
      </button>`;

  return `
    <li class="${classes}" data-task-uid="${escapeAttr(task.uid)}">
      <input
        type="checkbox"
        class="task-checkbox"
        data-toggle-uid="${escapeAttr(task.uid)}"
        ${completed ? 'checked' : ''}
        aria-label="Mark ${escapeAttr(task.summary)} as completed"
      />
      ${mainContent}
      <div class="task-meta">
        ${dirtyTag}
        <div class="task-actions">
          <button
            type="button"
            class="task-icon-btn"
            data-edit-uid="${escapeAttr(task.uid)}"
            aria-label="Edit ${escapeAttr(task.summary)}"
            title="Edit"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M11.3 2.7a1.5 1.5 0 0 1 2.1 2.1L5.6 12.6 2.5 13.5l.9-3.1 7.9-7.7Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
          <button
            type="button"
            class="task-icon-btn task-icon-btn-danger"
            data-delete-uid="${escapeAttr(task.uid)}"
            aria-label="Delete ${escapeAttr(task.summary)}"
            title="Delete"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M4 4L12 12M12 4L4 12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
            </svg>
          </button>
        </div>
      </div>
    </li>
  `;
}
