# Live mode's brain: where each thing lives

Operator, 1 Jan 2027 (vi-8ae849a98f68): live mode's brain links onto the assistant's brain and keeps only what is its own. What both devices can use is shared. What one device needs stays with that device.

**One home per fact, by what the fact is about.** `<live>` is `<PA_HOME>/voice-inbox/live-mode/`.

| What it is about | Home | Who reads it, and when |
|---|---|---|
| The person, their people, money, health, decisions, plans | the assistant's own brain: `<PA_HOME>/topic-brains/<topic>/BRAIN.md`, the memory indexes, and every file of the Ecosystem KB (`PA_KB_SOURCES_PATH`, its folder) | both devices, on demand: the planner asks `{"lookup": ...}` |
| The few facts about the person that the planner nearly always needs | `<live>/notes.md` (the planner gets 800 characters) | both, every planner call |
| How to work, learned, true on any device | `<live>/common.md` | both, every planner call |
| A habit of Android phones, or of this phone | `<live>/phone.md` | phone, every planner call |
| A habit of Macs, or of this Mac | `<live>/mac.md` | Mac, every planner call |
| One app, the same on both devices | `<live>/apps/<app>.md` | both, only while that app is in front or named |
| One app, on one device (buttons, menus, gestures) | `<live>/apps/<app>.phone.md`, `<app>.mac.md` | that device, only while that app is in front or named |
| A general tip about a device or an app, true for anybody | the code: `live-tips/`, with the same file names as `<live>` | every account, together with its own files |
| A rule for everybody | the code: `TALK_STABLE` (live-mode.ts), `MASTER_STABLE` (live-master.ts) | both; the Mac's text is made from the phone's in `src/live-mac.ts`, which also holds what only a Mac needs |
| What went wrong and what was done | `<PA_HOME>/live-mode/improvements.md` | the review, never live mode itself |
| How a mechanism works, and why | `FEATURE-NOTES.md` § live-mode | whoever changes the code |

**Filing a learning.** Ask in this order, and stop at the first yes:
1. Is it about the person, not about working a device? The assistant's brain, in its topic. `notes.md` only when nearly every plan needs it.
2. Is it about one app? That app's file; with `.phone` or `.mac` when it names a gesture, a button or a place only that device has.
3. Would it be just as true on the other device? `common.md`. Otherwise `phone.md` or `mac.md`.
4. Would it help anybody with that device or app? Then it goes into the same file name under `live-tips/`, not into the account's own (operator, 1 Jan 2027, vi-a65cdb3c2c69: yes). It ships to every account and is published, so nothing personal: no name, place, bank or habit of theirs.
5. Would every user need it, always? Then it is a rule in the code, with a test.

**Who reads the files.** Only the planner, the model that works out the steps of a job. The master, the quick sorter and the quick hands read none of them, so a rule one of those needs belongs in the code.

**Limits.** The common and device files together: 800 characters reach the planner. An app: 600 characters. The account's own files come first, then `live-tips/`; a line in both is kept once.

What is over is cut without a word, so replace lines instead of adding them. The app's file name is its label in lowercase with dashes ("Keep Notes" is `keep-notes`).

**What does not travel.** The files in `<live>` belong to one account on one computer; `live-tips/` goes to every account. A personal fact never goes into the code.

**The look-up and private facts** (operator, 1 Jan 2027: live mode may search the whole knowledge base). One Claude call for the notes and one for each 320,000 characters of the KB, all at once.
- A locked phone and the other profile's computer get the notes only, never the KB.
- The prompt forbids passwords, codes and full card or account numbers. `hideNumbers` also masks long digit runs and "password: x" in code, but not every way of writing them.
- After a look-up that found something, a hand-over to the other profile leaves out the phone's lines and the trail. The request itself goes as the person confirmed it.
- Not closed: what the phone already said aloud stays in that session's talk and in the day's record, so it can be repeated within the session after the phone locks.
- The fact found goes to whichever model plans the step, so a backup provider can see that one fact. The notes themselves go to Claude only.

## Only the operator's voice

Live mode refuses speech that does not sound like the operator. The check never makes a line count as meant for the phone, and relaxes no confirmation.

- **Rule:** under 1 s of speech nothing is refused. Else refused below 0.25 (to 1.5 s), 0.30 (to 2 s), 0.35 (to 3 s), 0.40 (3 s and more). A stop always passes, as does everything while the phone makes sound.
- **Files:** `src/voice-check.ts`, `src/voice-check-child.ts`, `scripts/voice_enrol.mjs`. The voiceprint and model are in `<live>/voice/`.
- **Switch:** `<PA_HOME>/live-mode/voice-check.json` with `{"on": false}`. By voice, for one session: "listen to everyone" and "listen only to me". "Listen to everyone" counts only when that line itself scored 0.35 or more as the operator (from 0.4 s), and only once; else it is ordinary speech.
- **Enrol:** `node scripts/voice_enrol.mjs --model <onnx> --out <live>/voice <wav files or folders>`, 16 kHz mono 16-bit WAV.
- **Limits:** phone only. Short words pass whoever says them. With no print, package or answer within 400 ms, nothing changes.

Details: `FEATURE-NOTES.md` § live-mode.
