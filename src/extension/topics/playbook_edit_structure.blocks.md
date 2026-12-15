---
title: Adding, moving, removing blocks and their metadata
when: before adding a block, or changing a block's place, agent, isolation, status or tracking
---
# Block structure

A new block starts as `todo`; a new design block starts with an empty `requirement` for the person to fill in. Block kinds and the fields each one carries are in `help://playbook_open/format-outline`.

Moving, removing or changing the metadata of an existing block takes that block's lock for the one call. When the person takes the block back in the pane first, the call fails with `NotLocked` and nothing is applied; read the block again before retrying.

Agent, isolation and tracking apply only to task blocks. Changing a block's agent or isolation preset changes neither its compiled text nor triggers a `block_changed` notice; a new Launch carries a preset only when every root block presets the same value.
