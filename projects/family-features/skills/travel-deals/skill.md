---
cron: "0 9 * * 5"
on_missed: latest
timeout: 1500
idle_timeout: 1500
operator_output: true
description: Weekly travel deals for coming long weekends.
cmd: /bin/sh "${PA_FRAMEWORK_ROOT}/projects/family-features/run.sh" features run travel-deals --card
---

# travel-deals

Picks up to three deals from travel mail that suit the coming long weekends.
Off until the person turns it on.
To turn it off or on, use Settings, Extras, or the commands under "Family features" in your notes, which also remember what the person likes.
The command runs by itself on its schedule. Do not do this work by hand from mail.
