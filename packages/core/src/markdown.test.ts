import { describe, expect, it } from 'vitest';
import {
  parseMarkdownTasks,
  planMarkdownImport,
  serializeTasksToMarkdown,
} from './markdown.js';
import type { Task } from './types.js';

function makeTask(overrides: Partial<Task> & { uid: string; summary: string }): Task {
  return {
    calendarHref: '/cal/shopping/',
    status: 'NEEDS-ACTION',
    categories: [],
    ...overrides,
  };
}

describe('Markdown task parsing, serialization, and smart import planning', () => {
  it('parses flat checklists and nested bullet category sublists', () => {
    const md = [
      '- Produce',
      '  - [ ] Apples',
      '  - [x] Bananas',
      '- **Dairy:**',
      '\t* [X] Whole Milk',
      '- [ ] Paper towels',
      '## Bakery',
      '- [ ] Sourdough bread',
    ].join('\n');

    expect(parseMarkdownTasks(md)).toEqual([
      { summary: 'Apples', completed: false, category: 'Produce' },
      { summary: 'Bananas', completed: true, category: 'Produce' },
      { summary: 'Whole Milk', completed: true, category: 'Dairy' },
      { summary: 'Paper towels', completed: false },
      { summary: 'Sourdough bread', completed: false, category: 'Bakery' },
    ]);
  });

  it('serializes categorized tasks as top-level bullets with indented checkbox sublists and uncategorized as flat checkboxes', () => {
    const tasks: Task[] = [
      makeTask({ uid: '1', summary: 'Milk', categories: ['Dairy'], status: 'NEEDS-ACTION' }),
      makeTask({ uid: '2', summary: 'Bananas', categories: ['Produce'], status: 'COMPLETED' }),
      makeTask({ uid: '3', summary: 'Apples', categories: ['Produce'], status: 'NEEDS-ACTION' }),
      makeTask({ uid: '4', summary: 'Paper towels', categories: [], status: 'NEEDS-ACTION' }),
    ];

    const md = serializeTasksToMarkdown(tasks, ['Produce', 'Dairy']);
    expect(md).toBe(
      [
        '- Produce',
        '  - [ ] Apples',
        '  - [x] Bananas',
        '- Dairy',
        '  - [ ] Milk',
        '- [ ] Paper towels',
      ].join('\n'),
    );

    // Round-trips losslessly back into structured items
    expect(parseMarkdownTasks(md)).toEqual([
      { summary: 'Apples', completed: false, category: 'Produce' },
      { summary: 'Bananas', completed: true, category: 'Produce' },
      { summary: 'Milk', completed: false, category: 'Dairy' },
      { summary: 'Paper towels', completed: false },
    ]);
  });

  it('matches existing tasks in replace mode so they are preserved rather than erased', () => {
    const existing: Task[] = [
      makeTask({
        uid: 'u-apples',
        summary: 'Apples',
        categories: ['Produce'],
        status: 'NEEDS-ACTION',
        description: 'Honeycrisp',
        rawIcs: 'X-CUSTOM:keep-me',
      }),
      makeTask({
        uid: 'u-milk',
        summary: 'Milk',
        categories: ['Dairy'],
        status: 'COMPLETED',
        description: '2%',
      }),
      makeTask({
        uid: 'u-old',
        summary: 'Old Cereal',
        categories: ['Pantry'],
        status: 'NEEDS-ACTION',
      }),
    ];

    // Paste flat checklist without categories + new categorized item
    const parsed = parseMarkdownTasks(
      [
        '- [ ] apples', // matches existing Apples unchanged (except casing) — keeps existing Produce category & notes!
        '- [ ] Milk', // matches existing Milk — unchecks it, preserves Dairy category & notes!
        '- Frozen',
        '  - [ ] Peas', // brand new item in new category
      ].join('\n'),
    );

    const plan = planMarkdownImport(existing, parsed, {
      mode: 'replace',
      categoryOrder: ['Produce', 'Dairy'],
    });

    expect(plan.toCreate).toEqual([
      { summary: 'Peas', completed: false, categories: ['Frozen'] },
    ]);
    expect(plan.toUpdate.map((t) => ({ uid: t.uid, summary: t.summary, status: t.status, categories: t.categories, description: t.description, rawIcs: t.rawIcs }))).toEqual([
      {
        uid: 'u-apples',
        summary: 'apples',
        status: 'NEEDS-ACTION',
        categories: ['Produce'],
        description: 'Honeycrisp',
        rawIcs: 'X-CUSTOM:keep-me',
      },
      {
        uid: 'u-milk',
        summary: 'Milk',
        status: 'NEEDS-ACTION',
        categories: ['Dairy'],
        description: '2%',
        rawIcs: undefined,
      },
    ]);
    expect(plan.toDelete.map((t) => t.uid)).toEqual(['u-old']);
    expect(plan.newCategories).toEqual(['Frozen']);
  });

  it('preserves unmatched existing items in add mode and avoids unnecessary updates when identical', () => {
    const existing: Task[] = [
      makeTask({ uid: 'u-apples', summary: 'Apples', categories: ['Produce'], status: 'NEEDS-ACTION' }),
      makeTask({ uid: 'u-milk', summary: 'Milk', categories: ['Dairy'], status: 'NEEDS-ACTION' }),
    ];

    const parsed = parseMarkdownTasks('- produce\n  - [ ] Apples\n  - [x] Strawberries');
    const plan = planMarkdownImport(existing, parsed, {
      mode: 'add',
      categoryOrder: ['Produce', 'Dairy'],
    });

    expect(plan.unchangedCount).toBe(1);
    expect(plan.toUpdate).toEqual([]);
    expect(plan.toDelete).toEqual([]);
    expect(plan.toCreate).toEqual([
      { summary: 'Strawberries', completed: true, categories: ['Produce'] },
    ]);
    expect(plan.newCategories).toEqual([]);
  });
});
