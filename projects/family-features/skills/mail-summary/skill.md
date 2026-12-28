---
cron: "30 1,13 * * *"
on_missed: latest
timeout: 1500
idle_timeout: 1500
operator_output: true
description: Morning and evening summary of new mail.
cmd: /bin/sh "${PA_FRAMEWORK_ROOT}/projects/family-features/run.sh" features run mail-summary --card
---

# mail-summary

Sends a short summary of new mail: what needs attention, what is good to know, and what was skipped.
To turn it off or on, use Settings, Extras, or the commands under "Family features" in your notes, which also choose newsletters.
The command runs by itself on its schedule. Do not do this work by hand from mail.
