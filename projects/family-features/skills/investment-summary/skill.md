---
cron: "15 10 8 * *"
on_missed: latest
timeout: 1500
idle_timeout: 1500
operator_output: true
description: Monthly summary of investments from mail.
cmd: /bin/sh "${PA_FRAMEWORK_ROOT}/projects/family-features/run.sh" features run investment-summary --card
---

# investment-summary

Sums up what the statements in mail say. It gives no advice.
To turn it off or on, use Settings, Extras, or the commands under "Family features" in your notes.
The command runs by itself on its schedule. Do not do this work by hand from mail.
