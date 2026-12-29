# Live mode: talk to your Android phone

Live mode lets you talk to your Android phone while your assistant uses your apps for you. You say "compare cab prices to the airport" or "send Sam the address on WhatsApp", and it opens the apps, reads the screens and presses the buttons. It is built to ask you before a press that sends, pays, books or deletes, but that check can miss.

This guide sets up everything live mode uses, on your own computer and your own accounts:

- **Google sign-in** for the app, so only your Google account gets in
- **Tailscale**, a private link between your phone and your computer
- **Cloudflare**, so the app also works on mobile data, without Tailscale
- **the Android app**, built on your own computer
- **the phone link**, which live mode uses for real touches

Plan about an hour. You need the basic setup first: [the step-by-step guide](QUICKSTART.md), steps 1 to 5. Your computer must be on and awake while you use live mode, because that is where the thinking happens.

Jump to: [1. Keys](#1-the-keys-live-mode-uses) · [2. Google](#2-google-sign-in) · [3. Tailscale](#3-tailscale) · [4. Cloudflare](#4-cloudflare-for-mobile-data) · [5. Sign-in gateway](#5-the-sign-in-gateway) · [6. The app](#6-build-and-install-the-app) · [7. Phone link](#7-the-phone-link) · [8. Use it](#8-switch-it-on)

## 1. The keys live mode uses

Live mode hears you through a speech service, decides with Claude, and presses with a small, fast model.

- **Claude Code**, installed and signed in on this computer. Live mode keeps a Claude model ready so each answer starts in about two seconds.
- **Deepgram**, for hearing. New accounts get free credit: [sign up](https://console.deepgram.com/signup), make an API key.
- **TypeSafe**, for the small model (Jev) that sorts what you say and picks what to press on each screen: get a key at [typesafe.ai](https://typesafe.ai). It is pay as you go: [$0.042 per million input tokens](https://typesafe.ai/pricing), checked in December 2026.
- **Groq**, optional, as a free backup for hearing and thinking: [make a key](https://console.groq.com/keys).

Add them to `~/.pa/secrets.env` (on Windows `%USERPROFILE%\.pa\secrets.env`):

```text
DEEPGRAM_API_KEY=your-deepgram-key
TYPESAFE_API_KEY=your-typesafe-key
GROQ_API_KEY=your-groq-key
```

## 2. Google sign-in

Every sign-in to the app goes through Google. Only the Google accounts you list can get in.

1. Open the [Google Cloud console](https://console.cloud.google.com/apis/credentials) and make a project (any name).
2. If it asks, set up the **OAuth consent screen**: choose **External**, fill in the app name and your email, and add your own Gmail address as a **test user**.
3. Choose **Create credentials**, then **OAuth client ID**, then **Web application**.
4. Leave the redirect addresses for now: you add them in steps 3 to 5, as each address appears. The first one is your own computer:

   ```text
   http://127.0.0.1:8787/api/v1/auth/callback
   ```

5. Copy the client ID and secret into `secrets.env`:

   ```text
   GOOGLE_SSO_CLIENT_ID=1234-abcd.apps.googleusercontent.com
   GOOGLE_SSO_CLIENT_SECRET=your-client-secret
   ```

6. Open `~/.pa/config.yaml` and add this under `voice_inbox:` (keep the spaces at the start of each line). Use your own Gmail address:

   ```yaml
   voice_inbox:
     sso:
       redirect_origins:
         - http://127.0.0.1:8787
       allowlist:
         - email: you@gmail.com
           role: operator
   ```

7. Restart the app and open <http://127.0.0.1:8787>. Choose **Sign in with Google**.

The client ID and secret are read only from `secrets.env`. To let someone else in with their own separate space, add their email with `role: member`.

## 3. Tailscale

Tailscale privately links your own devices, at home or away. Only devices signed in to your Tailscale account can reach your computer this way.

1. Install [Tailscale](https://tailscale.com/download) on the computer and on the phone, and sign in to **the same account** on both.
2. On the computer, while the app is running:

   ```bash
   tailscale serve --bg 8787
   ```

   On a Mac without the `tailscale` command, use `/Applications/Tailscale.app/Contents/MacOS/Tailscale serve --bg 8787`. If it says HTTPS is off, turn on **HTTPS Certificates** on the [DNS page](https://login.tailscale.com/admin/dns) and run it again.
3. It prints your private address, such as `https://my-laptop.tail1234.ts.net`. Add it in two places:
   - in `config.yaml`, under `redirect_origins`
   - in the Google client, as `https://my-laptop.tail1234.ts.net/api/v1/auth/callback`

## 4. Cloudflare, for mobile data

Tailscale needs its app switched on. The Cloudflare relay gives your computer a web address that works from anywhere, on Wi-Fi or mobile data. You need a free [Cloudflare account](https://dash.cloudflare.com/sign-up); Cloudflare may ask for a payment card for its file storage (R2), which the relay uses. Normal use stays in the free allowance.

```bash
cd projects/voice-inbox
node scripts/relay_setup.mjs
```

It opens the browser so you can sign in to Cloudflare, then prints your address, such as `https://voice-inbox-relay.you.workers.dev`. If it stops and names something to turn on, do that and run it again. Add the address in the same two places as in step 3.

The address works only while the relay's connection runs on your computer. On a Mac and on Windows the setup starts it by itself, also after a restart. On Linux, load your secrets file and leave the connection running: `set -a; . ~/.pa/secrets.env; set +a; node scripts/relay_poller.mjs`.

## 5. The sign-in gateway

The Android app signs in through one more small Cloudflare service, the gateway. It sends you to Google and back into the app.

```bash
cd projects/voice-inbox
node scripts/gateway_setup.mjs deploy --name my-pa-gateway --app-package com.personalagentos.voiceinbox
```

It prints the gateway's address, such as `https://my-pa-gateway.you.workers.dev`. Add `https://my-pa-gateway.you.workers.dev/callback` and `https://my-pa-gateway.you.workers.dev/connect` to the Google client (sign-in and connecting a Google account; never share one address between them).

Then tell the gateway about this computer. Use your Gmail address, and the addresses from steps 3 and 4:

```bash
node scripts/gateway_setup.mjs enrol --instance home --owner you@gmail.com \
  --origin https://my-laptop.tail1234.ts.net --origin https://voice-inbox-relay.you.workers.dev
node scripts/gateway_setup.mjs keys
```

`enrol` saves a token in `secrets.env` and works once. To change the addresses later, run it again with `--origins-only` instead of `--owner`. The last command prints a few lines. Add them to `config.yaml` like this, and restart the app:

```yaml
voice_inbox:
  gateway:
    url: https://my-pa-gateway.you.workers.dev
    instance_id: home
    label: Home
    direct_origin: https://my-laptop.tail1234.ts.net
    relay_origin: https://voice-inbox-relay.you.workers.dev
    pass_keys:
      - {kid: ..., kty: EC, crv: P-256, x: ..., y: ...}   # the lines `keys` printed
```

## 6. Build and install the app

The app is built on your own computer, for your own gateway. You need a Java JDK (17 or newer) and the Android SDK. The simplest way to get both is to install [Android Studio](https://developer.android.com/studio) and open it once. Mac, Windows and Linux all work.

```bash
cd projects/voice-inbox
node scripts/build_app.mjs --gateway https://my-pa-gateway.you.workers.dev
```

It takes under a minute. The first build makes your own signing key and keeps it in `~/.pa`. Keep it: updates must be signed with the same key. At the end it prints the key's fingerprint. Give it to the gateway, so Android trusts the sign-in link:

```bash
node scripts/gateway_setup.mjs deploy --name my-pa-gateway --app-package com.personalagentos.voiceinbox --app-cert <the fingerprint>
```

Wait for that second deploy to finish: until then the app cannot sign in. Then, with Tailscale on and the app running on the computer, open `https://my-laptop.tail1234.ts.net/download/VoiceInbox-1.0.0.apk` on the phone (your own Tailscale address), and allow the install when Android asks. Open the app and choose **Sign in with Google**.

The app asks for several permissions as you set it up and start using it. Allow them:

- **Notifications** (Android 13 and newer, on first open), so replies and prompts reach you.
- **Battery optimisation exemption** (once you sign in), so Android does not pause the connection in the background.
- **Display over other apps** (for the words on screen) and the **accessibility service** (to read and press on screens). On Android 13 and newer, Android first hides the accessibility switch: open **Settings**, **Apps**, **Voice Inbox**, the menu at the top right, then **Allow restricted settings**.
- **Microphone**, the first time you switch on live mode in step 8.

## 7. The phone link

The app presses most buttons itself. Some apps ignore those presses, so live mode then makes a real touch through Android's debugging link. This is also how your assistant can work the phone for you.

1. On the phone, turn on **Developer options**: **Settings**, **About phone**, tap **Build number** seven times.
2. In **Developer options**, turn on **Wireless debugging**. Tap it, then **Pair device with pairing code**.
3. On the computer, install Android's [platform tools](https://developer.android.com/tools/releases/platform-tools) (Android Studio already has them). With the phone on the same Wi-Fi, pair with the address and code the pairing window shows:

   ```bash
   adb pair 192.168.1.20:41234
   ```

   Then connect through the phone's Tailscale address (in the Tailscale app), so it also works away from home. The port is the one under **Wireless debugging**, not the pairing port:

   ```bash
   adb connect 100.101.102.103:38411
   ```
4. Give the app the right to keep debugging on after a restart:

   ```bash
   adb shell pm grant com.personalagentos.voiceinbox android.permission.WRITE_SECURE_SETTINGS
   ```

5. Tell the assistant where the phone is. Make `~/.pa/voice-inbox/phone-control.json`:

   ```json
   {"adb": "adb", "devices": ["100.101.102.103:38411"]}
   ```

   Use the same address and port you gave `adb connect`. The port changes when wireless debugging restarts; the app reports the new one to the computer by itself.

   In the Tailscale app on the phone, if **split tunneling** is on, include **Shell**, or the link times out on mobile data.

Away from Wi-Fi, Android switches wireless debugging off. Live mode still works then: the app's own presses go on, and only the real touches wait until you are back on Wi-Fi.

## 8. Switch it on

Hold the app's icon and choose **Live mode**, or use the button on the app's notification. Then just talk.

- It shows short words at the bottom of the screen, and beeps when it asks you something. It never speaks.
- An answer longer than two lines opens as a floating note over your screen. It can also be a flow chart, chart, table or drawing. You can drag, throw or pinch a note, make it small and bring it back, or save it to your inbox.
- Say "stop" to stop what it is doing, and "stop listening" to switch it off. It also switches off after 3 quiet minutes.
- Before a press that sends, pays, books or deletes, it asks you, and names what and how much.
- Quick hands, for tasks where seconds count, are new and switched off in the apps while their last checks are done. An empty file named `hands.on` in the `live-mode` folder of the assistant's data (`~/.pa/live-mode/hands.on` by default) switches them on. Then you can ask live mode to book as soon as the tickets go on sale: it watches the page and presses at that moment. It asks you for that press beforehand, and your yes counts for that task only, for ten minutes at most.
- Live mode does not read or press inside the apps on [a short built-in list](../projects/voice-inbox/android/app/src/main/java/com/personalagentos/voiceinbox/BubbleDenylist.java). It holds a few Indian bank and payment apps and some password managers. A screen with a password box is left to you too.
- **Anything else can be read and sent to the AI services, as text or a picture.** That includes every bank or payment app not on that list, bank websites, Google Password Manager, Samsung Pass and a password you have made visible. It also includes notifications showing balances or codes. Switch live mode off before you open any of these.
- These limits are for live mode only. A job passed to your assistant on the computer can use any app on the phone, once you say yes to it.
- **Settings, This app, Live mode: full access** removes the limits. Live mode then reads those screens, makes payments, and types the PINs and passwords you say. It stays on until you switch it off, so leave it off unless you are sure.
- A bigger job, such as research or a document, goes to your assistant on the computer, after it asks you.

## 9. On a Mac

The same live mode works a Mac's apps. It needs only the keys from step 1: no phone, no Tailscale and no phone link. You need macOS 14.2 or later and Apple's command line tools (`xcode-select --install`).

1. On the Mac your assistant runs on, build and install the app:

   ```bash
   projects/voice-inbox/mac/build.sh
   ```

   It puts **Live Mode** in the Applications folder of your home folder. If your assistant uses another folder or port, put `PA_HOME=... PORT=...` in front.
2. Open **Live Mode**. A small wave appears in the menu bar.
3. Press **Control + Option + L**, or choose **Switch live mode on** in that menu. macOS asks for **Microphone** and **Accessibility** (to read the window and press). **Screen Recording** is optional: with it, live mode also sees pictures, videos and maps.

The same keys switch it off. It also goes off when the Mac locks. It asks before the same presses as on the phone, never types a password, and does not listen while another app is in a call. After you change something in `mac/`, run `build.sh` again; the permissions stay.

## If something does not work

- **"That sign-in link did not work":** check that every address is in `redirect_origins` and in the Google client, then sign in again.
- **The app cannot reach the computer:** check that the computer is awake, and that Tailscale is on or the relay is running (`pa svc start relay` on a Mac).
- **It hears you badly:** check `DEEPGRAM_API_KEY`. Without it, it falls back to Groq, which allows only 100 clips a day.
- **What it did, step by step:** `~/.pa/voice-inbox/live-mode/log.jsonl` has every sentence it heard, what it decided and how long it took.
- More: [common problems](TROUBLESHOOTING.md) and [the app's own guide](../projects/voice-inbox/README.md).
