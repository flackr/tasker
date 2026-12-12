import '@fontsource/inter/latin-400.css';
import '@fontsource/inter/latin-500.css';
import '@fontsource/inter/latin-600.css';
import '@fontsource/inter/latin-700.css';
import './style.css';
import {
  createCalDavClient,
  createWebDavClient,
  parseMarkdownTasks,
  planMarkdownImport,
  serializeTasksToMarkdown,
  SyncEngine,
  type CalendarInfo,
  type Credentials,
  type SyncConflict,
  type Task,
} from '@tasker/core';
import {
  categorizeUncategorizedTasks,
  checkPromptApiAvailability,
  isPromptApiUsable,
  type PromptApiAvailability,
} from './ai/categorizer';
import {
  clearCredentials,
  createRemoteConfig,
  fetchRemoteConfig,
  loadCredentials,
  saveCredentials,
} from './auth';
import {
  IndexedDbSyncStorage,
  loadAutoCategorize,
  loadCategoryOrder,
  loadTaskerConfig,
  saveAutoCategorize,
  saveCategoryOrder,
  saveTaskerConfig,
} from './db/storage';
import { registerServiceWorker, requestBackgroundFlush } from './sw-register';
import { escapeAttr, escapeHtml } from './ui/html';
import { renderCategoryManager } from './ui/category-manager';
import {
  renderAddTaskModal,
  renderImportMarkdownModal,
  renderInlineAddCategoryOptions,
  renderListBanners,
  renderListShell,
  renderListToolbar,
  renderNewListModal,
  renderTaskGroups,
} from './ui/list-view';
import { renderSettingsView } from './ui/settings-view';
import { renderTaskEditor } from './ui/task-editor';

type ActiveTab = 'list' | 'categories' | 'settings';
type ConnectionState = 'idle' | 'connecting' | 'connected' | 'error' | 'offline';

interface AppState {
  tab: ActiveTab;
  credentials?: Credentials;
  calendars: CalendarInfo[];
  tasks: Task[];
  categoryOrder: string[];
  pendingCount: number;
  conflicts: SyncConflict[];
  statusMessage: string;
  connectionState: ConnectionState;
  isOnline: boolean;
  hideCompleted: boolean;
  focusedUid: string | null;
  editingUid: string | null;
  confirmingDelete: boolean;
  renamingCategoryIndex: number | null;
  autoCategorize: boolean;
  promptApiAvailability: PromptApiAvailability;
  autoCategorizeProgress: string | null;
  missingConfigPath: string | null;
  creatingConfig: boolean;
  drawerOpen: boolean;
  addingTask: boolean;
  importingMarkdown: boolean;
  creatingListModal: boolean;
  creatingListBusy: boolean;
  creatingListError: string | null;
  feedbackMessage: string | null;
}

const appRoot = document.querySelector<HTMLDivElement>('#app');
if (!appRoot) throw new Error('App root not found');

const storage = new IndexedDbSyncStorage();
let syncEngine: SyncEngine | null = null;
let syncInFlight = false;
let syncQueued = false;
let syncQueuedForce = false;
let autoCategorizeAbort: AbortController | null = null;
let autoCategorizeQueued = false;
let categoryWriteChain: Promise<void> = Promise.resolve();
const attemptedAutoCategorizeUids = new Set<string>();

// Persistent DOM shell & slot tracking so background updates never replace active inputs/modals
let shellMounted = false;
let headerSlot: HTMLDivElement | null = null;
let offlineSlot: HTMLDivElement | null = null;
let mainSlot: HTMLElement | null = null;
let drawerSlot: HTMLDivElement | null = null;
let modalSlot: HTMLDivElement | null = null;
let renderedMainMode: string | null = null;
let renderedCategoryKey = '';
let renderedModalKey = '';

const state: AppState = {
  tab: 'settings',
  calendars: [],
  tasks: [],
  categoryOrder: [],
  pendingCount: 0,
  conflicts: [],
  statusMessage: 'Enter your Nextcloud credentials to load tasks.',
  connectionState: 'idle',
  isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
  hideCompleted: false,
  focusedUid: null,
  editingUid: null,
  confirmingDelete: false,
  renamingCategoryIndex: null,
  autoCategorize: false,
  promptApiAvailability: 'unsupported',
  autoCategorizeProgress: null,
  missingConfigPath: null,
  creatingConfig: false,
  drawerOpen: false,
  addingTask: false,
  importingMarkdown: false,
  creatingListModal: false,
  creatingListBusy: false,
  creatingListError: null,
  feedbackMessage: null,
};

function createEngine(credentials: Credentials): SyncEngine {
  const client = createCalDavClient(credentials);
  return new SyncEngine(client, storage);
}

async function refreshLocalState(): Promise<void> {
  state.categoryOrder = await loadCategoryOrder(state.credentials?.calendarHref);
  state.autoCategorize = await loadAutoCategorize();
  state.calendars = await storage.calendars.getAllCalendars();
  state.pendingCount = (await storage.queue.list()).length;
  if (state.credentials?.calendarHref) {
    state.tasks = await storage.tasks.getTasksByCalendar(state.credentials.calendarHref);
  } else {
    state.tasks = [];
  }
}

async function switchCalendar(
  calendarHref: string,
  options: { forceSync?: boolean; openListTab?: boolean } = {},
): Promise<void> {
  if (!state.credentials || !calendarHref) return;
  autoCategorizeAbort?.abort();
  autoCategorizeAbort = null;
  autoCategorizeQueued = false;
  state.autoCategorizeProgress = null;
  attemptedAutoCategorizeUids.clear();
  state.drawerOpen = false;
  state.addingTask = false;
  state.importingMarkdown = false;
  state.creatingListModal = false;
  state.creatingListBusy = false;
  state.creatingListError = null;
  state.feedbackMessage = null;
  state.focusedUid = null;
  state.editingUid = null;
  state.confirmingDelete = false;
  state.renamingCategoryIndex = null;
  state.conflicts = [];

  const updatedCreds: Credentials = { ...state.credentials, calendarHref };
  state.credentials = updatedCreds;
  await saveCredentials(updatedCreds);
  syncEngine = createEngine(updatedCreds);
  await refreshLocalState();

  if (options.openListTab || state.tab === 'settings') {
    state.tab = 'list';
  }
  state.statusMessage = state.isOnline
    ? state.tasks.length > 0
      ? `Loaded ${state.tasks.length} cached task(s). Syncing…`
      : 'Loading tasks…'
    : `Offline — showing ${state.tasks.length} cached task(s).`;

  // Reset inline-add selected category when switching lists
  const inlineCat = mainSlot?.querySelector<HTMLSelectElement>('#inline-add-category');
  if (inlineCat) {
    inlineCat.value = '';
  }

  render();

  if (navigator.onLine) {
    await runSync({ force: Boolean(options.forceSync) || state.tasks.length === 0 });
  }
}

async function bootstrap(): Promise<void> {
  state.isOnline = navigator.onLine;
  state.credentials = await loadCredentials();
  state.promptApiAvailability = await checkPromptApiAvailability();
  await refreshLocalState();

  if (state.credentials) {
    syncEngine = createEngine(state.credentials);
    if (state.credentials.calendarHref) {
      state.tab = 'list';
      state.statusMessage = state.isOnline
        ? `Loaded ${state.tasks.length} cached task(s). Syncing…`
        : `Offline — showing ${state.tasks.length} cached task(s).`;
      state.connectionState = state.isOnline ? 'connecting' : 'offline';
      render();
      if (state.isOnline) {
        await runSync({ force: false });
      }
    } else {
      state.tab = 'settings';
      render();
      if (state.isOnline) {
        await discoverCalendars(state.credentials);
      }
    }
  } else {
    render();
  }

  window.addEventListener('online', () => {
    state.isOnline = true;
    render();
    if (state.credentials?.calendarHref) {
      void runSync({ force: false });
    }
  });

  window.addEventListener('offline', () => {
    state.isOnline = false;
    state.connectionState = 'offline';
    state.statusMessage = 'Offline — changes will sync automatically when reconnected.';
    render();
  });

  document.addEventListener('visibilitychange', () => {
    if (
      document.visibilityState === 'visible' &&
      navigator.onLine &&
      state.credentials?.calendarHref
    ) {
      void runSync({ force: false });
    }
  });

  document.addEventListener('click', (event) => {
    if (!state.focusedUid) return;
    const target = event.target as Node | null;
    const focusedRow = appRoot!.querySelector(
      `[data-task-uid="${CSS.escape(state.focusedUid)}"]`,
    );
    if (focusedRow && target && !focusedRow.contains(target)) {
      void commitInlineEditAndBlur();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (state.creatingListModal && !state.creatingListBusy) {
      state.creatingListModal = false;
      state.creatingListError = null;
      render();
    } else if (state.addingTask) {
      state.addingTask = false;
      render();
    } else if (state.importingMarkdown) {
      state.importingMarkdown = false;
      render();
    } else if (state.editingUid) {
      state.editingUid = null;
      state.confirmingDelete = false;
      render();
    } else if (state.drawerOpen) {
      state.drawerOpen = false;
      render();
    } else if (state.focusedUid) {
      state.focusedUid = null;
      render();
    }
  });

  registerServiceWorker(() => {
    if (state.credentials?.calendarHref) {
      void runSync({ force: false });
    }
  });
}

async function discoverCalendars(credentials: Credentials): Promise<void> {
  state.connectionState = 'connecting';
  state.statusMessage = 'Connecting…';
  state.missingConfigPath = null;
  state.creatingConfig = false;
  render();

  try {
    const configResult = await fetchRemoteConfig(credentials);
    const remoteConfig = configResult.status === 'loaded' ? configResult.config : undefined;
    state.missingConfigPath = configResult.status === 'not_found' ? configResult.path : null;

    const client = createCalDavClient(credentials);
    const calendars = await client.listTaskCalendars();

    for (const cal of calendars) {
      // Preserve previously synced ctag only; do not stamp remote ctag before tasks are fetched
      const existing = await storage.calendars.getCalendar(cal.href);
      await storage.calendars.putCalendar({
        href: cal.href,
        displayName: cal.displayName,
        ...(existing?.ctag ? { ctag: existing.ctag } : {}),
      });
    }

    state.calendars = calendars;
    state.categoryOrder = await loadCategoryOrder(credentials.calendarHref);

    if (calendars.length === 0) {
      state.connectionState = 'connected';
      state.statusMessage = state.missingConfigPath
        ? `Connected, no VTODO task lists found. Config file "${state.missingConfigPath}" does not exist yet.`
        : 'Connected, but no VTODO task lists were found.';
      render();
      return;
    }

    const preferredHref = credentials.calendarHref || remoteConfig?.defaultCalendarHref;
    const matched = preferredHref && calendars.some((c) => c.href === preferredHref);

    if (matched && preferredHref && !state.missingConfigPath) {
      await switchCalendar(preferredHref, { forceSync: true, openListTab: true });
    } else {
      state.connectionState = 'connected';
      state.statusMessage = state.missingConfigPath
        ? `Connected as ${credentials.username}. Config file "${state.missingConfigPath}" was not found — create it below or select a task list.`
        : `Connected as ${credentials.username}. Select a task list to load.`;
      render();
    }
  } catch (error) {
    state.connectionState = 'error';
    state.statusMessage = error instanceof Error ? error.message : 'Connection failed';
    render();
  }
}

async function runSync(options: { force?: boolean } = {}): Promise<void> {
  if (!state.credentials?.calendarHref || !syncEngine) return;

  if (syncInFlight) {
    syncQueued = true;
    if (options.force) syncQueuedForce = true;
    return;
  }

  if (!navigator.onLine) {
    state.isOnline = false;
    state.connectionState = 'offline';
    state.statusMessage = `Offline — ${state.pendingCount} pending change(s).`;
    render();
    return;
  }

  syncInFlight = true;
  state.connectionState = 'connecting';
  render();

  try {
    // Wait for any in-flight local category write before pulling remote config
    await categoryWriteChain;
    if (state.credentials.configPath) {
      await fetchRemoteConfig(state.credentials);
    }
    const result = await syncEngine.fullSync(state.credentials.calendarHref, {
      force: options.force,
      conflictStrategy: 'manual',
    });
    state.conflicts = result.flush.conflicts;
    await refreshLocalState();
    state.connectionState = 'connected';
    state.statusMessage =
      state.conflicts.length > 0
        ? `Connected to ${state.credentials.username}. ${state.conflicts.length} conflict(s) need attention.`
        : `Connected to ${state.credentials.username}. Loaded ${state.tasks.length} tasks.`;
  } catch (error) {
    await refreshLocalState();
    if (!navigator.onLine) {
      state.isOnline = false;
      state.connectionState = 'offline';
      state.statusMessage = `Offline — ${state.pendingCount} pending change(s).`;
    } else {
      state.connectionState = 'error';
      state.statusMessage = error instanceof Error ? error.message : 'Sync failed';
    }
  } finally {
    syncInFlight = false;
    render();
  }

  if (syncQueued) {
    const nextForce = syncQueuedForce;
    syncQueued = false;
    syncQueuedForce = false;
    await runSync({ force: nextForce });
    return;
  }

  if (state.autoCategorize && state.tab === 'list') {
    void maybeAutoCategorize(false);
  }
}

async function flushOrScheduleSync(): Promise<void> {
  await refreshLocalState();
  render();

  if (!navigator.onLine) {
    state.isOnline = false;
    state.connectionState = 'offline';
    state.statusMessage = `Saved offline (${state.pendingCount} pending).`;
    render();
    await requestBackgroundFlush();
    return;
  }

  await runSync({ force: false });
}

async function maybeAutoCategorize(manualTrigger: boolean): Promise<void> {
  if (!syncEngine || !state.credentials?.calendarHref) return;
  if (!isPromptApiUsable(state.promptApiAvailability) || state.categoryOrder.length === 0) return;

  if (autoCategorizeAbort) {
    autoCategorizeQueued = true;
    return;
  }

  if (manualTrigger) {
    attemptedAutoCategorizeUids.clear();
  }

  const candidates = state.tasks.filter(
    (t) => t.categories.length === 0 && !attemptedAutoCategorizeUids.has(t.uid),
  );
  if (candidates.length === 0) return;

  const controller = new AbortController();
  autoCategorizeAbort = controller;
  state.autoCategorizeProgress = `Starting on-device AI for ${candidates.length} item(s)…`;
  render();

  let assignedCount = 0;

  try {
    const result = await categorizeUncategorizedTasks(candidates, state.categoryOrder, {
      signal: controller.signal,
      callbacks: {
        onDownloadProgress(fraction) {
          state.autoCategorizeProgress = `Downloading local AI model (${Math.round(fraction * 100)}%)…`;
          render();
        },
        onStepStart(task, index, total) {
          state.autoCategorizeProgress = `Auto-categorizing ${index + 1}/${total}: "${task.summary}"…`;
          render();
        },
        async onTaskCategorized(task, category) {
          attemptedAutoCategorizeUids.add(task.uid);
          if (category && syncEngine) {
            const latest = (await storage.tasks.getTask(task.uid)) ?? task;
            await syncEngine.updateTask({ ...latest, categories: [category] });
            assignedCount += 1;
            await refreshLocalState();
            render();
          }
        },
      },
    });

    state.autoCategorizeProgress = null;
    autoCategorizeAbort = null;

    if (assignedCount > 0) {
      await flushOrScheduleSync();
    } else if (result.cancelled) {
      autoCategorizeQueued = false;
      state.statusMessage = 'Auto-categorize stopped.';
      render();
      return;
    } else {
      render();
    }

    // Pick up any new uncategorized items added while the previous pass was running
    if (autoCategorizeQueued) {
      autoCategorizeQueued = false;
      if (state.autoCategorize && state.tab === 'list') {
        void maybeAutoCategorize(false);
      }
    }
  } catch (error) {
    state.autoCategorizeProgress = null;
    autoCategorizeAbort = null;
    autoCategorizeQueued = false;
    state.statusMessage =
      error instanceof Error ? `Auto-categorize failed: ${error.message}` : 'Auto-categorize failed';
    render();
  }
}

async function persistCategories(categories: string[]): Promise<void> {
  const calendarHref = state.credentials?.calendarHref;
  const credentials = state.credentials;
  const snapshot = categories.slice();
  state.categoryOrder = snapshot;
  attemptedAutoCategorizeUids.clear();
  render();
  await saveCategoryOrder(snapshot, calendarHref);

  if (credentials?.configPath && navigator.onLine) {
    const configPath = credentials.configPath;
    categoryWriteChain = categoryWriteChain.then(async () => {
      try {
        const webdav = createWebDavClient(credentials);
        let baseConfig = (await loadTaskerConfig()) ?? {};
        try {
          const remote = await webdav.getJsonFile<Record<string, unknown>>(configPath);
          if (remote && typeof remote === 'object' && !Array.isArray(remote)) {
            baseConfig = { ...baseConfig, ...remote };
          }
        } catch {
          // Remote file may not exist yet or be temporarily unreachable; merge on local copy
        }
        const nextConfig = calendarHref
          ? {
              ...baseConfig,
              categoriesByCalendar: {
                ...(baseConfig.categoriesByCalendar ?? {}),
                [calendarHref]: snapshot,
              },
            }
          : { ...baseConfig, categories: snapshot };
        delete nextConfig.aisles;
        await saveTaskerConfig(nextConfig);
        await webdav.putJsonFile(configPath, nextConfig, { createParents: true });
      } catch {
        // Local category update still succeeds if remote config write fails
      }
    });
    await categoryWriteChain;
  }
}

async function commitInlineEdit(uid: string): Promise<void> {
  if (!syncEngine) return;
  const input = appRoot!.querySelector<HTMLInputElement>(
    `input[data-inline-uid="${CSS.escape(uid)}"]`,
  );
  if (!input) return;
  const nextSummary = input.value.trim();
  const existing = state.tasks.find((t) => t.uid === uid);
  if (!existing || !nextSummary || nextSummary === existing.summary) return;
  await syncEngine.updateTask({ ...existing, summary: nextSummary });
  await flushOrScheduleSync();
}

async function commitInlineEditAndBlur(): Promise<void> {
  const uid = state.focusedUid;
  if (!uid) return;
  state.focusedUid = null;
  await commitInlineEdit(uid);
  render();
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

async function handleExportMarkdown(): Promise<void> {
  state.drawerOpen = false;
  const markdown = serializeTasksToMarkdown(state.tasks, state.categoryOrder);
  if (!markdown) {
    state.feedbackMessage = 'List is empty — nothing to export.';
    render();
    return;
  }
  const copied = await copyTextToClipboard(markdown);
  state.feedbackMessage = copied
    ? `Copied ${state.tasks.length} ${state.tasks.length === 1 ? 'item' : 'items'} as Markdown to clipboard.`
    : 'Could not access clipboard automatically.';
  render();
}

async function handleImportMarkdown(markdown: string, mode: 'add' | 'replace'): Promise<void> {
  if (!syncEngine || !state.credentials?.calendarHref) return;
  const parsed = parseMarkdownTasks(markdown);
  if (parsed.length === 0) return;

  const plan = planMarkdownImport(state.tasks, parsed, {
    mode,
    categoryOrder: state.categoryOrder,
  });

  state.importingMarkdown = false;
  state.focusedUid = null;

  if (plan.newCategories.length > 0) {
    await persistCategories([...state.categoryOrder, ...plan.newCategories]);
  }

  const createdUncategorizedUids: string[] = [];
  for (const item of plan.toCreate) {
    const created = await syncEngine.createTask(state.credentials.calendarHref, {
      summary: item.summary,
      status: item.completed ? 'COMPLETED' : 'NEEDS-ACTION',
      categories: item.categories,
    });
    if (item.categories.length === 0) {
      createdUncategorizedUids.push(created.uid);
    }
  }

  for (const updated of plan.toUpdate) {
    await syncEngine.updateTask(updated);
  }

  for (const deleted of plan.toDelete) {
    await syncEngine.deleteTask(deleted.uid);
  }

  const parts: string[] = [];
  if (plan.toCreate.length > 0) parts.push(`${plan.toCreate.length} added`);
  if (plan.toUpdate.length > 0) parts.push(`${plan.toUpdate.length} updated`);
  if (plan.toDelete.length > 0) parts.push(`${plan.toDelete.length} removed`);
  if (plan.unchangedCount > 0) parts.push(`${plan.unchangedCount} matched`);
  state.feedbackMessage = `Imported Markdown: ${parts.join(', ') || 'no changes'}.`;

  await flushOrScheduleSync();
  if (createdUncategorizedUids.length > 0 && state.autoCategorize) {
    for (const uid of createdUncategorizedUids) {
      attemptedAutoCategorizeUids.delete(uid);
    }
    void maybeAutoCategorize(false);
  }
}

async function handleCreateTaskList(name: string): Promise<void> {
  if (!state.credentials || state.creatingListBusy) return;
  const trimmed = name.trim();
  if (!trimmed) return;
  if (!navigator.onLine) {
    state.creatingListError = 'Creating a new task list requires an internet connection.';
    render();
    return;
  }

  state.creatingListBusy = true;
  state.creatingListError = null;
  render();

  try {
    const client = createCalDavClient(state.credentials);
    const created = await client.createTaskCalendar(trimmed, {
      existingHrefs: state.calendars.map((c) => c.href),
    });
    await storage.calendars.putCalendar(created);
    state.creatingListBusy = false;
    state.creatingListModal = false;
    state.creatingListError = null;
    await switchCalendar(created.href, { forceSync: true, openListTab: true });
    state.feedbackMessage = `Created task list "${created.displayName}".`;
    render();
  } catch (error) {
    state.creatingListBusy = false;
    state.creatingListError =
      error instanceof Error ? error.message : 'Failed to create task list.';
    render();
  }
}

function getActiveCalendarName(): string | undefined {
  if (!state.credentials?.calendarHref) return undefined;
  return state.calendars.find((c) => c.href === state.credentials?.calendarHref)?.displayName;
}

function renderHeaderTitle(hasCalendar: boolean): string {
  const activeName = getActiveCalendarName();
  const title =
    state.tab === 'list' && hasCalendar
      ? activeName || 'Task List'
      : state.tab === 'categories'
        ? activeName
          ? `${activeName} · Categories`
          : 'Categories'
        : hasCalendar
          ? 'Settings'
          : 'tasker';

  if (hasCalendar) {
    return `
      <button
        type="button"
        id="header-title-btn"
        class="header-title-btn"
        data-testid="header-title"
        aria-label="Switch list or open menu"
      >
        <h1 class="header-title">${escapeHtml(title)}</h1>
      </button>
    `;
  }

  return `<h1 class="header-title" data-testid="header-title">${escapeHtml(title)}</h1>`;
}

function renderHeaderStatus(hasCalendar: boolean): string {
  if (!hasCalendar) return '';

  const label =
    state.connectionState === 'connecting'
      ? 'Syncing…'
      : state.connectionState === 'offline' || !state.isOnline
        ? 'Offline'
        : state.connectionState === 'error'
          ? 'Sync error'
          : 'Synced';

  const pillClass = `status-pill status-pill-${!state.isOnline ? 'offline' : state.connectionState}`;
  const canSync = state.isOnline && state.connectionState !== 'connecting';

  return `
    <button
      type="button"
      id="sync-now-btn"
      class="${pillClass}"
      data-testid="sync-now"
      title="${escapeAttr(state.statusMessage)}"
      ${canSync ? '' : 'disabled'}
    >
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M13.5 8A5.5 5.5 0 1 1 11.9 4.1M13.5 2.5V5.5H10.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
      <span data-testid="header-status">${label}</span>
    </button>
  `;
}

function renderNavDrawer(hasCalendar: boolean): string {
  const activeHref = state.credentials?.calendarHref;
  const activeName = getActiveCalendarName();

  const calendarItems = state.calendars
    .map((cal) => {
      const isActive = state.tab === 'list' && cal.href === activeHref;
      const isSelected = cal.href === activeHref;
      return `
        <button
          type="button"
          class="drawer-item ${isActive ? 'active' : ''}"
          data-switch-calendar="${escapeAttr(cal.href)}"
          data-testid="list-option-${escapeAttr(cal.displayName)}"
          aria-current="${isSelected ? 'true' : 'false'}"
        >
          <span>${escapeHtml(cal.displayName)}</span>
          ${
            isSelected
              ? '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 8.5L6.5 12L13 4.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
              : ''
          }
        </button>`;
    })
    .join('');

  return `
    <div class="drawer-backdrop" id="drawer-backdrop" data-testid="drawer-backdrop">
      <aside class="nav-drawer" role="dialog" aria-modal="true" aria-label="Navigation menu" data-testid="nav-drawer">
        <div class="drawer-header">
          <span class="drawer-brand">tasker</span>
          <button type="button" id="drawer-close-btn" class="menu-btn" aria-label="Close menu">
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
              <path d="M4.5 4.5L13.5 13.5M13.5 4.5L4.5 13.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
            </svg>
          </button>
        </div>

        ${
          state.calendars.length > 0 || state.credentials
            ? `
          <div class="drawer-section">
            <div class="drawer-section-label">Task Lists</div>
            ${calendarItems}
            ${
              state.credentials
                ? `<button
                    type="button"
                    id="nav-new-list"
                    class="drawer-item drawer-item-add"
                    data-testid="nav-new-list"
                    ${state.isOnline ? '' : 'disabled title="Requires internet connection"'}
                  >
                    <span>+ New task list</span>
                  </button>`
                : ''
            }
          </div>`
            : ''
        }

        ${
          hasCalendar
            ? `
          <div class="drawer-section">
            <div class="drawer-section-label">Markdown</div>
            <button
              type="button"
              id="nav-import-markdown"
              class="drawer-item"
              data-testid="nav-import-markdown"
            >
              <span>Import Markdown…</span>
            </button>
            <button
              type="button"
              id="nav-export-markdown"
              class="drawer-item"
              data-testid="nav-export-markdown"
            >
              <span>Export Markdown</span>
              <span class="drawer-item-meta">Copy</span>
            </button>
          </div>`
            : ''
        }

        <div class="drawer-section">
          <div class="drawer-section-label">Manage</div>
          <button
            type="button"
            class="drawer-item ${state.tab === 'categories' ? 'active' : ''}"
            data-tab="categories"
            data-testid="nav-categories"
          >
            <span>Categories</span>
            ${activeName ? `<span class="drawer-item-meta">${escapeHtml(activeName)}</span>` : ''}
          </button>
          <button
            type="button"
            class="drawer-item ${state.tab === 'settings' ? 'active' : ''}"
            data-tab="settings"
            data-testid="nav-settings"
          >
            <span>Settings</span>
            ${hasCalendar ? '' : '<span class="drawer-item-meta">Setup</span>'}
          </button>
        </div>
      </aside>
    </div>
  `;
}

function ensureAppShell(): void {
  if (shellMounted) return;
  shellMounted = true;
  appRoot!.innerHTML = `
    <div class="app-shell">
      <div id="header-slot"></div>
      <div id="offline-slot"></div>
      <main class="main-content" id="main-slot"></main>
      <div id="drawer-slot"></div>
      <div id="modal-slot"></div>
    </div>
  `;
  headerSlot = appRoot!.querySelector<HTMLDivElement>('#header-slot');
  offlineSlot = appRoot!.querySelector<HTMLDivElement>('#offline-slot');
  mainSlot = appRoot!.querySelector<HTMLElement>('#main-slot');
  drawerSlot = appRoot!.querySelector<HTMLDivElement>('#drawer-slot');
  modalSlot = appRoot!.querySelector<HTMLDivElement>('#modal-slot');
}

function render(): void {
  ensureAppShell();

  const hasCalendar = Boolean(state.credentials?.calendarHref);
  const editingTask = state.editingUid
    ? state.tasks.find((t) => t.uid === state.editingUid)
    : undefined;

  // 1. Header & offline banner
  headerSlot!.innerHTML = `
    <header class="app-header">
      <div class="header-left">
        <button
          type="button"
          id="menu-toggle-btn"
          class="menu-btn"
          data-testid="menu-toggle-btn"
          aria-label="Open menu"
          aria-expanded="${state.drawerOpen ? 'true' : 'false'}"
        >
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <path d="M3 5.5H17M3 10H17M3 14.5H17" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
          </svg>
        </button>
        ${renderHeaderTitle(hasCalendar)}
      </div>
      <div class="header-right">
        ${state.pendingCount > 0 ? `<span class="pending-badge" data-testid="pending-badge">${state.pendingCount} pending</span>` : ''}
        ${renderHeaderStatus(hasCalendar)}
      </div>
    </header>
  `;
  bindHeaderEvents();

  offlineSlot!.innerHTML = !state.isOnline
    ? '<div class="offline-banner" role="status" data-testid="offline-banner">You are offline. Changes are saved locally and will sync when you reconnect.</div>'
    : '';

  // 2. Main content — List tab preserves #inline-add-slot DOM node across updates!
  const mainMode =
    state.tab === 'list' && hasCalendar
      ? 'list'
      : state.tab === 'categories'
        ? 'categories'
        : 'settings';

  if (mainMode === 'list') {
    const listProps = {
      tasks: state.tasks,
      categoryOrder: state.categoryOrder,
      conflicts: state.conflicts,
      hideCompleted: state.hideCompleted,
      focusedUid: state.focusedUid,
      promptApiAvailability: state.promptApiAvailability,
      autoCategorizeProgress: state.autoCategorizeProgress,
      feedbackMessage: state.feedbackMessage,
    };

    if (renderedMainMode !== 'list') {
      mainSlot!.innerHTML = renderListShell(state.categoryOrder);
      renderedMainMode = 'list';
      renderedCategoryKey = state.categoryOrder.join('\0');
      bindPersistentListShellEvents();
    } else {
      // Only update category <select> options if categoryOrder changed, preserving selection & input text
      const nextCategoryKey = state.categoryOrder.join('\0');
      if (nextCategoryKey !== renderedCategoryKey) {
        const catSelect = mainSlot!.querySelector<HTMLSelectElement>('#inline-add-category');
        if (catSelect) {
          const prevVal = catSelect.value;
          catSelect.innerHTML = renderInlineAddCategoryOptions(state.categoryOrder);
          if (state.categoryOrder.includes(prevVal)) {
            catSelect.value = prevVal;
          }
        }
        renderedCategoryKey = nextCategoryKey;
      }
    }

    // Snapshot any live inline-edit draft BEFORE updating #task-groups-slot so background
    // auto-categorization or sync never discards unsaved typing or cursor position!
    let preservedInlineDraft: {
      uid: string;
      value: string;
      selectionStart: number | null;
      selectionEnd: number | null;
      wasFocused: boolean;
    } | null = null;
    if (state.focusedUid) {
      const liveInput = mainSlot!.querySelector<HTMLInputElement>(
        `input[data-inline-uid="${CSS.escape(state.focusedUid)}"]`,
      );
      if (liveInput) {
        preservedInlineDraft = {
          uid: state.focusedUid,
          value: liveInput.value,
          selectionStart: liveInput.selectionStart,
          selectionEnd: liveInput.selectionEnd,
          wasFocused: document.activeElement === liveInput,
        };
      }
    }

    const toolbarSlot = mainSlot!.querySelector<HTMLDivElement>('#list-toolbar-slot');
    const bannersSlot = mainSlot!.querySelector<HTMLDivElement>('#list-banners-slot');
    const groupsSlot = mainSlot!.querySelector<HTMLDivElement>('#task-groups-slot');

    if (toolbarSlot) {
      toolbarSlot.innerHTML = renderListToolbar(listProps);
      bindListToolbarEvents(toolbarSlot);
    }
    if (bannersSlot) {
      bannersSlot.innerHTML = renderListBanners(listProps);
      bindListBannerEvents(bannersSlot);
    }
    if (groupsSlot) {
      groupsSlot.innerHTML = renderTaskGroups(listProps);
      bindTaskGroupEvents(groupsSlot);

      if (state.focusedUid) {
        const inlineInput = groupsSlot.querySelector<HTMLInputElement>(
          `input[data-inline-uid="${CSS.escape(state.focusedUid)}"]`,
        );
        if (inlineInput) {
          if (preservedInlineDraft && preservedInlineDraft.uid === state.focusedUid) {
            inlineInput.value = preservedInlineDraft.value;
            if (preservedInlineDraft.wasFocused) {
              inlineInput.focus();
              if (
                preservedInlineDraft.selectionStart !== null &&
                preservedInlineDraft.selectionEnd !== null
              ) {
                inlineInput.setSelectionRange(
                  preservedInlineDraft.selectionStart,
                  preservedInlineDraft.selectionEnd,
                );
              }
            }
          } else if (document.activeElement !== inlineInput) {
            inlineInput.focus();
            const len = inlineInput.value.length;
            inlineInput.setSelectionRange(len, len);
          }
        }
      }
    }
  } else if (mainMode === 'categories') {
    renderedMainMode = 'categories';
    mainSlot!.innerHTML = renderCategoryManager({
      categories: state.categoryOrder,
      renamingIndex: state.renamingCategoryIndex,
      calendarName: getActiveCalendarName(),
    });
    bindCategoryManagerEvents();
  } else {
    renderedMainMode = 'settings';
    mainSlot!.innerHTML = renderSettingsView({
      credentials: state.credentials,
      calendars: state.calendars,
      connectionStatus: state.statusMessage,
      connectionState: state.connectionState,
      autoCategorize: state.autoCategorize,
      promptApiAvailability: state.promptApiAvailability,
      missingConfigPath: state.missingConfigPath,
      creatingConfig: state.creatingConfig,
    });
    bindSettingsEvents();
  }

  // 3. Side drawer
  drawerSlot!.innerHTML = state.drawerOpen ? renderNavDrawer(hasCalendar) : '';
  if (state.drawerOpen) {
    bindDrawerEvents();
  }

  // 4. Modals — skip replacing #modal-slot if the exact same modal is already open!
  const nextModalKey = state.creatingListModal
    ? `new-list:${state.creatingListBusy ? '1' : '0'}:${state.creatingListError ?? ''}`
    : state.addingTask && hasCalendar
      ? 'add-task'
      : state.importingMarkdown
        ? 'import'
        : editingTask
          ? `editor:${editingTask.uid}:${state.confirmingDelete ? '1' : '0'}`
          : '';

  if (nextModalKey !== renderedModalKey) {
    const prevNewListValue =
      renderedModalKey.startsWith('new-list:') && nextModalKey.startsWith('new-list:')
        ? modalSlot!.querySelector<HTMLInputElement>('#new-list-name')?.value ?? ''
        : '';
    renderedModalKey = nextModalKey;
    if (state.creatingListModal) {
      modalSlot!.innerHTML = renderNewListModal({
        creating: state.creatingListBusy,
        error: state.creatingListError,
      });
      bindNewListModalEvents();
      const nameInput = modalSlot!.querySelector<HTMLInputElement>('#new-list-name');
      if (nameInput) {
        if (prevNewListValue) nameInput.value = prevNewListValue;
        if (!state.creatingListBusy) nameInput.focus();
      }
    } else if (state.addingTask && hasCalendar) {
      modalSlot!.innerHTML = renderAddTaskModal({ categoryOrder: state.categoryOrder });
      bindAddTaskModalEvents();
      modalSlot!.querySelector<HTMLInputElement>('#modal-add-summary')?.focus();
    } else if (state.importingMarkdown) {
      modalSlot!.innerHTML = renderImportMarkdownModal();
      bindImportModalEvents();
      modalSlot!.querySelector<HTMLTextAreaElement>('#import-markdown-input')?.focus();
    } else if (editingTask) {
      modalSlot!.innerHTML = renderTaskEditor({
        task: editingTask,
        categoryOrder: state.categoryOrder,
        confirmingDelete: state.confirmingDelete,
      });
      bindTaskEditorEvents();
    } else {
      modalSlot!.innerHTML = '';
    }
  }
}

function bindHeaderEvents(): void {
  headerSlot!
    .querySelector<HTMLButtonElement>('#menu-toggle-btn')
    ?.addEventListener('click', () => {
      state.drawerOpen = !state.drawerOpen;
      render();
    });
  headerSlot!
    .querySelector<HTMLButtonElement>('#header-title-btn')
    ?.addEventListener('click', () => {
      state.drawerOpen = true;
      render();
    });
  headerSlot!
    .querySelector<HTMLButtonElement>('#sync-now-btn')
    ?.addEventListener('click', () => {
      void runSync({ force: true });
    });
}

function bindDrawerEvents(): void {
  const closeDrawer = () => {
    state.drawerOpen = false;
    render();
  };
  drawerSlot!
    .querySelector<HTMLButtonElement>('#drawer-close-btn')
    ?.addEventListener('click', closeDrawer);
  drawerSlot!
    .querySelector<HTMLDivElement>('#drawer-backdrop')
    ?.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) {
        closeDrawer();
      }
    });

  drawerSlot!
    .querySelectorAll<HTMLButtonElement>('[data-switch-calendar]')
    .forEach((btn) => {
      btn.addEventListener('click', () => {
        const href = btn.dataset.switchCalendar;
        if (!href) return;
        if (href === state.credentials?.calendarHref) {
          state.drawerOpen = false;
          state.tab = 'list';
          render();
          if (state.autoCategorize) {
            void maybeAutoCategorize(false);
          }
          return;
        }
        void switchCalendar(href, { openListTab: true });
      });
    });

  drawerSlot!
    .querySelector<HTMLButtonElement>('#nav-new-list')
    ?.addEventListener('click', () => {
      state.drawerOpen = false;
      state.creatingListModal = true;
      state.creatingListBusy = false;
      state.creatingListError = null;
      render();
    });

  drawerSlot!
    .querySelector<HTMLButtonElement>('#nav-import-markdown')
    ?.addEventListener('click', () => {
      state.drawerOpen = false;
      state.tab = 'list';
      state.importingMarkdown = true;
      state.feedbackMessage = null;
      render();
    });

  drawerSlot!
    .querySelector<HTMLButtonElement>('#nav-export-markdown')
    ?.addEventListener('click', () => {
      void handleExportMarkdown();
    });

  drawerSlot!.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.tab as ActiveTab;
      if (!next) return;
      state.drawerOpen = false;
      state.tab = next;
      state.renamingCategoryIndex = null;
      render();
      if (next === 'list' && state.autoCategorize) {
        void maybeAutoCategorize(false);
      }
    });
  });
}

function bindPersistentListShellEvents(): void {
  // Inline quick-add form: pressing Enter or clicking Add creates the task and keeps
  // focus right in the input for rapid multi-item entry without touching its DOM node!
  const inlineAddForm = mainSlot!.querySelector<HTMLFormElement>('#inline-add-form');
  inlineAddForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!syncEngine || !state.credentials?.calendarHref) return;
    const summaryInput = inlineAddForm.querySelector<HTMLInputElement>('#inline-add-summary');
    const categorySelect = inlineAddForm.querySelector<HTMLSelectElement>('#inline-add-category');
    if (!summaryInput) return;

    const summary = summaryInput.value.trim();
    const category = categorySelect?.value.trim() ?? '';
    if (!summary) return;

    // Clear immediately and keep focus in the same input DOM node so the user can
    // keep typing their next item right away without losing keystrokes!
    summaryInput.value = '';
    summaryInput.focus();
    state.feedbackMessage = null;

    const created = await syncEngine.createTask(state.credentials.calendarHref, {
      summary,
      categories: category ? [category] : [],
    });
    await refreshLocalState();
    render();

    // Sync and auto-categorize asynchronously in the background without blocking typing
    void flushOrScheduleSync().then(() => {
      if (!category && state.autoCategorize) {
        attemptedAutoCategorizeUids.delete(created.uid);
        void maybeAutoCategorize(false);
      }
    });
  });

  // Floating + button opens the full Add Task modal (with notes & priority)
  mainSlot!
    .querySelector<HTMLButtonElement>('#add-task-fab')
    ?.addEventListener('click', () => {
      state.addingTask = true;
      render();
    });
}

function bindNewListModalEvents(): void {
  const closeModal = () => {
    if (state.creatingListBusy) return;
    state.creatingListModal = false;
    state.creatingListError = null;
    render();
  };
  modalSlot!
    .querySelector<HTMLButtonElement>('#new-list-close-x')
    ?.addEventListener('click', closeModal);
  modalSlot!
    .querySelector<HTMLButtonElement>('#new-list-cancel')
    ?.addEventListener('click', closeModal);
  modalSlot!
    .querySelector<HTMLDivElement>('#new-list-backdrop')
    ?.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) {
        closeModal();
      }
    });

  const form = modalSlot!.querySelector<HTMLFormElement>('#new-list-form');
  form?.addEventListener('submit', (event) => {
    event.preventDefault();
    const name = String(new FormData(form).get('name') ?? '');
    void handleCreateTaskList(name);
  });
}

function bindAddTaskModalEvents(): void {
  const closeAddTaskModal = () => {
    state.addingTask = false;
    render();
  };
  modalSlot!
    .querySelector<HTMLButtonElement>('#add-task-cancel')
    ?.addEventListener('click', closeAddTaskModal);
  modalSlot!
    .querySelector<HTMLButtonElement>('#add-task-close-x')
    ?.addEventListener('click', closeAddTaskModal);
  modalSlot!
    .querySelector<HTMLDivElement>('#add-task-backdrop')
    ?.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) {
        closeAddTaskModal();
      }
    });

  const modalForm = modalSlot!.querySelector<HTMLFormElement>('#add-task-modal-form');
  modalForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!syncEngine || !state.credentials?.calendarHref) return;
    const formData = new FormData(modalForm);
    const summary = String(formData.get('summary') ?? '').trim();
    const category = String(formData.get('category') ?? '').trim();
    const description = String(formData.get('description') ?? '').trim();
    const priority = parseInt(String(formData.get('priority') ?? '0'), 10);
    if (!summary) return;
    state.addingTask = false;
    state.feedbackMessage = null;
    const created = await syncEngine.createTask(state.credentials.calendarHref, {
      summary,
      categories: category ? [category] : [],
      ...(description ? { description } : {}),
      ...(priority && !isNaN(priority) ? { priority } : {}),
    });
    await flushOrScheduleSync();
    if (!category && state.autoCategorize) {
      attemptedAutoCategorizeUids.delete(created.uid);
      void maybeAutoCategorize(false);
    }
  });
}

function bindListToolbarEvents(toolbarSlot: HTMLElement): void {
  toolbarSlot
    .querySelector<HTMLButtonElement>('#run-auto-categorize')
    ?.addEventListener('click', () => {
      void maybeAutoCategorize(true);
    });

  toolbarSlot
    .querySelector<HTMLButtonElement>('#clear-completed-btn')
    ?.addEventListener('click', async () => {
      if (!syncEngine) return;
      const completed = state.tasks.filter((t) => t.status === 'COMPLETED');
      if (completed.length === 0) return;
      if (state.focusedUid && completed.some((t) => t.uid === state.focusedUid)) {
        state.focusedUid = null;
      }
      for (const task of completed) {
        await syncEngine.deleteTask(task.uid);
      }
      await flushOrScheduleSync();
    });

  toolbarSlot
    .querySelector<HTMLInputElement>('#toggle-hide-completed')
    ?.addEventListener('change', (event) => {
      state.hideCompleted = (event.currentTarget as HTMLInputElement).checked;
      render();
    });
}

function bindListBannerEvents(bannersSlot: HTMLElement): void {
  bannersSlot
    .querySelector<HTMLButtonElement>('#stop-auto-categorize')
    ?.addEventListener('click', () => {
      autoCategorizeAbort?.abort();
    });

  bannersSlot
    .querySelector<HTMLButtonElement>('#dismiss-feedback')
    ?.addEventListener('click', () => {
      state.feedbackMessage = null;
      render();
    });

  bannersSlot.querySelectorAll<HTMLButtonElement>('[data-resolve-conflict]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const choice = btn.dataset.resolveConflict as 'local' | 'server';
      const uid = btn.dataset.uid;
      if (!syncEngine || !uid) return;
      const conflict = state.conflicts.find((c) => c.uid === uid);
      if (!conflict) return;
      await syncEngine.resolveManualConflict(conflict, choice);
      state.conflicts = state.conflicts.filter((c) => c.uid !== uid);
      await refreshLocalState();
      state.statusMessage = `Resolved conflict for "${conflict.local.summary}".`;
      render();
    });
  });
}

function bindTaskGroupEvents(groupsSlot: HTMLElement): void {
  groupsSlot.querySelectorAll<HTMLInputElement>('[data-toggle-uid]').forEach((checkbox) => {
    checkbox.addEventListener('change', async () => {
      const uid = checkbox.dataset.toggleUid;
      if (!uid || !syncEngine) return;
      await syncEngine.toggleTask(uid, checkbox.checked);
      await flushOrScheduleSync();
    });
  });

  groupsSlot.querySelectorAll<HTMLButtonElement>('[data-focus-uid]').forEach((btn) => {
    btn.addEventListener('click', async (event) => {
      event.stopPropagation();
      const uid = btn.dataset.focusUid ?? null;
      if (!uid) return;
      if (state.focusedUid && state.focusedUid !== uid) {
        await commitInlineEdit(state.focusedUid);
      }
      state.focusedUid = uid;
      render();
    });
  });

  groupsSlot.querySelectorAll<HTMLInputElement>('[data-inline-uid]').forEach((input) => {
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        void commitInlineEditAndBlur();
      }
    });
  });

  groupsSlot.querySelectorAll<HTMLButtonElement>('[data-edit-uid]').forEach((btn) => {
    btn.addEventListener('click', async (event) => {
      event.stopPropagation();
      const uid = btn.dataset.editUid ?? null;
      if (!uid) return;
      await commitInlineEdit(uid);
      state.focusedUid = null;
      state.editingUid = uid;
      state.confirmingDelete = false;
      render();
    });
  });

  groupsSlot.querySelectorAll<HTMLButtonElement>('[data-delete-uid]').forEach((btn) => {
    btn.addEventListener('click', async (event) => {
      event.stopPropagation();
      const uid = btn.dataset.deleteUid;
      if (!uid || !syncEngine) return;
      state.focusedUid = null;
      await syncEngine.deleteTask(uid);
      await flushOrScheduleSync();
    });
  });
}

function bindImportModalEvents(): void {
  const closeImport = () => {
    state.importingMarkdown = false;
    render();
  };
  modalSlot!
    .querySelector<HTMLButtonElement>('#import-close-x')
    ?.addEventListener('click', closeImport);
  modalSlot!
    .querySelector<HTMLButtonElement>('#import-cancel-btn')
    ?.addEventListener('click', closeImport);
  modalSlot!
    .querySelector<HTMLDivElement>('#import-backdrop')
    ?.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) {
        closeImport();
      }
    });

  const textarea = modalSlot!.querySelector<HTMLTextAreaElement>('#import-markdown-input');
  const preview = modalSlot!.querySelector<HTMLParagraphElement>('#import-preview');
  const addBtn = modalSlot!.querySelector<HTMLButtonElement>('#import-add-btn');
  const replaceBtn = modalSlot!.querySelector<HTMLButtonElement>('#import-replace-btn');

  const updatePreview = () => {
    const raw = textarea?.value ?? '';
    const parsed = parseMarkdownTasks(raw);
    const hasItems = parsed.length > 0;
    if (addBtn) addBtn.disabled = !hasItems;
    if (replaceBtn) replaceBtn.disabled = !hasItems;
    if (!preview) return;
    if (!raw.trim()) {
      preview.textContent =
        'Paste checkboxes (- [ ] Item). Optional top-level bullets with indented sublists set categories.';
      return;
    }
    if (!hasItems) {
      preview.textContent = 'No Markdown checkboxes (- [ ] Item) found yet.';
      return;
    }
    const categories = new Set(parsed.map((p) => p.category).filter(Boolean));
    const catNote =
      categories.size > 0
        ? ` across ${categories.size} ${categories.size === 1 ? 'category' : 'categories'}`
        : '';
    preview.textContent = `Ready to import ${parsed.length} ${parsed.length === 1 ? 'item' : 'items'}${catNote}. Existing matching items will be preserved.`;
  };

  textarea?.addEventListener('input', updatePreview);
  addBtn?.addEventListener('click', () => {
    void handleImportMarkdown(textarea?.value ?? '', 'add');
  });
  replaceBtn?.addEventListener('click', () => {
    void handleImportMarkdown(textarea?.value ?? '', 'replace');
  });
}

function bindTaskEditorEvents(): void {
  const editorForm = modalSlot!.querySelector<HTMLFormElement>('#task-editor-form');
  editorForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const uid = editorForm.dataset.uid;
    if (!uid || !syncEngine) return;
    const existing = state.tasks.find((t) => t.uid === uid);
    if (!existing) return;

    const formData = new FormData(editorForm);
    const summary = String(formData.get('summary') ?? '').trim();
    if (!summary) return;
    const categories = String(formData.get('categories') ?? '')
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    const description = String(formData.get('description') ?? '').trim();
    const priority = parseInt(String(formData.get('priority') ?? '0'), 10);

    await syncEngine.updateTask({
      ...existing,
      summary,
      categories,
      description: description || undefined,
      priority: isNaN(priority) ? 0 : priority,
    });
    state.editingUid = null;
    state.confirmingDelete = false;
    await flushOrScheduleSync();
  });

  const closeEditor = () => {
    state.editingUid = null;
    state.confirmingDelete = false;
    render();
  };
  modalSlot!.querySelector('#editor-cancel')?.addEventListener('click', closeEditor);
  modalSlot!.querySelector('#editor-cancel-x')?.addEventListener('click', closeEditor);

  modalSlot!.querySelector('#editor-delete')?.addEventListener('click', () => {
    state.confirmingDelete = true;
    render();
  });
  modalSlot!.querySelector('#editor-delete-abort')?.addEventListener('click', () => {
    state.confirmingDelete = false;
    render();
  });
  modalSlot!.querySelector('#editor-delete-confirm')?.addEventListener('click', async () => {
    if (!state.editingUid || !syncEngine) return;
    const uid = state.editingUid;
    state.editingUid = null;
    state.confirmingDelete = false;
    await syncEngine.deleteTask(uid);
    await flushOrScheduleSync();
  });
}

function bindSettingsEvents(): void {
  const authForm = mainSlot!.querySelector<HTMLFormElement>('#auth-form');
  authForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const formData = new FormData(authForm);
    const configPath = String(formData.get('configPath') ?? '').trim();
    const credentials: Credentials = {
      baseUrl: String(formData.get('baseUrl') ?? '').trim(),
      username: String(formData.get('username') ?? '').trim(),
      appPassword: String(formData.get('appPassword') ?? ''),
      ...(configPath ? { configPath } : {}),
    };
    state.credentials = credentials;
    await saveCredentials(credentials);
    syncEngine = createEngine(credentials);
    await discoverCalendars(credentials);
  });

  mainSlot!.querySelector<HTMLButtonElement>('#logout')?.addEventListener('click', async () => {
    autoCategorizeAbort?.abort();
    autoCategorizeAbort = null;
    autoCategorizeQueued = false;
    attemptedAutoCategorizeUids.clear();
    await clearCredentials();
    syncEngine = null;
    state.credentials = undefined;
    state.calendars = [];
    state.tasks = [];
    state.conflicts = [];
    state.pendingCount = 0;
    state.editingUid = null;
    state.focusedUid = null;
    state.autoCategorize = false;
    state.autoCategorizeProgress = null;
    state.missingConfigPath = null;
    state.creatingConfig = false;
    state.drawerOpen = false;
    state.addingTask = false;
    state.importingMarkdown = false;
    state.creatingListModal = false;
    state.creatingListBusy = false;
    state.creatingListError = null;
    state.feedbackMessage = null;
    state.connectionState = 'idle';
    state.statusMessage = 'Credentials and local cache cleared.';
    state.tab = 'settings';
    state.categoryOrder = await loadCategoryOrder();
    render();
  });

  mainSlot!
    .querySelector<HTMLButtonElement>('#create-config-btn')
    ?.addEventListener('click', async () => {
      if (!state.credentials?.configPath || state.creatingConfig) return;
      const targetPath = state.credentials.configPath.trim();
      state.creatingConfig = true;
      state.statusMessage = `Creating ${targetPath}…`;
      render();

      try {
        const calHref = state.credentials.calendarHref;
        await createRemoteConfig(state.credentials, {
          categories: state.categoryOrder.slice(),
          ...(calHref
            ? {
                defaultCalendarHref: calHref,
                categoriesByCalendar: { [calHref]: state.categoryOrder.slice() },
              }
            : {}),
        });
        state.creatingConfig = false;
        state.missingConfigPath = null;
        state.statusMessage = `Created ${targetPath} on Nextcloud.`;
        render();
      } catch (error) {
        state.creatingConfig = false;
        state.statusMessage =
          error instanceof Error
            ? `Failed to create ${targetPath}: ${error.message}`
            : `Failed to create ${targetPath}.`;
        render();
      }
    });

  mainSlot!
    .querySelector<HTMLButtonElement>('#dismiss-missing-config')
    ?.addEventListener('click', () => {
      state.missingConfigPath = null;
      render();
    });

  const calForm = mainSlot!.querySelector<HTMLFormElement>('#calendar-form');
  calForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!state.credentials) return;
    const formData = new FormData(calForm);
    const calendarHref = String(formData.get('calendarHref') ?? '');
    if (!calendarHref) return;
    await switchCalendar(calendarHref, { forceSync: true, openListTab: true });
  });

  mainSlot!
    .querySelector<HTMLButtonElement>('#settings-new-list-btn')
    ?.addEventListener('click', () => {
      state.creatingListModal = true;
      state.creatingListBusy = false;
      state.creatingListError = null;
      render();
    });

  mainSlot!
    .querySelector<HTMLInputElement>('#toggle-auto-categorize')
    ?.addEventListener('change', async (event) => {
      const enabled = (event.currentTarget as HTMLInputElement).checked;
      state.autoCategorize = enabled;
      await saveAutoCategorize(enabled);
      if (enabled) {
        attemptedAutoCategorizeUids.clear();
      } else {
        autoCategorizeAbort?.abort();
      }
      render();
    });
}

function bindCategoryManagerEvents(): void {
  const addCategoryForm = mainSlot!.querySelector<HTMLFormElement>('#add-category-form');
  addCategoryForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const formData = new FormData(addCategoryForm);
    const name = String(formData.get('categoryName') ?? '').trim();
    if (!name) return;
    if (!state.categoryOrder.some((c) => c.toLowerCase() === name.toLowerCase())) {
      await persistCategories([...state.categoryOrder, name]);
    }
  });

  mainSlot!.querySelectorAll<HTMLButtonElement>('[data-move-up]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.moveUp);
      if (idx <= 0 || idx >= state.categoryOrder.length) return;
      const next = state.categoryOrder.slice();
      [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
      await persistCategories(next);
    });
  });

  mainSlot!.querySelectorAll<HTMLButtonElement>('[data-move-down]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.moveDown);
      if (idx < 0 || idx >= state.categoryOrder.length - 1) return;
      const next = state.categoryOrder.slice();
      [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
      await persistCategories(next);
    });
  });

  mainSlot!.querySelectorAll<HTMLButtonElement>('[data-start-rename]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.renamingCategoryIndex = Number(btn.dataset.startRename);
      render();
    });
  });

  mainSlot!.querySelectorAll<HTMLButtonElement>('[data-rename-cancel]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.renamingCategoryIndex = null;
      render();
    });
  });

  mainSlot!.querySelectorAll<HTMLFormElement>('.rename-category-form').forEach((form) => {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const idx = Number(form.dataset.renameIndex);
      const newName = String(new FormData(form).get('newName') ?? '').trim();
      if (!newName || idx < 0 || idx >= state.categoryOrder.length) return;
      const next = state.categoryOrder.slice();
      next[idx] = newName;
      state.renamingCategoryIndex = null;
      await persistCategories(next);
    });
  });

  mainSlot!.querySelectorAll<HTMLButtonElement>('[data-delete-category]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.deleteCategory);
      const next = state.categoryOrder.filter((_, i) => i !== idx);
      await persistCategories(next);
    });
  });
}

void bootstrap();
