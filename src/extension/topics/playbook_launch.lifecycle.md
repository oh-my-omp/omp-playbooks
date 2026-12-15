---
title: When to use Launch operations directly
when: before creating, binding, rebasing or closing a Launch
---
# Launch operations

Run a prompt block from eval with `playbook.agent` / `playbook.result` or `playbook.run`: they create, bind and close the Launch for you. Create a Launch with this tool for an orchestration block, then run it with `playbook.exec`; the whole flow, rebasing after `block_changed` and closing are in `help://playbook_open/execution`.

Inspect a Launch with `read playbook://<doc>[/<run>]/launches/<id>`.
