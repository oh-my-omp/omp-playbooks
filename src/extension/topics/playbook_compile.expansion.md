---
title: What compiling expands and when to refetch
when: before compiling blocks or refreshing a file or GitHub reference
---
# Compiling

Compiling replaces every slot use with its current value and expands every `((…))` reference into the text it points to; the syntax of both is in `help://playbook_open/slots-references`.

External references (`file:` paths and GitHub URLs) are fetched the first time a compile or check needs them and reused afterwards. When the source changed since, refetch those targets: the new copy replaces the old one and the checks of every block that uses it are computed again. Refetch and compile can be asked for in the same call.
