# Test: Compact Mobile Layout, Side Drawer & Per-List Categories

As a mobile user, I want a compact single-line header showing the active list and sync status, a side drawer for switching lists and opening Categories/Settings, per-list categories, and a + button to open the new-task dialog.

## Side drawer lists all task lists alongside Categories and Settings while keeping the header to a single line

![Side drawer lists all task lists alongside Categories and Settings while keeping the header to a single line](./screenshots/000-side-drawer-open.png)

**Verifications:**
- [x] Side drawer shows Shopping (active), Hardware, Categories, and Settings

---

## Mobile view shows a single-line Hardware header, Hardware tasks sorted by its own categories, and a floating + button

![Mobile view shows a single-line Hardware header, Hardware tasks sorted by its own categories, and a floating + button](./screenshots/001-switched-to-hardware.png)

**Verifications:**
- [x] Header shows Hardware and Synced on a single line
- [x] Hardware tasks are grouped Electrical before Fasteners and + button is visible

---

## Tapping the + button opens the Add Task modal with Hardware categories, notes, and priority

![Tapping the + button opens the Add Task modal with Hardware categories, notes, and priority](./screenshots/002-add-task-modal.png)

**Verifications:**
- [x] Add Task dialog is visible with Electrical and Fasteners options

---

## Categories view edits categories specifically for Hardware without modifying Shopping

![Categories view edits categories specifically for Hardware without modifying Shopping](./screenshots/003-per-list-categories.png)

**Verifications:**
- [x] Hardware Categories shows Electrical, Fasteners, Lumber
- [x] Remote tasker-config.json preserves Shopping categories independently from Hardware

---

## User creates a new "Camping" VTODO task list from the side drawer, switches into it, and adds an item

![User creates a new "Camping" VTODO task list from the side drawer, switches into it, and adds an item](./screenshots/004-created-new-list.png)

**Verifications:**
- [x] Header shows Camping with Synced status and Tent is listed
- [x] Mock CalDAV server created the VTODO "camping" calendar and persisted Tent

---

