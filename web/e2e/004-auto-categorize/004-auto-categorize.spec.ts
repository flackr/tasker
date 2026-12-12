import { expect, test } from '@playwright/test';
import { startMockCalDavServer } from '@tasker/mock-caldav';
import { TestStepHelper } from '../helpers/test-step-helper';

function makeUncategorizedIcs(uid: string, summary: string): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VTODO',
    `UID:${uid}`,
    `SUMMARY:${summary}`,
    'STATUS:NEEDS-ACTION',
    'LAST-MODIFIED:20260501T100000Z',
    'END:VTODO',
    'END:VCALENDAR',
  ].join('\r\n');
}

test('US-004: Auto-categorize uncategorized tasks using the browser Prompt API', async ({ page }, testInfo) => {
  const tester = new TestStepHelper(page, testInfo);
  tester.setMetadata(
    'On-Device AI Auto-Categorize (Prompt API)',
    'As a user with a browser supporting the Web Prompt API (LanguageModel), I want to enable Auto-Categorize so uncategorized tasks are stepped through one by one and assigned to matching categories automatically.',
  );

  // Inject a deterministic browser Prompt API (LanguageModel) implementation with an optional gate
  // so we can verify typing in the inline add box is never disrupted while AI categorizes in background.
  await page.addInitScript(() => {
    const promptLog: string[] = [];
    let releaseCheddar: (() => void) | null = null;
    let cheddarGateEnabled = false;
    (window as unknown as { __promptCalls: string[] }).__promptCalls = promptLog;
    (window as unknown as { __enableCheddarGate: () => void }).__enableCheddarGate = () => {
      cheddarGateEnabled = true;
    };
    (window as unknown as { __releaseCheddar: () => void }).__releaseCheddar = () => {
      cheddarGateEnabled = false;
      releaseCheddar?.();
      releaseCheddar = null;
    };
    (window as unknown as { LanguageModel: unknown }).LanguageModel = {
      async availability() {
        return 'available';
      },
      async create() {
        return {
          async prompt(input: string) {
            promptLog.push(input);
            if (/Cheddar/i.test(input) && cheddarGateEnabled) {
              await new Promise<void>((resolve) => {
                releaseCheddar = resolve;
              });
            }
            if (/Bananas|Avocados/i.test(input)) return JSON.stringify({ category: 'Produce' });
            if (/Sourdough/i.test(input)) return JSON.stringify({ category: 'Bakery' });
            if (/Milk|Cheddar/i.test(input)) return JSON.stringify({ category: 'Dairy' });
            return JSON.stringify({ category: null });
          },
          destroy() {},
        };
      },
    };
  });

  const server = await startMockCalDavServer({
    port: 8790,
    auth: { username: 'alice', password: 'secret' },
    tasks: [
      { uid: 'bananas', calendarSlug: 'shopping', etag: 'e1', ics: makeUncategorizedIcs('bananas', 'Bananas') },
      { uid: 'milk', calendarSlug: 'shopping', etag: 'e2', ics: makeUncategorizedIcs('milk', 'Whole Milk') },
      { uid: 'bread', calendarSlug: 'shopping', etag: 'e3', ics: makeUncategorizedIcs('bread', 'Sourdough Loaf') },
    ],
    files: [
      {
        path: 'Notes/tasker-config.json',
        content: JSON.stringify({
          defaultCalendarHref: '/remote.php/dav/calendars/alice/shopping/',
          categories: ['Produce', 'Bakery', 'Dairy'],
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
    await expect(page.getByTestId('run-auto-categorize')).toContainText('Auto-categorize (3)');

    // Open Settings via side drawer and verify Prompt API availability + enable Auto-Categorize
    await page.getByTestId('menu-toggle-btn').click();
    await page.getByTestId('nav-settings').click();
    await expect(page.getByTestId('ai-availability-badge')).toHaveText('Local AI ready');
    await page.getByTestId('auto-categorize-toggle').check();

    await tester.step('settings-enabled', {
      description: 'Settings detects the browser Prompt API and lets the user enable Auto-Categorize',
      verifications: [
        {
          spec: 'Prompt API badge shows Local AI ready',
          check: async () => await expect(page.getByTestId('ai-availability-badge')).toHaveText('Local AI ready'),
        },
        {
          spec: 'Auto-categorize setting is checked',
          check: async () => await expect(page.getByTestId('auto-categorize-toggle')).toBeChecked(),
        },
      ],
    });

    // Switch back to Shopping list via side drawer → automatically steps through the 3 uncategorized items
    await page.getByTestId('menu-toggle-btn').click();
    await page.getByTestId('list-option-Shopping').click();

    await expect(page.locator('.category-heading')).toHaveText(['Produce', 'Bakery', 'Dairy']);
    await expect(page.getByTestId('ai-progress-banner')).toBeHidden();
    await expect(page.getByTestId('run-auto-categorize')).toBeHidden();
    await expect(page.getByTestId('pending-badge')).toBeHidden();

    await tester.step('auto-categorized-list', {
      description: 'On-device AI steps through all 3 uncategorized items and assigns them into Produce, Bakery, and Dairy',
      verifications: [
        {
          spec: 'All 3 items are grouped into Produce, Bakery, and Dairy in category order',
          check: async () => {
            const headings = await page.locator('.category-heading').allTextContents();
            expect(headings).toEqual(['Produce', 'Bakery', 'Dairy']);
          },
        },
        {
          spec: 'Prompt API was called individually for each uncategorized task',
          check: async () => {
            const calls = await page.evaluate(
              () => (window as unknown as { __promptCalls: string[] }).__promptCalls.length,
            );
            expect(calls).toBe(3);
          },
        },
        {
          spec: 'CalDAV server persisted the assigned CATEGORIES for all 3 tasks',
          check: async () => {
            const remote = server.backend.getTasks('shopping');
            expect(remote.find((t) => t.uid === 'bananas')?.ics).toContain('CATEGORIES:Produce');
            expect(remote.find((t) => t.uid === 'bread')?.ics).toContain('CATEGORIES:Bakery');
            expect(remote.find((t) => t.uid === 'milk')?.ics).toContain('CATEGORIES:Dairy');
          },
        },
      ],
    });

    // Add "Cheddar Cheese" inline with Enter, then start typing "Avocados" WHILE background AI is categorizing Cheddar!
    await page.evaluate(() => (window as unknown as { __enableCheddarGate: () => void }).__enableCheddarGate());
    const addInput = page.getByTestId('inline-add-input');
    await addInput.click();
    // Tag the exact DOM element so we can prove background categorization never replaces it
    await page.evaluate(() => {
      const el = document.querySelector('#inline-add-summary');
      if (el) (el as unknown as { __marker: string }).__marker = 'persistent-input';
    });
    await addInput.fill('Cheddar Cheese');
    await addInput.press('Enter');
    await expect(addInput).toHaveValue('');
    await expect(addInput).toBeFocused();
    await expect(page.getByTestId('ai-progress-banner')).toContainText('Cheddar Cheese');

    // Type the next item while background auto-categorization finishes for Cheddar Cheese
    await addInput.fill('Avocados');
    await page.evaluate(() => (window as unknown as { __releaseCheddar: () => void }).__releaseCheddar());
    await expect(page.locator('[data-category="Dairy"]')).toContainText('Cheddar Cheese');

    // Verify DOM node was NOT replaced and typed "Avocados" + focus are 100% intact!
    await expect(addInput).toHaveValue('Avocados');
    await expect(addInput).toBeFocused();
    const markerIntact = await page.evaluate(
      () => (document.querySelector('#inline-add-summary') as unknown as { __marker?: string })?.__marker === 'persistent-input',
    );
    expect(markerIntact).toBe(true);

    // Press Enter to submit Avocados as well → queued AI pass automatically categorizes it into Produce!
    await addInput.press('Enter');
    await expect(page.locator('[data-category="Produce"]')).toContainText('Avocados');
    await expect(page.getByTestId('ai-progress-banner')).toBeHidden();
    await expect(page.getByTestId('pending-badge')).toBeHidden();
    // Blur input so screenshot shows clean resting list
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

    await tester.step('quick-add-auto-categorized', {
      description: 'Rapid inline Enter additions are auto-categorized in the background (Cheddar Cheese → Dairy, Avocados → Produce) without replacing the input DOM or losing typed text',
      verifications: [
        {
          spec: 'Cheddar Cheese appears inside Dairy and Avocados appears inside Produce',
          check: async () => {
            await expect(page.locator('[data-category="Dairy"]')).toContainText('Cheddar Cheese');
            await expect(page.locator('[data-category="Produce"]')).toContainText('Avocados');
          },
        },
        {
          spec: 'Server persisted both tasks with their assigned CATEGORIES',
          check: async () => {
            const remote = server.backend.getTasks('shopping');
            expect(remote.find((t) => t.ics.includes('Cheddar Cheese'))?.ics).toContain('CATEGORIES:Dairy');
            expect(remote.find((t) => t.ics.includes('Avocados'))?.ics).toContain('CATEGORIES:Produce');
          },
        },
      ],
    });

    tester.generateDocs();
  } finally {
    await server.close();
  }
});
