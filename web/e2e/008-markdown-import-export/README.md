# Test: Markdown Import & Export

As a user, I want to export my list as Markdown to the clipboard and import a pasted Markdown checklist (either adding items or replacing the list while preserving matched existing tasks).

## Import Markdown modal parses nested category sublists and previews the count before adding or replacing

![Import Markdown modal parses nested category sublists and previews the count before adding or replacing](./screenshots/000-import-modal.png)

**Verifications:**
- [x] Live preview shows 2 items across 2 categories and enables Add / Replace buttons

---

## Replace import matches existing Milk (preserving its UID, Dairy category, notes, and custom ICS), adds Greek Yogurt, and removes unmatched items

![Replace import matches existing Milk (preserving its UID, Dairy category, notes, and custom ICS), adds Greek Yogurt, and removes unmatched items](./screenshots/001-replaced-list.png)

**Verifications:**
- [x] Only Dairy (Milk unchecked + Greek Yogurt) remains in the list
- [x] CalDAV server preserved original Milk UID, notes, and X-PRESERVE:keep-me and removed unmatched tasks

---

