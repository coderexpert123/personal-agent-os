---
cron: "0 4 * * *"
on_missed: latest
timeout: 1500
idle_timeout: 1500
operator_output: true
description: Reminds you before bills are due.
cmd: /bin/sh "${PA_FRAMEWORK_ROOT}/projects/family-features/run.sh" features run bill-reminders --card
---

# bill-reminders

Finds card, utility, loan and insurance bills in mail and reminds 3 days, 1 day and on the due date.
To turn it off or on, use Settings, Extras, or the commands under "Family features" in your notes, which also mark a bill as paid.
The command runs by itself on its schedule. Do not do this work by hand from mail.
