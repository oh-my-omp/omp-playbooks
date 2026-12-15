---
title: Reading and posting timeline records
when: before posting a timeline record or reading a timeline
---
# Timeline

Read a timeline with `read playbook://<doc>[/<run>]/timeline[?after=<n>&limit=<n>]`; a truncated read returns `next_after` for the next page.

A simple post can also be written to the same URL: `write playbook://<doc>[/<run>]/timeline[?kind=…&block=…&launch=…&next=…&quote=…]`, with the record text as the content.
