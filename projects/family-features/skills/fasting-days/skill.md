---
cron: "30 0 * * *"
on_missed: latest
timeout: 1500
idle_timeout: 1500
operator_output: true
description: Fasting day reminders.
cmd: /bin/sh "${PA_FRAMEWORK_ROOT}/projects/family-features/run.sh" features run fasting-days --card
---

# fasting-days

Reminds 5 and 3 days before each fasting day, on the eve and on the day. Needs no Google.
This run also keeps the family features up to date.
Off until the person turns it on.
To turn it off or on, use Settings, Extras, or the commands under "Family features" in your notes.
The command runs by itself on its schedule. Do not do this work by hand from mail.
