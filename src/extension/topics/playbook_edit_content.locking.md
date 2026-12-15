---
title: Block lock and interrupts while editing content
when: before editing an existing block, or after a NotLocked error
---
# Block lock

One call takes the block's lock, applies the title, text, panel or find/replace change, and releases the lock. The person may take the block back in the pane (an interrupt) while the call holds the lock; the call then fails with `NotLocked` and nothing is applied. Read the block again before deciding whether to edit it.

The change touches a task body or a design, never a design's `requirement`, which only the person writes. Block kinds, panels and the Where/What/How outline the text must keep are in `help://playbook_open/format-outline`.
