---
title: Inspecting checks before reporting a verdict
when: before submitting a check verdict
---
# Check flow

1. Inspect first: `read playbook://<doc>[/<run>]/checks` returns the deterministic findings, the judge questions and the check `version`, with an inline hint for the report.
2. Then report the verdict for the blocks you inspected, under that `version`. A report for an older version, or one made stale by a later edit or refetch, is not kept.

Checks never gate a launch: a failing or missing verdict does not stop a block from running.
