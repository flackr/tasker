import { expect, test } from '@playwright/test';
import { startMockCalDavServer } from '@tasker/mock-caldav';
import { TestStepHelper } from '../helpers/test-step-helper';

function makeIcs(
  uid: string,
  summary: string,
  categories: string,
  options?: { status?: string; description?: string; extra?: string },
): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VTODO',
    `UID:${uid}`,
    `SUMMARY:${summary}`,
    ...(categories ? [`CATEGORIES:${categories}`] : []),
    `STATUS:${options?.status ?? 'NEEDS-ACTION'}`,
    ...(options?.description ? [`DESCRIPTION:${options.description}`] : []),
    ...(options?.extra ? [options.extra] : []),
    'LAST-MODIFIED:20260501T100000Z',
    'END:VTODO',
    'END:VCALENDAR',
  ];
  return lines.join('\r\n');
}

test('US-008: Export list as Markdown to clipboard and import Markdown (add & smart replace)', async ({ page }, testInfo) => {
  const tester = new TestStepHelper(page, testInfo);
  tester.setMetadata(
    'Markdown Import & Export',
    'As a user, I want to export my list as Markdown to the clipboard and import a pasted Markdown checklist (either adding items or replacing the list while preserving matched existing tasks).',
  );

  // Stub navigator.clipboard.writeText to deterministically capture exported Markdown
  await page.addInitScript(() => {
    const win = window as unknown as { __copiedMarkdown?: string };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        async writeText(text: string) {
          win.__copiedMarkdown = text;
        },
      },
    });
  });

  const server = await startMockCalDavServer({
    port: 8794,
    auth: { username: 'alice', password: 'secret' },
    tasks: [
      {
        uid: 'apples',
        calendarSlug: 'shopping',
        etag: 'e1',
        ics: makeIcs('apples', 'Apples', 'Produce', { status: 'COMPLETED' }),
      },
      {
        uid: 'milk',
        calendarSlug: 'shopping',
        etag: 'e2',
        ics: makeIcs('milk', 'Milk', 'Dairy', {
          status: 'COMPLETED',
          description: '2% organic',
          extra: 'X-PRESERVE:keep-me',
        }),
      },
    ],
    files: [
      {
        path: 'Notes/tasker-config.json',
        content: JSON.stringify({
          defaultCalendarHref: '/remote.php/dav/calendars/alice/shopping/',
          categories: ['Produce', 'Dairy'],
        }),
        contentType: 'application/json',
      },
    ],
    allowedOrigin: 'http://127.0.0.1:4173',
  });

  try {
    await page.goto('/');
    await page.getByLabel('Nextcloud URL').fill(server.url);
    await page.getByLabel('Username').fill('alice');
    await page.getByLabel('App password').fill('secret');
    await page.getByLabel('Config JSON path').fill('Notes/tasker-config.json');
    await page.getByRole('button', { name: 'Connect' }).click();

    await expect(page.getByTestId('list-panel')).toBeVisible();
    await expect(page.getByTestId('header-status')).toHaveText('Synced');

    // 1. Export Markdown via side drawer → copies categorized sublist Markdown to clipboard
    await page.getByTestId('menu-toggle-btn').click();
    await page.getByTestId('nav-export-markdown').click();
    await expect(page.getByTestId('feedback-banner')).toContainText('Copied 2 items as Markdown');

    const exportedMd = await page.evaluate(
      () => (window as unknown as { __copiedMarkdown?: string }).__copiedMarkdown,
    );
    expect(exportedMd).toBe(
      ['- Produce', '  - [x] Apples', '- Dairy', '  - [x] Milk'].join('\n'),
    );

    // 2. Open Import Markdown modal and paste a checklist with optional categories
    await page.getByTestId('menu-toggle-btn').click();
    await page.getByTestId('nav-import-markdown').click();
    await expect(page.getByTestId('import-modal')).toBeVisible();

    const addMarkdown = [
      '- Bakery',
      '  - [ ] Sourdough',
      '- Frozen',
      '  - [ ] Peas',
    ].join('\n');
    await page.getByTestId('import-markdown-input').fill(addMarkdown);
    await expect(page.getByTestId('import-preview')).toContainText('Ready to import 2 items across 2 categories');

    await tester.step('import-modal', {
      description: 'Import Markdown modal parses nested category sublists and previews the count before adding or replacing',
      verifications: [
        {
          spec: 'Live preview shows 2 items across 2 categories and enables Add / Replace buttons',
          check: async () => {
            await expect(page.getByTestId('import-preview')).toContainText('2 items across 2 categories');
            await expect(page.getByTestId('import-add-btn')).toBeEnabled();
            await expect(page.getByTestId('import-replace-btn')).toBeEnabled();
          },
        },
      ],
    });

    // Click "Add items" → adds Sourdough & Peas while keeping Apples & Milk
    await page.getByTestId('import-add-btn').click();
    await expect(page.getByTestId('import-modal')).toBeHidden();
    await expect(page.getByTestId('pending-badge')).toBeHidden();
    await expect(page.locator('.category-heading')).toHaveText(['Produce', 'Dairy', 'Bakery', 'Frozen']);
    await expect(page.getByTestId('feedback-banner')).toContainText('2 added');

    // 3. Replace list with Markdown matching existing "Milk" (unchecking it without erasing UID/notes/X-PRESERVE)
    await page.getByTestId('menu-toggle-btn').click();
    await page.getByTestId('nav-import-markdown').click();
    await page.getByTestId('import-markdown-input').fill(
      ['- [ ] Milk', '- Dairy', '  - [ ] Greek Yogurt'].join('\n'),
    );
    await page.getByTestId('import-replace-btn').click();
    await expect(page.getByTestId('import-modal')).toBeHidden();
    await expect(page.getByTestId('pending-badge')).toBeHidden();
    await expect(page.locator('.category-heading')).toHaveText(['Dairy']);
    await expect(page.getByTestId('task-list')).toContainText('Milk');
    await expect(page.getByTestId('task-list')).toContainText('Greek Yogurt');
    await expect(page.getByTestId('task-list')).not.toContainText('Apples');
    await expect(page.getByTestId('task-list')).not.toContainText('Sourdough');

    await tester.step('replaced-list', {
      description: 'Replace import matches existing Milk (preserving its UID, Dairy category, notes, and custom ICS), adds Greek Yogurt, and removes unmatched items',
      verifications: [
        {
          spec: 'Only Dairy (Milk unchecked + Greek Yogurt) remains in the list',
          check: async () => {
            await expect(page.locator('.category-heading')).toHaveText(['Dairy']);
            await expect(page.locator('[data-task-uid="milk"]')).toBeVisible();
            await expect(page.locator('[data-task-uid="milk"]')).not.toHaveClass(/completed/);
            await expect(page.getByTestId('task-list')).toContainText('2% organic');
            await expect(page.getByTestId('task-list')).toContainText('Greek Yogurt');
          },
        },
        {
          spec: 'CalDAV server preserved original Milk UID, notes, and X-PRESERVE:keep-me and removed unmatched tasks',
          check: async () => {
            const remote = server.backend.getTasks('shopping');
            expect(remote).toHaveLength(2);
            const milk = remote.find((t) => t.uid === 'milk');
            expect(milk?.ics).toContain('STATUS:NEEDS-ACTION');
            expect(milk?.ics).toContain('DESCRIPTION:2% organic');
            expect(milk?.ics).toContain('X-PRESERVE:keep-me');
            expect(milk?.ics).toContain('CATEGORIES:Dairy');
            expect(remote.some((t) => t.ics.includes('Greek Yogurt'))).toBe(true);
          },
        },
      ],
    });

    tester.generateDocs();
  } finally {
    await server.close();
  }
});
