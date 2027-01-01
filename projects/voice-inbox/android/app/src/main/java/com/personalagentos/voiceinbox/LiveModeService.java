package com.personalagentos.voiceinbox;

import android.Manifest;
import android.accessibilityservice.AccessibilityService;
import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.SearchManager;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.content.pm.ServiceInfo;
import android.hardware.camera2.CameraManager;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.ToneGenerator;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.KeyEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.widget.Toast;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Live voice control of the phone (operator, 18 Dec 2026). While it is on, the app
 * listens, cuts what it hears at each pause (LiveVad) and sends every piece to the
 * assistant's server (src/live-mode.ts), which answers with what to do: an app to
 * open, a job for Jev (PhoneJobRunner, the same machinery the assistant uses), a
 * question to put on the screen, or nothing. A request that needs looking around comes back
 * with a mission: after each job the screen goes back and the next steps come.
 *
 * Switching it on is the person's yes for the session. It keeps up a running commentary
 * in see-through words that come and go (LiveCaption): what was heard, what the model is
 * thinking, the step. There is no bar and no speech: a question comes with one short beep,
 * and what went to the assistant with two short tones, the only sounds it makes (operator, 18 Dec 2026: "if you have questions, maybe you can
 * indicate it via beep. That's it."). A press that sends, saves or deletes is still asked. "Stop" ends what it is doing; "stop listening", the notification, the
 * switch that started it, a locked screen, a phone call and three quiet minutes end it.
 *
 * A session the wake phrase started (WakeService; handsFree here) differs: what it says is also spoken, it runs on a
 * locked screen without reading or touching it, and a short quiet ends it.
 *
 * A request said with pauses in it is one request: nothing is done before the person has been
 * quiet for a moment (LiveTurn), and the thinking goes on meanwhile.
 *
 * Where the phone wants a finger or a PIN it waits until the person is through and goes on by itself. With full
 * access, a switch in the app's settings that is off until the person turns it on, it also reads bank, payment and
 * password screens and types a PIN they say (operator, 18 Dec 2026: "disable everything ... make it a toggle").
 *
 * What is said while it works counts too: words that belong to the request go to the
 * server with the next result, a second request waits its turn, and "instead" takes over.
 *
 * Threads: the main thread owns the words and the ticker; "live-mic" reads the
 * microphone and acts on what is due; "send" posts what was heard, in the order it was said;
 * "work" runs jobs and waits for a model's answer; "eyes"
 * reads the screen while the person is still speaking, so nothing waits for it.
 * Named classes, not lambdas: build_app.mjs compiles against android.jar alone.
 */
public class LiveModeService extends Service {

  private static final String TAG = "VoiceInbox";
  static final String ACTION_TOGGLE = "com.personalagentos.voiceinbox.action.LIVE_MODE";
  static final String ACTION_STOP = "com.personalagentos.voiceinbox.action.LIVE_MODE_STOP";
  static final String ACTION_PAUSE = "com.personalagentos.voiceinbox.action.LIVE_MODE_PAUSE";
  static final String ACTION_GO_ON = "com.personalagentos.voiceinbox.action.LIVE_MODE_GO_ON";

  private static final String CHANNEL_ID = "live-mode";
  private static final int NOTIFICATION_ID = 2002;
  /** This long without an instruction and nothing running: live mode switches itself off. */
  static final long IDLE_MS = 180_000;
  /** Longer only for a sentence that has just begun. */
  private static final long LAST_WORDS_MS = 20_000;
  private static final long QUESTION_MS = 60_000;
  private static final int BEEP_MS = 150;
  /** Of 100, under the phone's own notification volume; a phone on silent stays silent. */
  private static final int BEEP_VOLUME = 60;
  /** The beep and its way back into the microphone are over after this. */
  private static final long BEEP_HEARD_MS = 400;
  /** Two tones of 100 ms with 100 ms between them. */
  private static final int HANDED_MS = 300;
  private static final long TICK_MS = 1000;
  private static final long JOB_LIMIT_MS = PhoneSteps.MAX_MS + 30_000;
  private static final int SCREEN_CHARS = 4000;
  private static final int MOST_APPS = 400;
  /** In MainActivity.PREFS. Off: bank, payment and password screens are not read, and no PIN is typed. */
  private static final String FULL_ACCESS = "live_mode_full_access";
  /** So long the person has to give a finger or a PIN. */
  private static final long PIN_WAIT_MS = 60_000;
  /** While the assistant has something of theirs it listens longer, or its "done" would mostly find live mode off: such work took 6 to 25 minutes. */
  private static final long AWAY_MS = 600_000;
  private static final long NEWS_EVERY_MS = 5_000;
  /** A finger is often quicker than a question; an app without a word on it may still be loading. */
  private static final long PIN_ASK_MS = 1_000;
  private static final long UNSEEN_ASK_MS = 4_000;
  private static final int PIN_ROUNDS = 6;
  /** A PIN said ahead of the page that asks for it is forgotten after this. */
  private static final long SECRET_MS = 180_000;
  private static final String SAID = "the person said something about it";
  private static final String NOBODY = "the phone still asks for a PIN or a finger, and nobody gave it";
  /** Reading the names of a few hundred apps takes seconds: the last list serves until the new one is there. */
  private static volatile List<Object> knownApps = Collections.emptyList();
  private static volatile Map<String, String> knownLabels = Collections.emptyMap();
  /** Where an app takes words to search for, by package. */
  private static volatile Map<String, ComponentName> knownSearches = Collections.emptyMap();
  /** A request is in hand this long after it was last worked on. */
  private static final long DOING_MS = 180_000;

  private static volatile LiveModeService running;

  // A hands-free session ("Hey buddy"): spoken replies, a locked or dark screen does not end it, and it ends soon.
  static final String ACTION_WAKE = "com.personalagentos.voiceinbox.action.LIVE_MODE_WAKE";
  /** The handed-over microphone is changed for live mode's own after this much quiet, if no piece ended before. */
  private static final long HANDED_QUIET_MS = 5_000;
  /** A start that was asked for and has not arrived by then counts as lost. */
  private static final long CALL_MS = 5_000;

  /** What a wake hands to the session it starts. */
  private static final class Call {
    /** The talk to go on with, or null for a new one. */
    String session;
    /** The open microphone, or null. */
    AudioRecord mic;
    /** What it heard before: the last seconds, with the phrase. */
    List<short[]> before = new ArrayList<short[]>();
    /** Something of the assistant's that asks: the session's first question. */
    Map<String, Object> question;
    /** Something was playing when they called. */
    boolean media;
    /** The assistant gesture opened it: no phrase was said, so none is looked for in the first words. */
    boolean gesture;
  }

  private static volatile Call called;
  private static volatile long calledAt;
  /** The last hands-free talk and how far its pieces were numbered, for a session that goes on with it. */
  private static String freeTalk;
  private static int freeSeq;
  private volatile boolean handsFree;
  /** The call came from a file (live-wake-feed), so there was no microphone to hand over. */
  private volatile boolean played;
  private Call call;
  /** The last time somebody spoke to it, or it spoke. */
  private volatile long spokenAt;
  /** The phrase was a false alarm: it goes without a sound and leaves nothing. */
  private volatile boolean asleep;

  private final Handler main = new Handler(Looper.getMainLooper());
  private final ExecutorService send = Executors.newSingleThreadExecutor();
  /** More than one thread: a job that lost its turn may still be waiting for an answer. */
  private final ExecutorService work = Executors.newCachedThreadPool();
  /** The listener's own thread: what it hears never waits for what is being done, nor the other way round. */
  private final ExecutorService ears = Executors.newSingleThreadExecutor();
  private final ExecutorService eyes = Executors.newSingleThreadExecutor();
  private final AtomicInteger waiting = new AtomicInteger();

  private DictationApiClient client;
  private AudioManager audio;
  private ToneGenerator tone;
  private BroadcastReceiver screenOff;

  private String session = newTalk();
  /** The phone-control session: a new one after "stop", which ends the old one's job. */
  private volatile String sid;
  private static final String EXTRA_HOST = "host";
  /** The assistant's session that handed the phone to live mode; empty when the person switched it on. */
  private String host = "";
  private int sids = 0;

  private volatile boolean on;
  /** Counts up whenever the running work must not go on. */
  private volatile int round = 0;
  private volatile boolean working;
  /** The request in hand, as the server last put it. */
  private volatile String doing = "";
  private volatile long doingAt;
  /** What was said about it since, for the server with the next result. */
  private final List<String> added = new ArrayList<String>();
  private volatile boolean hearing;
  /** Parts of the talk the listener has not judged yet. */
  private final AtomicInteger judging = new AtomicInteger();
  /** The last talk judged was not for the phone: until something is, nothing waits for whoever speaks. */
  private volatile boolean room;
  /** This server has a listener. One from before 25 Dec 2026 judges whole pieces itself. */
  private volatile boolean listens = true;

  /** Somebody is speaking, and it may be to the phone. */
  private boolean talking() {
    return !room && (hearing || judging.get() > 0);
  }

  /** The microphone's setting and how loud the last piece was, for the server's log. */
  private volatile String heardAs = "";
  private volatile long beepUntil;
  private volatile long usefulAt;
  private long onAt;
  /** So long the person has for the first words, before a waiting assistant may take the phone. */
  private static final long JUST_ON_MS = 15_000;
  /** A question is on the screen, since askedAt. With pending it wants a yes or no, else words. */
  private volatile boolean asking;
  private volatile long askedAt;
  private volatile Map<String, Object> pending;
  private Future<?> listing;
  /** The assistant has something of live mode's, so the server is asked now and then whether it is done. */
  private volatile boolean away;
  private volatile boolean asksNews;
  private volatile long newsAt;
  /** What it came back with, until nothing runs and nobody speaks. */
  private volatile Map<String, Object> news;
  /** The other profile's assistant has something too, and what came of it, for the server with the next thing said. */
  private volatile boolean awayOther;
  private final List<String> told = new ArrayList<String>();
  private volatile boolean undelivered;
  /** The profile it works with, when there are two. */
  private volatile String with = "";
  /** A model is at work on what was said to it, though nothing is done on the phone yet. */
  private volatile boolean thinks;
  /** They are asked whether to go on waiting after this, and again after that much more (operator, 19 Dec 2026: "do you want me to wait, it's taking time"). */
  private static final long SLOW_MS = 45_000, SLOWER_MS = 120_000;
  private static final String SLOW = "This takes longer than usual. Shall I go on?";

  /** What it waits for (LivePin.kind), with the question on the screen; "" while it waits for nothing. */
  private volatile String wants = "";
  /** PINs the person said, for the page that asks: only here, each used once. */
  private final List<Map<String, Object>> secrets = new ArrayList<Map<String, Object>>();
  /**
   * PINs that worked, by the page they opened ("remember it", 18 Dec 2026): in memory only, never a one-time code. The
   * phone's own stays until the app restarts, one that pays until live mode ends, and both go with full access.
   */
  private static final Map<String, String> PROVEN = Collections.synchronizedMap(new LinkedHashMap<String, String>());
  /** The page a place was given on that may only be pressed after a yes: its app and its text. */
  private volatile String touchPage = "";
  /** The pixels of the screen that one of the last picture's stands for: the model names places in the picture. */
  private volatile float perX = 3, perY = 3;

  /** Requests made while another ran, done one by one after it. */
  private final List<String> later = Collections.synchronizedList(new ArrayList<String>());

  // --- The pause ---
  /** The person has paused it: nothing is touched, read, heard, said or shown. */
  private volatile boolean resting;
  /** Work starts and a pause begins under this lock. Only fields are set under it: no post, no voice, no network. */
  private final Object rests = new Object();
  /** What runs, in the form that goes on after a pause; and what goes on. Both only under rests. */
  private Map<String, Object> atWork, kept;
  /** The last progress of a job of the present reply; empty once one has started. */
  private volatile Map<String, Object> progressed;
  /** The question that is put again after the pause. Main thread. */
  private boolean asksAgain;
  private Map<String, Object> keptPending;
  private String keptLine = "";
  /** A press was asked about when they paused: its answers do not count, and it is asked anew. */
  private volatile boolean restAsked;
  /** The round the pause fell on: only its work adds to what is kept. Under rests. */
  private int restRound = -1;
  /** The last piece heard before Go on, and when that was. */
  private volatile int restSeq = -1;
  private volatile long goneOnAt;
  /** What came during the pause. Under rests. */
  private final List<Map<String, Object>> heldNotes = new ArrayList<Map<String, Object>>();
  private final List<Map<String, Object>> heldAnswers = new ArrayList<Map<String, Object>>();

  private final LiveWords words = new LiveWords();
  private LiveCaption caption;
  /** The words of the last question put up. Main thread. */
  private String askedLine = "";
  /** The floating notes. It lives on after this service, which is why it is not made here (27 Dec 2026). */
  private LivePanelDeck deck;
  private volatile String lastSaid = "";
  private final LiveTurn turn = new LiveTurn();
  /** What the person says about a running job may take them this long to finish. */
  private static final long HEAR_OUT_MS = 15_000;

  private static String newTalk() {
    return "live-" + UUID.randomUUID().toString().substring(0, 13);
  }

  // --- Called by name ----------------------------------------------------------------

  /** A session was asked for and is not up yet. */
  static boolean waking() {
    return called != null && SystemClock.elapsedRealtime() - calledAt < CALL_MS;
  }

  /**
   * The phone's assistant gesture: a hands-free session. One that is on already stays on.
   */
  static void assist(Context context, String session) {
    if (running != null || waking()) return;
    int cannot = cannotStartHandsFree(context);
    if (cannot != 0) {
      Log.w(TAG, "assist: no session: " + context.getString(cannot));
      Toast.makeText(context, cannot, Toast.LENGTH_LONG).show();
      return;
    }
    Call call = new Call();
    call.session = session;
    call.gesture = true;
    summon(context, call);
  }

  /**
   * "Hey buddy" was heard: a hands-free session with the talk to go on with (or null), the open microphone (or null) and
   * what it heard before. True when the session takes them over. What stops it is said aloud.
   */
  static boolean wake(Context context, String session, AudioRecord mic, List<short[]> before) {
    Call call = new Call();
    call.session = session;
    call.mic = mic;
    call.before = before;
    int cannot = cannotStartHandsFree(context);
    if (cannot != 0) {
      String why = context.getString(cannot);
      Log.w(TAG, "wake: no session: " + why);
      WakeService.say(context, why);
      return false;
    }
    return summon(context, call);
  }

  /** The assistant came back with a question after a session: a new one asks it. */
  static boolean ask(Context context, String session, Map<String, Object> question) {
    Call call = new Call();
    call.session = session;
    call.question = question;
    return cannotStartHandsFree(context) == 0 && summon(context, call);
  }

  private static boolean summon(Context context, Call call) {
    if (running != null || waking()) return false;
    AudioManager audio = context.getSystemService(AudioManager.class);
    call.media = audio != null && audio.isMusicActive();
    called = call;
    calledAt = SystemClock.elapsedRealtime();
    try {
      context.startForegroundService(new Intent(context, LiveModeService.class).setAction(ACTION_WAKE));
    } catch (RuntimeException e) {
      called = null;
      Log.w(TAG, "wake: session start failed: " + e.getClass().getSimpleName());
      return false;
    }
    Log.i(TAG, "wake: hands-free session asked for");
    // A trusted phone (Extend Unlock) may be dark or show the keyguard: it is lit. A locked one is left alone.
    PowerManager power = context.getSystemService(PowerManager.class);
    KeyguardManager keyguard = context.getSystemService(KeyguardManager.class);
    if (!locked(context) && (power != null && !power.isInteractive() || keyguard != null && keyguard.isKeyguardLocked())) {
      WakeStartActivity.open(context, true);
    }
    return true;
  }

  /** Only the microphone permission, the accessibility service and a call stop a hands-free session; a locked phone does not. */
  private static int cannotStartHandsFree(Context context) {
    if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
      return R.string.dictation_need_mic_permission;
    }
    if (DictationAccessibilityService.INSTANCE == null) return R.string.live_mode_need_service;
    if (inCall(context.getSystemService(AudioManager.class))) return R.string.live_mode_call;
    return 0;
  }

  private static boolean locked(Context context) {
    KeyguardManager keyguard = context.getSystemService(KeyguardManager.class);
    return keyguard != null && keyguard.isDeviceLocked();
  }

  /** What every post of a hands-free session says about itself. */
  static void handsFree(Context context, Map<String, Object> body) {
    body.put("hands_free", true);
    body.put("locked", locked(context));
    body.put("car", CarLink.connected(context));
  }

  /** Read aloud in a hands-free session: an answer, a question, why something failed. Never a progress line. */
  private void aloud(String words) {
    if (handsFree && on && !resting && !words.isEmpty()) WakeService.say(this, words);
    // Paused just now: the voice was stopped before these words reached it.
    if (resting) hushVoice();
  }

  /** Marks a reply that is the other assistant's news. */
  static final String OTHERS_NEWS = "news_from_other";

  /** A reply's words aloud: the other assistant's news with the phone's own voice only. */
  private void aloud(Map<String, Object> reply) {
    String words = LiveText.aloud(reply);
    if (!Boolean.TRUE.equals(reply.get(OTHERS_NEWS))) aloud(words);
    else if (handsFree && on && !resting && !words.isEmpty()) WakeService.sayOwn(this, words);
    if (resting) hushVoice();
  }

  /** The person ended it: the voice stops too. */
  private void hushVoice() {
    LiveVoice voice = LiveVoice.peek();
    if (handsFree && voice != null) voice.stop();
  }

  // --- Talking over it -------------------------------------------------------------------

  private static final String CUT_PREF = "live-cut-in-off";

  /** "live-cut-in": on or off, any other text only reads. Off, it hears nothing while it reads aloud, as before 31 Dec 2026. */
  static String cutInOverAdb(Context context, String text) {
    android.content.SharedPreferences prefs = context.getSharedPreferences("live-mode", Context.MODE_PRIVATE);
    if ("on".equals(text) || "off".equals(text)) prefs.edit().putBoolean(CUT_PREF, "off".equals(text)).apply();
    return prefs.getBoolean(CUT_PREF, false) ? "off" : "on";
  }

  private final LiveCutIn cutIn = new LiveCutIn();
  /** What somebody said over the voice, until it is known whether it was for the phone; the voice waits. */
  private volatile Over over;
  /** What it was reading when they cut in: goes with their request once. */
  private volatile String cutAt = "";
  /** A question may never have been read out: it came while the voice was held, or the voice stopped while one waited. */
  private volatile boolean unread;
  /** What they heard instead. */
  private volatile String unreadAt = "";
  private static final String HEARD_LAST = "the last thing it read";
  /** "More follows", and nothing came for this long. */
  private static final long OVER_MORE_MS = 2_500;

  private static final class Over {
    final String said, at;
    final long since = SystemClock.elapsedRealtime();
    /** How long the sound went on after the voice stopped; far more than an echo while that is not known. */
    volatile long tail = Long.MAX_VALUE;
    /** Pieces of it that are with the listener, and when the last one went or came back. */
    final AtomicInteger judging = new AtomicInteger();
    volatile long lastAt = since;

    Over(String said, String at) {
      this.said = said;
      this.at = at;
    }
  }

  /** Whether they can cut in at all: its own echo cannot be told apart in a car or over Bluetooth, and an old server judges nothing. */
  private boolean cutInWorks() {
    if (!listens || CarLink.connected(this) || "off".equals(cutInOverAdb(this, ""))) return false;
    for (android.media.AudioDeviceInfo device : audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
      int type = device.getType();
      if (type == android.media.AudioDeviceInfo.TYPE_BLUETOOTH_A2DP || type == android.media.AudioDeviceInfo.TYPE_BLUETOOTH_SCO
          || type == android.media.AudioDeviceInfo.TYPE_BLE_HEADSET || type == android.media.AudioDeviceInfo.TYPE_BLE_SPEAKER
          || type == android.media.AudioDeviceInfo.TYPE_BLE_BROADCAST || type == android.media.AudioDeviceInfo.TYPE_HEARING_AID) return false;
    }
    return true;
  }

  /** It was for the phone: the rest of what it was reading is dropped. */
  private synchronized void overMine(Over one) {
    LiveVoice voice = LiveVoice.peek();
    if (over == one) {
      over = null;
      cutIn.mine();
      Log.i(TAG, "live mode: cut in, for the phone");
    }
    cutAt = one.at;
    if (asking) {
      unread = true;
      unreadAt = one.at.isEmpty() ? HEARD_LAST : one.at;
    }
    if (voice != null) voice.stop();
  }

  /** It was not, or it was the voice itself: it reads on. A later piece of the same talk may still be for the phone. */
  private synchronized void overNot(Over one, boolean echo) {
    if (over != one || !echo && one.judging.get() > 0) return;
    over = null;
    if (echo) cutIn.echo();
    else cutIn.notMine();
    Log.i(TAG, "live mode: cut in, " + (echo ? "its own echo" : "not for the phone"));
    LiveVoice voice = LiveVoice.peek();
    // It reads on, and with it the question that came meanwhile; nobody can cut in on that.
    if (voice != null && voice.held()) unread = false;
    if (voice != null && !resting) voice.goOn();
  }

  // --- Switching on and off ---------------------------------------------------------

  /** On when it is off, off when it is on: the app icon's shortcut, the notification and the bubble. */
  static void toggle(Context context) {
    final LiveModeService live = running;
    if (live != null) {
      live.hushVoice();
      live.finishSoon("");
      return;
    }
    switchOn(context, "");
  }

  private static boolean switchOn(Context context, String host) {
    Intent start = new Intent(context, LiveModeService.class).setAction(ACTION_TOGGLE).putExtra(EXTRA_HOST, host);
    try {
      context.startForegroundService(start);
      return true;
    } catch (RuntimeException e) {
      Log.w(TAG, "live mode start failed: " + e.getClass().getSimpleName());
      Toast.makeText(context, R.string.live_mode_failed, Toast.LENGTH_LONG).show();
      return false;
    }
  }

  /** The bubble was held. A clip being recorded or written out keeps the bubble to itself. */
  static void fromBubble(Context context) {
    if (!DictationService.captureInFlight) toggle(context);
  }

  static boolean fullAccess(Context context) {
    return context.getSharedPreferences(MainActivity.PREFS, MODE_PRIVATE).getBoolean(FULL_ACCESS, false);
  }

  static void setFullAccess(Context context, boolean on) {
    context.getSharedPreferences(MainActivity.PREFS, MODE_PRIVATE).edit().putBoolean(FULL_ACCESS, on).apply();
    if (!on) PROVEN.clear();
  }

  /** A bank, payment or password app. The list also names the system's panels and this app, which are not. */
  static boolean isPrivate(Context context, String app) {
    return BubbleDenylist.isDenied(app) && !"com.android.systemui".equals(app) && !context.getPackageName().equals(app);
  }

  /** It works, listens to a sentence or asks the person, or they have only just switched it on: no assistant takes the phone now. Main thread. */
  static boolean busyForPerson() {
    final LiveModeService live = running;
    return live != null && live.on && (live.resting || live.working || live.thinks || live.asking || live.talking() || live.waiting.get() > 0
        || live.turn.open() || !live.later.isEmpty() || SystemClock.elapsedRealtime() - live.onAt < JUST_ON_MS);
  }

  static boolean isOn() {
    return running != null;
  }

  /** For a check over adb, where nobody speaks (PhoneControlReceiver, adb shell only). */
  static String overAdb(Context context, String op, String text) {
    if ("live-cut-in".equals(op)) return cutInOverAdb(context, text);
    if (op.startsWith("live-wake")) return WakeService.overAdb(context, op, text);
    if ("live-full".equals(op)) {
      if ("on".equals(text) || "off".equals(text)) setFullAccess(context, "on".equals(text));
      return fullAccess(context) ? "on" : "off";
    }
    final LiveModeService live = running;
    if (("live-start".equals(op) || "live-say".equals(op)) && PhoneControlReceiver.paused()) return PhoneControlSession.PAUSED;
    if ("live-start".equals(op)) {
      // The assistant's hand-off: under its session when one is on. What would stop begin() is said now.
      if (live == null && (cannotStart(context) != 0 || !switchOn(context, PhoneControlReceiver.handOffHost()))) {
        return "failed";
      }
      return "ok";
    }
    if (live == null) return "off";
    if ("live-end".equals(op)) {
      live.finishSoon("");
      return "ok";
    }
    if ("live-status".equals(op)) {
      // Thinking, or words still on their way, is not idle: the worker took the job for done (25 Dec 2026).
      boolean busy = live.working || !live.asking && (live.thinks || live.waiting.get() > 0);
      return (live.resting ? "paused" : busy ? "working" : live.asking ? "asking" : "listening") + " | "
          + live.lastSaid.replace('\n', ' ');
    }
    if (!"live-say".equals(op) || text == null || text.trim().isEmpty()) return "bad-op";
    boolean plays = live.audio != null && live.audio.isMusicActive();
    if (plays) live.hush();
    live.hear(null, text.trim(), plays, live.player(plays), live.lookSoon(), false);
    live.loudAgainAt = SystemClock.elapsedRealtime() + HUSHED_MS;
    return "ok";
  }

  @Override
  public void onCreate() {
    super.onCreate();
    NotificationChannel channel = new NotificationChannel(CHANNEL_ID, getString(R.string.live_mode_label),
        NotificationManager.IMPORTANCE_LOW);
    channel.setSound(null, null);
    NotificationManager nm = getSystemService(NotificationManager.class);
    if (nm != null) nm.createNotificationChannel(channel);
    foreground();
  }

  private Notification.Action action(int request, String action, int name) {
    Intent there = new Intent(this, LiveModeService.class).setAction(action);
    return new Notification.Action.Builder(null, getString(name),
        PendingIntent.getService(this, request, there, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE)).build();
  }

  private Notification note() {
    return new Notification.Builder(this, CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_notify)
        .setContentTitle(getString(R.string.live_mode_label))
        .setContentText(getString(resting ? R.string.live_mode_paused : R.string.live_mode_notification))
        .setOngoing(true)
        .addAction(resting ? action(2, ACTION_GO_ON, R.string.phone_control_go_on) : action(1, ACTION_PAUSE, R.string.phone_control_pause))
        .addAction(action(0, ACTION_STOP, R.string.live_mode_off))
        .build();
  }

  /** A second startForeground in the background would take the microphone away, so a change is only told. */
  private void noteAnew() {
    NotificationManager nm = getSystemService(NotificationManager.class);
    if (nm != null) nm.notify(NOTIFICATION_ID, note());
  }

  private void foreground() {
    Notification note = note();
    try {
      if (Build.VERSION.SDK_INT >= 30) {
        try {
          startForeground(NOTIFICATION_ID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
              | ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
          return;
        } catch (RuntimeException e) {
          // Started where Android does not give the microphone type: dictation records the same way.
          Log.w(TAG, "live mode without the microphone type: " + e.getClass().getSimpleName());
        }
        startForeground(NOTIFICATION_ID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
      } else {
        startForeground(NOTIFICATION_ID, note);
      }
    } catch (RuntimeException e) {
      Log.w(TAG, "live mode foreground failed: " + e.getClass().getSimpleName());
    }
  }

  @Override
  public int onStartCommand(Intent intent, int flags, int startId) {
    if (intent != null && ACTION_STOP.equals(intent.getAction())) {
      hushVoice();
      finish("");
    } else if (intent != null && ACTION_PAUSE.equals(intent.getAction())) {
      PhoneControlReceiver.pauseByPerson(this);
      if (!on) stopSelf();
    } else if (intent != null && ACTION_GO_ON.equals(intent.getAction())) {
      PhoneControlReceiver.goOnByPerson(this);
      if (!on) stopSelf();
    } else if (intent != null && ACTION_WAKE.equals(intent.getAction())) {
      Call next = called;
      called = null;
      if (next != null && !on) {
        call = next;
        handsFree = true;
        played = next.mic == null && next.question == null && !next.gesture;
        host = "";
        begin();
      } else {
        if (next != null && next.mic != null) next.mic.release();
        if (!on) stopSelf();
      }
    } else if (!on) {
      handsFree = false;
      played = false;
      String from = intent == null ? null : intent.getStringExtra(EXTRA_HOST);
      host = from == null ? "" : from;
      begin();
    }
    return START_NOT_STICKY;
  }

  private boolean inCall() {
    return inCall(audio);
  }

  private static boolean inCall(AudioManager audio) {
    int mode = audio == null ? AudioManager.MODE_NORMAL : audio.getMode();
    return mode == AudioManager.MODE_IN_CALL || mode == AudioManager.MODE_IN_COMMUNICATION;
  }

  /** The words for why live mode cannot come up now, or 0. */
  private static int cannotStart(Context context) {
    KeyguardManager keyguard = context.getSystemService(KeyguardManager.class);
    if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
      return R.string.dictation_need_mic_permission;
    }
    if (DictationAccessibilityService.INSTANCE == null) return R.string.live_mode_need_service;
    if (inCall(context.getSystemService(AudioManager.class))) return R.string.live_mode_call;
    if (keyguard != null && keyguard.isKeyguardLocked()) return R.string.live_mode_locked;
    return 0;
  }

  /** The banner's Stop: off at once. Main thread. */
  static void stoppedByPerson() {
    if (running != null) {
      running.hushVoice();
      running.finish("");
    }
  }

  // --- Pause and Go on -----------------------------------------------------------------

  /** The person paused (PhoneControlReceiver.pauseByPerson, after the session). Main thread. */
  static void pausedByPerson() {
    LiveModeService live = running;
    if (live != null && live.on) live.rest();
  }

  /** The words for why it cannot go on now, or 0. Main thread. */
  static int cannotGoOn(Context context) {
    KeyguardManager keyguard = context.getSystemService(KeyguardManager.class);
    if (keyguard != null && keyguard.isKeyguardLocked()) return R.string.live_mode_locked;
    LiveModeService live = running;
    return live != null && live.on && live.inCall() ? R.string.live_mode_go_on_call : 0;
  }

  /** The person goes on (PhoneControlReceiver.goOnByPerson, after the session). Main thread. */
  static void goneOnByPerson() {
    LiveModeService live = running;
    if (live != null && live.on && live.resting) live.goOnNow();
  }

  private void rest() {
    synchronized (rests) {
      if (resting) return;
      restAsked = asking && LivePause.presses(pending);
      kept = working ? atWork : restAsked ? LivePause.afterQuestion(pending, doing) : null;
      asksAgain = asking && LivePause.again(pending);
      keptPending = pending;
      keptLine = askedLine;
      resting = true;
      restRound = round;
      round++;
      working = false;
    }
    thinks = false;
    wants = "";
    asking = false;
    pending = null;
    touchPage = "";
    synchronized (this) {
      over = null;
      cutAt = "";
      // Here, as overMine sets it under this lock and only while a question stands.
      unread = false;
    }
    // Stopped, not held: it never reads on after the pause.
    LiveVoice voice = LiveVoice.peek();
    if (voice != null) voice.stop();
    // A backup touch that still waits for its service is not wanted any more.
    TouchBackupService.wanted = false;
    forget();
    dropPay();
    loudAgain();
    words.clear();
    words.busy(false);
    draw();
    noteAnew();
    Log.i(TAG, "live mode: paused");
  }

  private void goOnNow() {
    Map<String, Object> was = progressed, now = was == null ? null : progress(PhoneJobRunner.status(sid));
    if (now == null) now = was;
    newSession();
    Map<String, Object> work;
    List<Map<String, Object>> notes, answers;
    synchronized (rests) {
      restSeq = turn.last();
      goneOnAt = usefulAt = spokenAt = newsAt = askedAt = awakeAt = doingAt = SystemClock.elapsedRealtime();
      cutAt = "";
      asking = false;
      pending = null;
      unread = false;
      work = kept;
      kept = null;
      LivePause.add(work, now);
      notes = new ArrayList<Map<String, Object>>(heldNotes);
      heldNotes.clear();
      answers = new ArrayList<Map<String, Object>>(heldAnswers);
      heldAnswers.clear();
      resting = false;
    }
    Log.i(TAG, "live mode: goes on" + (work == null ? "" : ", with the request in hand"));
    for (Iterator<Map<String, Object>> all = answers.iterator(); all.hasNext(); ) {
      // An answer that was already being given when they paused may ask about a press on the screen of before.
      Map<String, Object> one = all.next();
      int how = LivePause.late(one, restAsked);
      if (how == LivePause.AS_IS) continue;
      all.remove();
      if (how != LivePause.WORK) continue;
      if (work == null) work = LivePause.kept(one, doing);
      else tellToo(one);
    }
    if (work != null) startWork(work);
    else if (!asksAgain) show(listening());
    for (Map<String, Object> one : notes) notes(one);
    for (Map<String, Object> one : answers) answer(one);
    if (asksAgain) {
      pending = keptPending;
      // It is read out anew, whatever the answers held till now left behind.
      unread = false;
      askedAt = SystemClock.elapsedRealtime();
      asking = true;
      put(keptLine, true);
      aloud(keptLine);
    }
    asksAgain = false;
    keptPending = null;
    keptLine = "";
    draw();
    noteAnew();
  }

  private void begin() {
    String problem = null;
    audio = getSystemService(AudioManager.class);
    client = new DictationApiClient(this);
    client.keepOpen();
    with = client.openLabel();
    if (handsFree && call.session != null) {
      session = call.session;
      if (session.equals(freeTalk)) turn.after(freeSeq);
    }
    LiveVoice.about(session);
    int cannot = handsFree ? cannotStartHandsFree(this) : cannotStart(this);
    if (cannot != 0) {
      problem = getString(cannot);
    } else {
      sid = session + "-" + (++sids);
      String taken = PhoneControlReceiver.live("start", host, sid);
      if (!PhoneControlSession.ACTIVE.equals(taken)) {
        problem = getString("busy".equals(taken) ? R.string.live_mode_busy : R.string.live_mode_taken);
      }
    }
    if (problem != null) {
      if (handsFree) {
        Log.w(TAG, "wake: session not started: " + problem);
        // Nothing speaks during a pause.
        if (PhoneControlReceiver.paused()) Toast.makeText(this, problem, Toast.LENGTH_LONG).show();
        else WakeService.say(this, problem);
        if (call.mic != null) call.mic.release();
      } else {
        Toast.makeText(this, problem, Toast.LENGTH_LONG).show();
      }
      stopSelf();
      return;
    }
    resting = false;
    on = true;
    running = this;
    deck = LivePanelDeck.get(this);
    deck.wake();
    usefulAt = onAt = SystemClock.elapsedRealtime();
    screenOff = new BroadcastReceiver() {
      @Override
      public void onReceive(Context context, Intent intent) {
        // A pause outlasts a dark screen.
        if (resting) return;
        finish("");
      }
    };
    // A hands-free session goes on with the screen off.
    if (handsFree) screenOff = null;
    else registerReceiver(screenOff, new IntentFilter(Intent.ACTION_SCREEN_OFF));
    try {
      getSystemService(CameraManager.class).registerAvailabilityCallback(cameras, main);
    } catch (RuntimeException e) {
      Log.w(TAG, "live mode does not know about cameras: " + e.getClass().getSimpleName());
    }
    try {
      tone = new ToneGenerator(AudioManager.STREAM_NOTIFICATION, BEEP_VOLUME);
    } catch (RuntimeException e) {
      Log.w(TAG, "live mode goes on without its beep: " + e.getClass().getSimpleName());
    }
    if (handsFree) {
      spokenAt = onAt;
      LiveVoice.chime(true);
      beepUntil = onAt + BEEP_HEARD_MS;
      Log.i(TAG, "wake: hands-free session on, locked=" + locked(this) + " car=" + CarLink.connected(this));
    }
    work.execute(new Runnable() {
      @Override
      public void run() {
        getReady();
      }
    });
    final ExecutorService names = Executors.newSingleThreadExecutor();
    listing = names.submit(new Runnable() {
      @Override
      public void run() {
        listApps();
      }
    });
    names.shutdown();
    new Thread("live-mic") {
      @Override
      public void run() {
        listen();
      }
    }.start();
    show(listening());
    main.postDelayed(TICK, TICK_MS);
    if (handsFree && call.question != null) {
      away = left(call.question);
      answer(call.question);
    }
  }

  private void finishSoon(final String why) {
    main.post(new Runnable() {
      @Override
      public void run() {
        finish(why);
      }
    });
  }

  /** Main thread. why is shown when the person did not switch it off themselves. */
  private void finish(String why) {
    boolean was = on;
    on = false;
    round++;
    if (running == this) running = null;
    main.removeCallbacksAndMessages(null);
    if (sid != null) PhoneControlReceiver.live("end", host, sid);
    if (caption != null) caption.remove();
    caption = null;
    LiveControls.update(null, false, false);
    // The notes stay up; under the assistant's session they let touches through again.
    if (deck != null) deck.liveChanged();
    getSystemService(CameraManager.class).unregisterAvailabilityCallback(cameras);
    inUse.clear();
    if (screenOff != null) {
      unregisterReceiver(screenOff);
      screenOff = null;
    }
    if (tone != null) tone.release();
    tone = null;
    forget();
    dropPay();
    if (was && handsFree) {
      freeTalk = session;
      freeSeq = turn.last();
      Log.i(TAG, "wake: hands-free session over" + (asleep ? ", false alarm" : why.isEmpty() ? "" : ": " + why));
      if (!asleep) {
        LiveVoice.chime(false);
        // In hands-free a reason is always a problem. Nothing is said into a call.
        if (!why.isEmpty() && !inCall()) WakeService.say(this, why);
        WakeService.ended(session, away, awayOther);
      }
    } else if (was) {
      Toast.makeText(this, why.isEmpty() ? getString(R.string.live_mode_is_off) : why, Toast.LENGTH_LONG).show();
    }
    send.shutdownNow();
    work.shutdownNow();
    eyes.shutdownNow();
    ears.shutdownNow();
    stopForeground(true);
    stopSelf();
  }

  /** A PIN that pays is not kept over the end of live mode, nor over a pause. */
  private static void dropPay() {
    synchronized (PROVEN) {
      for (Iterator<String> doors = PROVEN.keySet().iterator(); doors.hasNext(); ) if (doors.next().startsWith("upi ")) doors.remove();
    }
  }

  /** One second of a pause: it only asks whether the pause still stands. False when live mode is over. */
  private boolean rested() {
    String state = PhoneControlReceiver.live("beat", host, sid);
    if (PhoneControlSession.PAUSE_OVER.equals(state)) finish(handsFree ? "" : getString(R.string.live_mode_pause_over));
    else if (!PhoneControlSession.PAUSED.equals(state)) finish(getString(R.string.live_mode_taken));
    else if (DictationAccessibilityService.INSTANCE == null) finish(getString(R.string.live_mode_need_service));
    if (!on) return false;
    draw();
    return true;
  }

  @Override
  public void onDestroy() {
    if (on) finish("");
    super.onDestroy();
  }

  @Override
  public IBinder onBind(Intent intent) {
    return null;
  }

  // --- The words on the screen ---------------------------------------------------------

  private final Runnable TICK = new Runnable() {
    @Override
    public void run() {
      if (!on) return;
      if (resting) {
        if (rested()) main.postDelayed(this, TICK_MS);
        return;
      }
      long now = SystemClock.elapsedRealtime();
      boolean mid = talking() || waiting.get() > 0 || turn.open();
      if (handsFree) {
        // Its own voice counts as use, so the quiet time starts when it has finished.
        LiveVoice voice = LiveVoice.peek();
        if (talking() || voice != null && voice.busy()) spokenAt = now;
        // The words on the screen must not lie on the lock screen, and a job stops when the phone locks under it.
        if (caption != null && dark()) draw();
        if (working && locked(LiveModeService.this)) stopForLock();
      }
      // A hands-free session ends instead, after its own shorter wait.
      if (!handsFree) {
        if (asking && !mid && now - askedAt > QUESTION_MS) {
          String kind = LiveText.text(pending, "kind");
          answered();
          if ("press".equals(kind) || "hands".equals(kind)) show("Left it. Nothing was pressed.");
          else if ("hand".equals(kind)) show("Left it. Your assistant did not get it.");
          else if ("open".equals(kind)) show("It is in your inbox.");
        }
      }
      if (!PhoneControlSession.ACTIVE.equals(PhoneControlReceiver.live("beat", host, sid))) {
        finish(getString(R.string.live_mode_taken));
        return;
      }
      if (DictationAccessibilityService.INSTANCE == null) {
        finish(getString(R.string.live_mode_need_service));
        return;
      }
      if (inCall()) {
        finish(getString(R.string.live_mode_call));
        return;
      }
      if (inUse.isEmpty()) awakeAt = now;
      else if (now - awakeAt > AWAKE_EVERY_MS) {
        awakeAt = now;
        stayAwake();
      }
      // Talk that is not for it (a TV in the room) must not keep it listening for ever.
      // Touching a note is use, and with one open it waits longer (operator, 27 Dec 2026: "play with stuff on my screen").
      if (deck.usedAt() > usefulAt) usefulAt = deck.usedAt();
      long quiet = now - usefulAt, most = away || awayOther ? AWAY_MS : IDLE_MS;
      if (deck.anyOpen()) most = AWAY_MS;
      if (handsFree) {
        // What the assistant still has is asked about by WakeService afterwards.
        quiet = now - Math.max(usefulAt, spokenAt);
      }
      // Whoever speaks now is heard out, also after talk that was not for it: that may be the next request.
      if (!working && !thinks && (handsFree ? LiveVad.freeOver(quiet, mid || hearing || judging.get() > 0) : quiet > (mid ? most + LAST_WORDS_MS : most))) {
        finish(handsFree ? "" : getString(R.string.live_mode_idle));
        return;
      }
      if (!working && !mid && !asking && !later.isEmpty()) {
        hear(null, later.remove(0), false, "", null, true);
      } else if (!working && !mid && !asking) {
        Map<String, Object> came = news;
        news = null;
        if (came != null) answer(came);
        else if ((away || awayOther) && !asksNews && now - newsAt > NEWS_EVERY_MS) askNews();
      }
      main.postDelayed(this, TICK_MS);
    }
  };

  /** The cameras some app has open. */
  private final Set<String> inUse = new HashSet<String>();
  private long awakeAt;
  private static final long AWAKE_EVERY_MS = 40_000;
  private final CameraManager.AvailabilityCallback cameras = new CameraManager.AvailabilityCallback() {
    @Override
    public void onCameraUnavailable(String id) {
      inUse.add(id);
    }

    @Override
    public void onCameraAvailable(String id) {
      inUse.remove(id);
    }
  };

  /**
   * A camera app turns the screen off by itself when nobody touches it (the operator's after 90 s, whatever the screen timeout is
   * and whoever keeps the screen on), and live mode went with it in the middle of a sentence, twice on 19 Dec 2026. Any key starts
   * its clock again: Menu from Android 16, else the up key of a remote control. Neither takes a picture.
   */
  private void stayAwake() {
    DictationAccessibilityService service = DictationAccessibilityService.INSTANCE;
    boolean made = service != null && Build.VERSION.SDK_INT >= 33
        && (service.performGlobalAction(KEY_MENU) || service.performGlobalAction(AccessibilityService.GLOBAL_ACTION_DPAD_UP));
    Log.i(TAG, "live mode keeps the camera awake: " + made);
  }
  /** AccessibilityService.GLOBAL_ACTION_MENU, since Android 16. */
  private static final int KEY_MENU = 21;

  /** Is the assistant done, or does it ask something? (operator, 18 Dec 2026: "when the assistant comes back you should take action on that") */
  private void askNews() {
    asksNews = true;
    try {
      work.execute(new Runnable() {
        @Override
        public void run() {
          try {
            Map<String, Object> reply = away ? post("news", new LinkedHashMap<String, Object>()) : null;
            if (reply != null) {
              away = left(reply);
              // A question waits for a quiet moment and brings its note with it then.
              if (worthSaying(reply)) news = reply;
              else notes(reply);
            }
            if (awayOther && news == null) {
              reply = toOther("news", new LinkedHashMap<String, Object>());
              awayOther = reply != null && left(reply);
              if (reply != null && worthSaying(reply)) {
                // The server of this talk knows nothing of it, and "take me there" is for the other profile.
                tell(LiveText.text(reply, "show"));
                Map<String, Object> open = LiveText.map(reply, "pending");
                if (open != null) open.put("other", true);
                reply.put(OTHERS_NEWS, true);
                news = reply;
              } else {
                notes(reply);
              }
            }
          } catch (Exception e) {
            Log.w(TAG, "live mode news: " + e.getClass().getSimpleName() + " " + e.getMessage());
          }
          newsAt = SystemClock.elapsedRealtime();
          asksNews = false;
        }
      });
    } catch (RejectedExecutionException e) {
      asksNews = false;
    }
  }

  /** A question waits to be asked. Hands-free, an answer that only says how it went is spoken too: nobody is looking. */
  private boolean worthSaying(Map<String, Object> reply) {
    return "ask".equals(LiveText.text(reply, "route")) || (handsFree && !LiveText.text(reply, "show").isEmpty());
  }

  /** The other profile's server; it is told by which name the phone knows it. null when that one is signed out. */
  @SuppressWarnings("unchecked")
  private Map<String, Object> toOther(String path, Map<String, Object> body) throws Exception {
    body.put("session", session);
    body.put("named", client.otherLabel());
    if ("news".equals(path)) canShow(body);
    if (handsFree) handsFree(this, body);
    String answer = client.postOther("api/v1/voice-live/" + path, MiniJson.write(body), 30_000);
    Object parsed = answer == null ? null : MiniJson.parse(answer);
    Map<String, Object> reply = parsed instanceof Map ? (Map<String, Object>) parsed : null;
    // A note of that assistant's is kept in its inbox, not in this one's (27 Dec 2026).
    if (reply != null && reply.containsKey("panel")) reply.put(FROM_OTHER, true);
    return reply;
  }

  private static final String FROM_OTHER = "panel_from_other";

  private void tell(String line) {
    synchronized (told) {
      if (!line.isEmpty()) told.add(line);
    }
  }

  private static boolean left(Map<?, ?> reply) {
    return reply.get("left") instanceof Number && ((Number) reply.get("left")).intValue() > 0;
  }

  /** A line on the screen, gone again by itself. Any thread. */
  private void show(String line) {
    put(line, false);
  }

  private void put(final String line, final boolean question) {
    if (line.isEmpty()) return;
    lastSaid = line;
    main.post(new Runnable() {
      @Override
      public void run() {
        if (!on || resting) return;
        long now = SystemClock.elapsedRealtime();
        if (question) {
          askedLine = line;
          words.ask(line);
        } else {
          words.say(line, now);
        }
        draw();
        if (question) beep();
      }
    });
  }

  /** One short beep for a question. The microphone loop looks away meanwhile. Main thread. */
  private void beep() {
    sound(ToneGenerator.TONE_PROP_BEEP, BEEP_MS);
  }

  private void sound(int kind, int ms) {
    if (!on || resting || tone == null) return;
    beepUntil = SystemClock.elapsedRealtime() + BEEP_HEARD_MS;
    tone.startTone(kind, ms);
  }

  /** Dots while it works on something and has no line to show. Any thread. */
  private void dots() {
    main.post(new Runnable() {
      @Override
      public void run() {
        if (!on || resting) return;
        words.busy(working || thinks);
        draw();
      }
    });
  }

  private boolean asksToWait() {
    return asking && "wait".equals(LiveText.text(pending, "kind"));
  }

  /**
   * The answer a model is still at work on, however long it takes. What it is writing shows as it comes, and after a while
   * the person is asked whether to go on; without an answer it goes on.
   */
  private Map<String, Object> whenReady(Map<String, Object> first, Callable<Boolean> dropped) throws Exception {
    Map<String, Object> reply = first;
    long began = SystemClock.elapsedRealtime(), ask = began + SLOW_MS;
    String had = LiveText.text(first, "show"), ticket = LiveText.text(first, "ticket");
    Object seq = first.get("seq");
    if (!ticket.isEmpty()) show(LiveText.clip(had, LiveText.MOST));
    else had = "";
    int lost = 0;
    relay(first);
    try {
      while (reply != null && "thinking".equals(LiveText.text(reply, "route")) && !dropped.call()) {
        usefulAt = SystemClock.elapsedRealtime();
        if (usefulAt > ask && !asking && !talking() && !resting) {
          ask = usefulAt + SLOWER_MS;
          Map<String, Object> wait = new LinkedHashMap<String, Object>();
          wait.put("kind", "wait");
          wait.put("say", SLOW);
          pending = wait;
          askedAt = usefulAt;
          asking = true;
          put(SLOW, true);
          aloud(SLOW);
        }
        Map<String, Object> body = new LinkedHashMap<String, Object>();
        if (ticket.isEmpty()) body.put("seq", seq);
        else body.put("ticket", ticket);
        body.put("had", had);
        try {
          reply = post("answer", body);
          relay(reply);
          lost = 0;
        } catch (java.io.IOException e) {
          // The answer is kept there, so a lost connection is tried again.
          if (++lost > 5) throw e;
          SystemClock.sleep(1_000L * lost);
          continue;
        }
        String line = LiveText.text(reply, "show");
        // Only of a reply still in the making: the finished one may be dropped for a newer piece, and is acted on later.
        if (reply != null && "thinking".equals(LiveText.text(reply, "route")) && !dropped.call()) notes(reply);
        if (reply != null && "thinking".equals(LiveText.text(reply, "route")) && !line.equals(had)) {
          had = line;
          show(LiveText.clip(line, LiveText.MOST));
        }
      }
      return reply;
    } finally {
      if (asksToWait()) answered();
    }
  }

  /**
   * A question for the other profile's notes (operator, 27 Dec 2026). The two servers never talk to each other, so the
   * phone carries it, on its own thread while the polling goes on. What could not be asked is said at once, without
   * "known", so that nobody waits for nothing.
   */
  private void relay(Map<String, Object> reply) {
    final Map<String, Object> lookup = "thinking".equals(LiveText.text(reply, "route")) ? LiveText.map(reply, "lookup") : null;
    if (lookup == null || !on) return;
    new Thread("live-lookup") {
      @Override
      public void run() {
        Map<String, Object> known = new LinkedHashMap<String, Object>();
        known.put("id", lookup.get("id"));
        try {
          Map<String, Object> body = new LinkedHashMap<String, Object>();
          body.put("asked", LiveText.text(lookup, "asked"));
          Map<String, Object> made = toOther("lookup", body);
          notes(made);
          if (made != null && made.get("known") instanceof String) known.put("known", made.get("known"));
        } catch (Exception e) {
          Log.w(TAG, "live mode lookup: " + e.getClass().getSimpleName() + " " + e.getMessage());
        }
        if (!on) return;
        try {
          Map<String, Object> back = post("known", known);
          notes(back);
        } catch (Exception e) {
          Log.w(TAG, "live mode known: " + e.getClass().getSimpleName() + " " + e.getMessage());
        }
      }
    }.start();
  }

  /** The question on the screen is settled. */
  private void answered() {
    asking = false;
    pending = null;
    main.post(new Runnable() {
      @Override
      public void run() {
        words.clear();
        draw();
      }
    });
  }

  /** What was said so far is answered, so nothing holds the job back; words said after that still do, until they are judged. */
  private void letGo() {
    if (!turn.open()) PhoneJobRunner.release();
  }

  private final Runnable DRAW = new Runnable() {
    @Override
    public void run() {
      draw();
    }
  };

  /** Main thread. */
  private void draw() {
    main.removeCallbacks(DRAW);
    DictationAccessibilityService service = DictationAccessibilityService.INSTANCE;
    if (!on || service == null) return;
    boolean hands = host.isEmpty() && (resting || working || thinks || asking || !wants.isEmpty()) && !dark();
    LiveControls.update(service, hands, resting);
    if (resting) {
      if (caption != null) caption.remove();
      caption = null;
      return;
    }
    if (handsFree && dark()) {
      // Nothing is written over a dark or locked screen.
      if (caption != null) caption.remove();
      caption = null;
      return;
    }
    if (caption == null || caption.host != service) caption = LiveCaption.over(service);
    if (caption == null) return;
    caption.lift(hands);
    long now = SystemClock.elapsedRealtime();
    String line = words.at(now);
    // With pending it wants a yes: what would be pressed may stand anywhere in it, so it is shown whole.
    caption.show(line, pending != null && line.equals(askedLine));
    long wait = words.changesIn(now);
    if (wait > 0) main.postDelayed(DRAW, wait);
  }

  private boolean dark() {
    PowerManager power = getSystemService(PowerManager.class);
    KeyguardManager keyguard = getSystemService(KeyguardManager.class);
    return power != null && !power.isInteractive() || keyguard != null && keyguard.isKeyguardLocked();
  }

  // --- Listening ----------------------------------------------------------------------

  private void listen() {
    AudioRecord mic = null;
    LiveNoise noise = new LiveNoise(SystemClock.elapsedRealtime());
    // A hands-free session first takes what was heard before, and the microphone that heard it.
    Call from = handsFree ? call : null;
    Iterator<short[]> ahead = from == null ? null : from.before.iterator();
    boolean handed = from != null && from.mic != null;
    // Only the first piece after the phrase says so.
    boolean woke = from != null && from.question == null && !from.gesture;
    boolean ended = false;
    long voiceAt = SystemClock.elapsedRealtime();
    try {
      if (handed) mic = from.mic;
      else if (from == null || !ahead.hasNext()) mic = opened();
      LiveVad vad = new LiveVad(from == null ? LiveVad.LEAST_LEVEL : LiveVad.LEAST_FREE);
      Future<Look> look = null;
      boolean media = false;
      String player = "";
      boolean spoke = false, canCut = false;
      while (on) {
        if (resting) {
          // The microphone is free for others, and what was playing is as loud as before.
          if (mic != null) mic.release();
          mic = null;
          handed = woke = false;
          ahead = null;
          vad.reset();
          hearing = spoke = false;
          loudAgain();
          SystemClock.sleep(100);
          continue;
        }
        boolean old = ahead != null && ahead.hasNext();
        if (!old && mic == null) mic = opened();
        if (!old && handed && (ended || !vad.speaking() && SystemClock.elapsedRealtime() - voiceAt > HANDED_QUIET_MS)) {
          handed = false;
          mic.release();
          mic = null;
          mic = opened();
        }
        short[] frame = old ? ahead.next() : LiveMic.frame(mic);
        noise.frame(frame, vad.room());
        Map<String, Object> due = turn.due(talking(), SystemClock.elapsedRealtime());
        if (due != null) heard(due);
        // One command mostly follows another, so the sound stays low for a moment after the last word.
        if (!vad.speaking() && SystemClock.elapsedRealtime() > loudAgainAt) loudAgain();
        // A dictation into a text field is not an instruction.
        if (DictationService.captureInFlight) {
          if (vad.speaking()) vad.reset();
          hearing = false;
          continue;
        }
        LiveVoice voice = !old && handsFree ? LiveVoice.peek() : null;
        // Asked before speaks(): goOn() on another thread must not fall between the two.
        boolean waited = voice != null && voice.held();
        if (voice != null && voice.speaks()) {
          // While it reads something aloud, and just after, only somebody who speaks over it is heard (LiveCutIn).
          if (vad.speaking()) vad.reset();
          hearing = false;
          if (!spoke) {
            spoke = true;
            canCut = cutInWorks();
            cutIn.reply();
          }
          // The wake word's microphone does not take the phone's own sound out. And where a press waits for a yes or digits are
          // wanted, "say yes to send" out of the phone's own mouth must never be the answer.
          if (handed || !canCut) continue;
          double loud = voice.loud();
          // The phone's own engine: nobody can tell when it is really heard, and its silent start, learned as its echo, made it
          // stop itself (emulator, 31 Dec 2026). So nobody cuts in on it, and nothing is learned from it.
          if (loud < 0) {
            voice.low(false);
            continue;
          }
          int heard = cutIn.hears(frame, loud, vad.room(), pending == null && wants.isEmpty());
          if (heard == LiveCutIn.LOW) voice.low(true);
          else if (heard == LiveCutIn.BACK) voice.low(false);
          else if (heard == LiveCutIn.CUT) {
            Over one = new Over(voice.said(), voice.at());
            if (!voice.hold()) continue;
            over = one;
            vad.begin(cutIn.frames(), cutIn.hits(), cutIn.level());
            // The voice itself counts as something that plays, so what played before it is asked.
            media = voice.overMusic();
            player = player(media);
            if (media) hush();
            look = lookSoon();
            hearing = true;
            Log.i(TAG, "live mode: cut in, level=" + Math.round(cutIn.level()) + " through=" + Math.round(cutIn.leak() * 1_000));
          }
          continue;
        }
        // Not while it is held: it is the same reply when it goes on, and reply() would forget what was not for the phone.
        if (!waited) spoke = false;
        Over cut = over;
        if (cut != null) {
          boolean held = voice != null && voice.held();
          if (!held) over = null;
          else if (!vad.speaking() && cut.judging.get() == 0 && SystemClock.elapsedRealtime() - cut.lastAt > OVER_MORE_MS) overNot(cut, false);
        }
        // Its own beep starts nothing; a sentence the person is in the middle of goes on.
        if (!old) {
          if (!vad.speaking() && SystemClock.elapsedRealtime() < beepUntil) continue;
        }
        if (vad.speaking()) voiceAt = SystemClock.elapsedRealtime();
        boolean was = vad.speaking();
        vad.parts(listens && wants.isEmpty());
        short[] piece = vad.feed(frame);
        if (!was && vad.speaking()) {
          // At the start of a hands-free session the sound is its own two tones: what played when they called counts.
          media = old ? from.media : audio != null && audio.isMusicActive();
          player = player(media);
          if (media) hush();
          // Among other people's talk the screen is looked at once something is for the phone.
          look = room ? null : lookSoon();
          hearing = true;
        } else if (was && (piece != null || !vad.speaking())) {
          if (cut != null && !vad.speaking() && cut.tail == Long.MAX_VALUE) {
            cut.tail = SystemClock.elapsedRealtime() - LiveVad.PAUSE_FRAMES * 20L - cut.since;
          }
          if (cut != null) cut.lastAt = SystemClock.elapsedRealtime();
          if (piece != null && !othersRecord()) {
            heardAs = "call level=" + Math.round(vad.spoken()) + " room=" + Math.round(vad.room());
            if (listens) listenTo(LiveVad.wav(piece), vad.goesOn(), media, player, look, woke, cut);
            else hear(LiveVad.wav(piece), null, media, player, look, false, true, woke, SystemClock.elapsedRealtime());
            noise.piece(SystemClock.elapsedRealtime());
            woke = false;
            if (!vad.goesOn()) ended = true;
          } else if (cut != null && !vad.speaking()) {
            // Too short, or for another app that records.
            overNot(cut, false);
          }
          if (vad.speaking()) {
            look = room ? null : lookSoon();
          } else {
            loudAgainAt = SystemClock.elapsedRealtime() + HUSHED_MS;
            hearing = false;
          }
        }
        // Outside, his voice did not stand out from the road and nothing was sent at all (19 Dec 2026): closer is what helps.
        if (!working && !asking && wants.isEmpty() && noise.hint(vad.room(), vad.speaking(), SystemClock.elapsedRealtime())) {
          show(getString(R.string.live_mode_loud));
        }
      }
    } catch (RuntimeException e) {
      Log.w(TAG, "live mode microphone: " + e.getClass().getSimpleName() + " " + e.getMessage());
      if (on) finishSoon(getString(R.string.live_mode_no_mic));
    } finally {
      // The session is over while the voice waits: nobody would let it go on.
      LiveVoice waits = over == null ? null : LiveVoice.peek();
      if (waits != null && waits.held()) waits.stop();
      if (mic != null) mic.release();
      loudAgain();
      tellNoise(noise);
    }
  }

  private static AudioRecord opened() {
    AudioRecord mic = LiveMic.open();
    mic.startRecording();
    return mic;
  }

  /** After the session, on the listening thread: how loud it was, and its last 30 s of sound when it heard nothing. */
  private void tellNoise(LiveNoise noise) {
    Map<String, Object> body = noise.report();
    if (handsFree) body.put("cut_in", cutIn.report());
    short[] sound = noise.unheard();
    if (sound != null) body.put("audio", Base64.encodeToString(LiveVad.wav(sound), Base64.NO_WRAP));
    body.put("session", session);
    if (handsFree) handsFree(this, body);
    try {
      client.postJson("api/v1/voice-live/noise", MiniJson.write(body), 20_000);
    } catch (Exception e) {
      Log.w(TAG, "live mode noise: " + e.getClass().getSimpleName() + " " + e.getMessage());
    }
  }

  // --- What the phone itself plays -----------------------------------------------------

  /**
   * The call microphone takes the phone's own sound out, and takes the person's words with it where both are loud: over a video
   * "pause" came out as "report" and "play" as "plate" (19 Dec 2026). So the phone turns itself down while somebody speaks, as it
   * does for a navigation voice. The system does it and undoes it, also when this app dies; no volume setting is touched.
   */
  private final AudioFocusRequest low = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
      .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANT).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
      .setOnAudioFocusChangeListener(new AudioManager.OnAudioFocusChangeListener() {
        @Override
        public void onAudioFocusChange(int change) {
          // Another app plays now: there is nothing left to undo.
          if (change == AudioManager.AUDIOFOCUS_LOSS) hushed = false;
        }
      }, main).build();
  private static final long HUSHED_MS = 3_000;
  private volatile boolean hushed;
  private volatile long loudAgainAt;

  private void hush() {
    if (!hushed) hushed = audio.requestAudioFocus(low) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
  }

  private void loudAgain() {
    if (!hushed) return;
    hushed = false;
    audio.abandonAudioFocusRequest(low);
  }

  /** When this app paused what played: "play" is for that, for a while. */
  private volatile long pausedAt = -PAUSED_MS;
  private static final long PAUSED_MS = 1_800_000;

  private String player(boolean playing) {
    return playing ? "playing" : SystemClock.elapsedRealtime() - pausedAt < PAUSED_MS ? "paused" : "";
  }

  /** A media key, as a headset has one: it works in every app that plays, at once, beside whatever runs. */
  private void press(final Map<String, Object> reply) {
    if (resting) return;
    final int calm = PhoneControlReceiver.pauses();
    final String key = LiveText.text(reply, "key");
    if ("seek".equals(key) || "volume".equals(key)) {
      moveMedia(reply, key);
      return;
    }
    final int code = "pause".equals(key) ? KeyEvent.KEYCODE_MEDIA_PAUSE : "play".equals(key) ? KeyEvent.KEYCODE_MEDIA_PLAY
        : "next".equals(key) ? KeyEvent.KEYCODE_MEDIA_NEXT : KeyEvent.KEYCODE_MEDIA_PREVIOUS;
    try {
      work.execute(new Runnable() {
        @Override
        public void run() {
          // First its sound is given back, or an app that stopped for it starts again after the pause.
          if (hushed) {
            loudAgain();
            SystemClock.sleep(150);
          }
          if (calm != PhoneControlReceiver.pauses()) return;
          PhoneScreenReader.unsettle();
          audio.dispatchMediaKeyEvent(new KeyEvent(KeyEvent.ACTION_DOWN, code));
          audio.dispatchMediaKeyEvent(new KeyEvent(KeyEvent.ACTION_UP, code));
          if (code == KeyEvent.KEYCODE_MEDIA_NEXT || code == KeyEvent.KEYCODE_MEDIA_PREVIOUS) {
            show(LiveText.text(reply, "show"));
            return;
          }
          boolean pauses = code == KeyEvent.KEYCODE_MEDIA_PAUSE, made = false;
          for (int i = 0; i < 15 && !made && on; i++) {
            SystemClock.sleep(100);
            made = audio.isMusicActive() != pauses;
          }
          Log.i(TAG, "live mode media key " + key + ": " + (made ? "done" : "nothing changed"));
          if (!on || calm != PhoneControlReceiver.pauses()) return;
          if (made) {
            if (pauses) pausedAt = SystemClock.elapsedRealtime();
            show(LiveText.text(reply, "show"));
          } else if (!working) {
            // This app has no ear for the key, so its button is pressed.
            startWork(reply);
          } else {
            synchronized (added) {
              added.add(LiveText.text(reply, "heard"));
            }
          }
        }
      });
    } catch (RejectedExecutionException e) {
      Log.w(TAG, "live mode is over, no key pressed");
    }
  }

  private static double num(Map<?, ?> from, String name, double none) {
    Object v = from == null ? null : from.get(name);
    return v instanceof Number ? ((Number) v).doubleValue() : none;
  }

  /**
   * A move of what plays, or of the sound, without a press (LiveMedia). When the playing app takes no position, or
   * notification access is off, Jev does it on the screen as before.
   */
  private void moveMedia(final Map<String, Object> reply, final String key) {
    if (resting) return;
    final int calm = PhoneControlReceiver.pauses();
    try {
      work.execute(new Runnable() {
        @Override
        public void run() {
          Object m = reply.get("move");
          Map<?, ?> move = m instanceof Map ? (Map<?, ?>) m : null;
          Object inner = move == null ? null : move.get(key);
          Map<?, ?> it = inner instanceof Map ? (Map<?, ?>) inner : null;
          if (calm != PhoneControlReceiver.pauses()) return;
          if ("volume".equals(key)) {
            Object mute = it == null ? null : it.get("mute");
            LiveMedia.volume(LiveModeService.this, num(it, "to", -1), (int) num(it, "by", 0),
                Boolean.TRUE.equals(mute) ? 1 : Boolean.FALSE.equals(mute) ? 0 : -1, num(it, "times", -1));
            show(LiveText.text(reply, "show"));
            return;
          }
          if (hushed) {
            loudAgain();
            SystemClock.sleep(150);
          }
          if (calm != PhoneControlReceiver.pauses()) return;
          String made = LiveMedia.seek(LiveModeService.this, (long) num(it, "to", -1), (long) num(it, "by", 0), num(it, "share", -1));
          Log.i(TAG, "live mode seek: " + made);
          if (!on || calm != PhoneControlReceiver.pauses()) return;
          if ("done".equals(made)) {
            show(LiveText.text(reply, "show"));
          } else if (!working) {
            startWork(reply);
          } else {
            synchronized (added) {
              added.add(LiveText.text(reply, "heard"));
            }
          }
        }
      });
    } catch (RejectedExecutionException e) {
      Log.w(TAG, "live mode is over, nothing moved");
    }
  }

  /** Another recording is running (a voice note in this app, a recorder): that speech is for it. */
  private boolean othersRecord() {
    try {
      return audio != null && audio.getActiveRecordingConfigurations().size() > 1;
    } catch (RuntimeException e) {
      return false;
    }
  }

  /**
   * The listener (operator, 25 Dec 2026: "make a decision on what you are hearing and whether that needs to be communicated to the
   * main thread or not"). All talk goes to it first, on its own thread. Only words said to the phone come back and go on to hear();
   * for the rest nothing is shown, held, joined or restarted. When it gives no answer the sound goes on as it is.
   */
  private void listenTo(final byte[] wav, final boolean goesOn, final boolean media, final String player, final Future<Look> look,
      final boolean woke, final Over cut) {
    final long at = SystemClock.elapsedRealtime();
    judging.incrementAndGet();
    if (cut != null) cut.judging.incrementAndGet();
    try {
      ears.execute(new Runnable() {
        @Override
        public void run() {
          boolean notOver = false, echoed = false;
          try {
            Look seen = look != null && look.isDone() ? ready(look) : null;
            // Digits for a PIN page are for it, and go to nobody who judges talk.
            if (!wants.isEmpty() || (seen != null && seen.gate != null && !seen.gate.unseen)) {
              // Over its own voice nothing but words that were read is taken.
              if (cut == null) pass(wav, null, media, player, look, woke, at);
              else notOver = true;
              return;
            }
            Map<String, Object> body = new LinkedHashMap<String, Object>();
            body.put("audio", Base64.encodeToString(wav, Base64.NO_WRAP));
            if (goesOn) body.put("goes_on", true);
            if (woke) body.put("woke", true);
            if (cut != null) body.put("speaking", LiveText.tail(cut.said, 600));
            if (seen != null) {
              body.put("front_app", seen.app);
              body.put("screen", seen.text);
            }
            body.put("busy", working);
            body.put("media", media);
            if (working || SystemClock.elapsedRealtime() - doingAt < DOING_MS) body.put("doing", doing);
            Map<String, Object> asked = pending;
            if (asked != null) body.put("pending", asked);
            Map<String, Object> reply = null;
            try {
              reply = post("listen", body);
            } catch (Exception e) {
              Log.w(TAG, "live mode listener: " + e.getClass().getSimpleName() + " " + e.getMessage());
              if ("HTTP 404".equals(e.getMessage())) listens = false;
            }
            if (!on) return;
            String said = reply == null ? "" : LiveText.text(reply, "heard");
            if (reply == null || Boolean.TRUE.equals(reply.get("lost"))) {
              // Nobody could read it. Over the voice it may be the voice itself, so it is not taken for a request.
              if (cut == null) pass(wav, null, media, player, look, woke, at);
              else notOver = true;
            } else if (Boolean.TRUE.equals(reply.get("mine"))) {
              if (cut != null && (said.isEmpty() || LiveCutIn.echo(said, cut.said, cut.tail))) {
                echoed = true;
              } else {
                if (cut != null) overMine(cut);
                pass(null, said, media, player, look, woke, at);
              }
            } else {
              boolean more = Boolean.TRUE.equals(reply.get("more"));
              if (more) turn.more(SystemClock.elapsedRealtime());
              room = !more;
              notOver = !more;
            }
          } finally {
            judging.decrementAndGet();
            if (cut != null) {
              // The time first: the listening thread must never see nothing being judged beside an old time.
              cut.lastAt = SystemClock.elapsedRealtime();
              cut.judging.decrementAndGet();
              if (echoed) overNot(cut, true);
              else if (notOver) overNot(cut, false);
            }
          }
        }
      });
    } catch (RejectedExecutionException e) {
      judging.decrementAndGet();
      if (cut != null) cut.judging.decrementAndGet();
    }
  }

  /** It is for the phone, so from here on it counts. */
  private void pass(byte[] wav, String said, boolean media, String player, Future<Look> look, boolean woke, long at) {
    // Said before Go on, and nobody had judged it.
    if (resting || at < goneOnAt) return;
    room = false;
    if (!media && !asking && wants.isEmpty()) show("\u2026");
    hear(wav, said, media, player, look, false, true, woke, at);
  }

  private void hear(byte[] wav, String said, boolean media, String player, Future<Look> look, boolean agreed) {
    hear(wav, said, media, player, look, agreed, wav != null, false, SystemClock.elapsedRealtime());
  }

  /** One piece of speech goes to the server. Nothing is dropped: the third of three quick ones was (18 Dec 2026). */
  private void hear(final byte[] wav, final String said, final boolean media, final String player, final Future<Look> look,
      final boolean agreed, final boolean spoken, final boolean woke, long at) {
    final String mic = spoken ? heardAs : "";
    final int[] piece = turn.heard(at);
    // Words over a running job hold its next move until they are judged: a correction must land before it presses again.
    if (working && spoken) PhoneJobRunner.holdFor(JUDGE_HOLD_MS);
    waiting.incrementAndGet();
    try {
      send.execute(new Runnable() {
        @Override
        public void run() {
          Map<String, Object> reply = null;
          String failed = "";
          try {
            Look at = ready(look);
            Map<String, Object> body = seen(at);
            String pin = !wants.isEmpty() ? wants : at.gate == null || at.gate.unseen ? "" : at.gate.kind;
            if (!pin.isEmpty()) body.put("asks_pin", pin);
            if (wav != null) body.put("audio", Base64.encodeToString(wav, Base64.NO_WRAP));
            else body.put("text", said);
            // A file played in for a test leaves this out, and the review after a conversation then knows it was not the person.
            if (!mic.isEmpty() && !played) body.put("mic", mic);
            if (agreed) body.put("agreed", true);
            if (spoken && wav == null) body.put("listened", true);
            if (woke) body.put("woke", true);
            // They cut in while it was reading this, so "that one" may be in it.
            if (spoken && !cutAt.isEmpty()) {
              body.put("cut_in", LiveText.tail(cutAt, 300));
              cutAt = "";
            } else if (spoken && unread) {
              // Said with every piece until the question was put once more: a yes is not for one they never heard.
              body.put("cut_in", LiveText.tail(unreadAt, 300));
            }
            body.put("seq", piece[0]);
            body.put("since", LivePause.since(piece, restSeq, restAsked));
            body.put("busy", working);
            body.put("media", media);
            if (!player.isEmpty()) body.put("player", player);
            if (working || SystemClock.elapsedRealtime() - doingAt < DOING_MS) body.put("doing", doing);
            Map<String, Object> asked = pending;
            if (asked != null) body.put("pending", asked);
            synchronized (told) {
              if (!told.isEmpty()) body.put("told", new ArrayList<String>(told));
              told.clear();
            }
            if (undelivered) body.put("undelivered", true);
            undelivered = false;
            reply = post("utterance", body);
            if (reply == null) failed = getString(R.string.dictation_need_signin);
          } catch (Exception e) {
            Log.w(TAG, "live mode send: " + e.getClass().getSimpleName() + " " + e.getMessage());
            failed = LOST;
          }
          if (handsFree && reply != null) {
            if (Boolean.TRUE.equals(reply.get("asleep"))) {
              asleep = true;
              finishSoon("");
            }
            // They only called: it listens on.
            if (Boolean.TRUE.equals(reply.get("woken"))) usefulAt = SystemClock.elapsedRealtime();
          }
          if (handsFree && !failed.isEmpty()) Log.w(TAG, "wake: could not send: " + failed);
          // The very first answer may carry the question already, and waitFor does not see it.
          relay(reply);
          if (on && reply != null && "thinking".equals(LiveText.text(reply, "route"))) {
            // They answered, so the question goes now and not when the model is done: "Which one?" was still there long after one was
            // chosen (19 Dec 2026). A press that waits for a yes keeps its question until the answer is sorted.
            if (!LiveText.text(reply, "show").isEmpty() && asking && pending == null) answered();
            notes(reply);
            show(LiveText.text(reply, "show"));
            // Never into what they are saying: the voice would shut the microphone on them.
            if (!hearing) aloud(LiveText.text(reply, "say"));
            // Talk that may be for somebody else shows no words, and no dots either.
            if (!LiveText.text(reply, "show").isEmpty()) {
              thinks = true;
              dots();
            }
            waitFor(piece[0]);
          } else {
            settle(piece[0], reply, failed);
          }
        }
      });
    } catch (RejectedExecutionException e) {
      waiting.decrementAndGet();
    }
  }

  /** At most this long a running job waits for words said over it to be judged. */
  private static final long JUDGE_HOLD_MS = 9_000;

  private static final String LOST = "Could not reach your assistant's computer. Say it again in a moment.";

  /** A model is at work on this piece: its answer is fetched beside the next pieces, which go out meanwhile. */
  private void waitFor(final int piece) {
    try {
      work.execute(new Runnable() {
        @Override
        public void run() {
          Map<String, Object> reply = null;
          try {
            Map<String, Object> first = new LinkedHashMap<String, Object>();
            first.put("route", "thinking");
            first.put("seq", piece);
            reply = whenReady(first, new Callable<Boolean>() {
              @Override
              public Boolean call() {
                return !on || !turn.newest(piece);
              }
            });
            if (reply != null) reply.put("seen", true);
          } catch (Exception e) {
            Log.w(TAG, "live mode answer: " + e.getClass().getSimpleName() + " " + e.getMessage());
          }
          settle(piece, reply, LOST);
        }
      });
    } catch (RejectedExecutionException e) {
      waiting.decrementAndGet();
    }
  }

  /** The answer to one piece is here, or will not come. The microphone's loop acts on it when it is due. */
  private void settle(int piece, Map<String, Object> reply, String failed) {
    Map<String, Object> answer = reply;
    if (answer == null) {
      PhoneJobRunner.release();
      answer = new LinkedHashMap<String, Object>();
      answer.put("route", "failed");
      answer.put("show", failed);
    }
    answer.put("seq", piece);
    if (turn.answered(piece, answer)) {
      thinks = false;
      dots();
    }
    waiting.decrementAndGet();
  }

  @SuppressWarnings("unchecked")
  private void keep(Map<String, Object> reply) {
    Object said = reply == null ? null : reply.remove("pins");
    if (!(said instanceof List)) return;
    synchronized (secrets) {
      for (Object one : (List<?>) said) {
        if (!(one instanceof Map)) continue;
        Map<String, Object> pin = new LinkedHashMap<String, Object>((Map<String, Object>) one);
        pin.put("at", SystemClock.elapsedRealtime());
        secrets.add(pin);
      }
    }
  }

  /** What was said last for such a page, and no second time; null when nothing fits it. */
  private String secret(LivePin gate) {
    String newest = null;
    synchronized (secrets) {
      for (Iterator<Map<String, Object>> all = secrets.iterator(); all.hasNext(); ) {
        Map<String, Object> pin = all.next();
        boolean old = SystemClock.elapsedRealtime() - ((Number) pin.get("at")).longValue() > SECRET_MS;
        String value = LiveText.text(pin, "value");
        if (!old && (!gate.kind.equals(LiveText.text(pin, "kind")) || !gate.takes(value))) continue;
        if (!old) newest = value;
        all.remove();
      }
    }
    return newest;
  }

  private void forget() {
    synchronized (secrets) {
      secrets.clear();
    }
  }

  private String listening() {
    return "Listening" + (with.isEmpty() ? "" : ", with your " + with + " assistant");
  }

  /** Opens the server's line to the speech service, or the first sentence waits a second or more for it. */
  private void getReady() {
    String began = client.openKey();
    Map<String, Object> body = new LinkedHashMap<String, Object>();
    body.put("full", fullAccess(this));
    try {
      Map<String, Object> answer = post("ready", body);
      if (answer != null && left(answer)) away = true;
      if (answer != null) cutIn.settings(LiveText.map(answer, "cut_in"));
    } catch (Exception e) {
      Log.w(TAG, "live mode ready: " + e.getClass().getSimpleName() + " " + e.getMessage());
    }
    // It moved to the profile that has the phone: the name on the screen was the other one.
    if (!client.openKey().equals(began)) show(listening());
    // The profile open in the app is asked too: once it runs there again, the next start is there (operator, 27 Dec 2026).
    String app = client.appKey();
    if (app.equals(client.openKey())) return;
    // Only the profile that works the phone is told of quick hands.
    body.remove("hands");
    try {
      String answer = client.postJson(app, "api/v1/voice-live/ready", MiniJson.write(body), 10_000);
      Object parsed = answer == null ? null : MiniJson.parse(answer);
      if (parsed instanceof Map && !Boolean.TRUE.equals(((Map<?, ?>) parsed).get("elsewhere"))) client.runsAgain(app);
    } catch (Exception e) {
      Log.w(TAG, "live mode ready there: " + e.getClass().getSimpleName() + " " + e.getMessage());
    }
  }

  @SuppressWarnings("unchecked")
  private Map<String, Object> post(String path, Map<String, Object> body) throws Exception {
    body.put("session", session);
    // This app can check by itself what the screen shows after a step.
    if ("utterance".equals(path) || "step".equals(path)) body.put("checks", true);
    // And it knows the step "Double-tap x,y".
    if ("utterance".equals(path) || "step".equals(path)) body.put("double_tap", true);
    if ("utterance".equals(path) || "step".equals(path) || "news".equals(path)) canShow(body);
    boolean asks = "utterance".equals(path) || "step".equals(path) || "listen".equals(path);
    Future<?> names = asks ? listing : null;
    if (knownApps.isEmpty() && names != null) {
      try {
        names.get(6, TimeUnit.SECONDS);
      } catch (Exception e) {
        Log.w(TAG, "live mode goes on without the app names: " + e.getClass().getSimpleName());
      }
    }
    if (asks) body.put("apps", knownApps);
    int readMs = "listen".equals(path) ? 15_000 : "ready".equals(path) ? 10_000 : 60_000;
    // Live mode works with the profile that has the phone: a server without it says elsewhere and the same goes to the
    // next one (operator, 27 Dec 2026). Each round rules one profile out; the count only bounds it.
    int moves = client.profileCount();
    while (true) {
      String at = client.openKey();
      String other = client.otherLabel();
      if (asks && !other.isEmpty()) {
        Map<String, Object> two = new LinkedHashMap<String, Object>();
        two.put("open", client.openLabel());
        two.put("other", other);
        body.put("assistants", two);
      } else {
        body.remove("assistants");
      }
      // This app can carry a question from one profile's server to the other's notes.
      if ("utterance".equals(path) || "step".equals(path)) {
        if (!other.isEmpty()) body.put("relays", true);
        else body.remove("relays");
      }
      // Quick hands post many times a second: only with full access and on the profile's own address.
      if ("ready".equals(path) || "utterance".equals(path) || "step".equals(path)) {
        if (fullAccess(this) && client.direct()) body.put("hands", quickFlag());
        else body.remove("hands");
      }
      if (handsFree) handsFree(this, body);
      String answer = client.postJson(at, "api/v1/voice-live/" + path, MiniJson.write(body), readMs);
      if (answer == null) return null;
      Object parsed = MiniJson.parse(answer);
      if (!(parsed instanceof Map)) throw new IllegalStateException("bad answer");
      Map<String, Object> reply = (Map<String, Object>) parsed;
      if (Boolean.TRUE.equals(reply.get("elsewhere")) && moves-- > 0 && client.elsewhere(at)) {
        with = client.openLabel();
        continue;
      }
      return reply;
    }
  }

  /** What this app cannot do for quick hands. */
  private static Map<String, Object> quickFlag() {
    Map<String, Object> flag = new LinkedHashMap<String, Object>();
    flag.put("v", 1);
    List<Object> lacks = new ArrayList<Object>();
    Collections.addAll(lacks, "hold", "fast_picture", "fast_place");
    flag.put("lacks", lacks);
    // It can keep a finger down for a chosen time.
    flag.put("holds", true);
    // HandsRules knows "" among the names of an operation.
    flag.put("nameless", true);
    return flag;
  }

  // --- Floating notes -----------------------------------------------------------------

  /** This app can show notes, and which there are (operator, 27 Dec 2026). */
  private void canShow(Map<String, Object> body) {
    body.put("panels", true);
    body.put("panels_open", deck.notes.forServer());
  }

  /** A reply's note to the screen, once: it is taken out of the reply, which is often looked at twice. Any thread. */
  private void notes(Map<String, Object> reply) {
    if (reply == null || !on) return;
    synchronized (rests) {
      if (resting) {
        heldNotes.add(reply);
        return;
      }
    }
    Object panel = reply.remove("panel");
    Object what = LivePanels.actions(reply.remove("panel_dos"), reply.remove("panel_do"));
    boolean other = Boolean.TRUE.equals(reply.remove(FROM_OTHER));
    if (panel != null || what != null) deck.apply(panel, what, session, other ? client.otherKey() : client.openKey());
  }

  // --- What the server answered --------------------------------------------------------

  private void heard(Map<String, Object> reply) {
    Object seq = reply.get("seq");
    if (resting || seq instanceof Number && ((Number) seq).intValue() <= restSeq) {
      // Said before Go on: nothing of it touches the phone without a fresh look.
      reply.remove("pins");
      int how = LivePause.late(reply, restAsked);
      if (how != LivePause.AS_IS) letGo();
      if (how == LivePause.WORK) {
        Map<String, Object> work = LivePause.kept(reply, doing);
        if (working) tellToo(reply);
        else if (work != null) startWork(work);
      }
      if (how != LivePause.AS_IS) return;
    }
    keep(reply);
    notes(reply);
    String route = LiveText.text(reply, "route");
    // Not a change to the running job: it goes on. A correction or a stop ends it from runJob instead.
    if (!"adjust".equals(route) && !"stop_job".equals(route) && !"cancelled".equals(route)) letGo();
    if (Boolean.TRUE.equals(reply.get("back"))) takeFromOther();
    if (asksToWait() && !"ignore".equals(route)) answered();
    if ("ignore".equals(route)) {
      show(LiveText.text(reply, "show")); // it does not count as use
      return;
    }
    // Words it could not make out: a question stays open, and they do not count as use.
    boolean failed = "failed".equals(route);
    if (!failed) usefulAt = SystemClock.elapsedRealtime();
    if ("busy".equals(route) || failed) {
      show(LiveText.text(reply, "show"));
      aloud(reply);
      return;
    }
    if ("next".equals(route)) {
      later.add(LiveText.text(reply, "heard"));
      show(LiveText.text(reply, "show"));
      return;
    }
    if ("adjust".equals(route)) {
      synchronized (added) {
        added.add(LiveText.text(reply, "heard"));
      }
      show(LiveText.text(reply, "show"));
      if (!working) again();
      return;
    }
    if ("end".equals(route)) {
      finishSoon("");
      return;
    }
    if ("stop_job".equals(route)) {
      stopWork();
      return;
    }
    if ("player".equals(route)) {
      press(reply);
      return;
    }
    if (asking) answered();
    inHand(reply);
    offAfter = false;
    ends(reply);
    if ("open_work".equals(route)) {
      openWork(reply);
      return;
    }
    if ("pin".equals(route)) {
      // It is kept already. The work that waits for it goes on, or begins here.
      show(LiveText.text(reply, "show"));
      if (!working) startWork(reply);
      return;
    }
    if (Boolean.TRUE.equals(reply.get("hand"))) {
      passOn(reply);
      return;
    }
    if (!moves(reply)) {
      answer(reply);
      return;
    }
    takeAdded();
    if (working) takeOver(reply);
    else startWork(reply);
  }

  /** The person is done talking, so the request goes to the assistant now, whole. */
  private void passOn(final Map<String, Object> reply) {
    show(LiveText.text(reply, "show"));
    try {
      work.execute(new Runnable() {
        @Override
        public void run() {
          Map<String, Object> sent = null;
          try {
            Map<String, Object> body = new LinkedHashMap<String, Object>();
            body.put("seq", reply.get("seq"));
            sent = post("send", body);
          } catch (Exception e) {
            Log.w(TAG, "live mode pass on: " + e.getClass().getSimpleName() + " " + e.getMessage());
          }
          if (!on) return;
          if (sent == null) {
            show(LOST);
            aloud(LOST);
            return;
          }
          inHand(sent);
          answer(sent);
        }
      });
    } catch (RejectedExecutionException e) {
      Log.w(TAG, "live mode is over, nothing passed on");
    }
  }

  /**
   * A request for the other profile's assistant (operator, 19 Dec 2026: "if there's some personal request you get it done
   * through the personal profile"). The phone is signed in to both, so it goes there as the person's own message.
   */
  private void giveOther(final Map<String, Object> reply) {
    final Map<String, Object> body = LiveText.map(reply, "give");
    if (body == null) return;
    show(LiveText.text(reply, "show"));
    final String name = client.otherLabel().toLowerCase(java.util.Locale.ROOT);
    try {
      work.execute(new Runnable() {
        @Override
        public void run() {
          Map<String, Object> made = null;
          try {
            made = toOther("give", body);
          } catch (Exception e) {
            Log.w(TAG, "live mode other profile: " + e.getClass().getSimpleName() + " " + e.getMessage());
          }
          if (!on) return;
          boolean has = made != null && "assistant".equals(LiveText.text(made, "route"));
          if (!has) {
            made = new LinkedHashMap<String, Object>();
            made.put("route", "done");
            made.put("show", "I could not reach your " + name + " assistant, so nothing was passed on.");
            undelivered = true;
          }
          tell(LiveText.text(made, "show"));
          if (has) {
            awayOther = true;
            made.put("at_other", true);
          }
          answer(made);
        }
      });
    } catch (RejectedExecutionException e) {
      Log.w(TAG, "live mode is over, nothing given");
    }
  }

  private void takeFromOther() {
    awayOther = false;
    try {
      work.execute(new Runnable() {
        @Override
        public void run() {
          try {
            Map<String, Object> made = toOther("back", new LinkedHashMap<String, Object>());
            if (made != null && Boolean.TRUE.equals(made.get("stopped"))) return;
          } catch (Exception e) {
            Log.w(TAG, "live mode other profile: " + e.getClass().getSimpleName() + " " + e.getMessage());
          }
          String line = "Your " + client.otherLabel().toLowerCase(java.util.Locale.ROOT) + " assistant could not be stopped.";
          tell(line);
          show(line);
        }
      });
    } catch (RejectedExecutionException e) {
      Log.w(TAG, "live mode is over, nothing taken back");
    }
  }

  /** What the assistant did, in this app: the conversation a tap on its notification opens. */
  private void openWork(Map<String, Object> reply) {
    if (resting) return;
    if (handsFree && locked(this)) {
      show(getString(R.string.wake_locked));
      aloud(getString(R.string.wake_locked));
      return;
    }
    show(LiveText.text(reply, "show"));
    Intent there = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
        .putExtra(MainActivity.EXTRA_CONVERSATION_ID, LiveText.text(reply, "conversation"));
    // Always named: the app may show another profile than the one live mode works with (operator, 27 Dec 2026).
    String key = Boolean.TRUE.equals(reply.get("other")) ? client.otherKey() : client.openKey();
    if (!key.isEmpty()) there.putExtra(ProfileStore.EXTRA_PROFILE_ID, key);
    if (!started(there)) {
      show("I could not open it. It is in your inbox.");
    }
  }

  private void inHand(Map<String, Object> reply) {
    String now = LiveText.text(reply, "doing");
    if (now.isEmpty()) return;
    doing = now;
    doingAt = SystemClock.elapsedRealtime();
  }

  private List<String> takeAdded() {
    synchronized (added) {
      List<String> out = new ArrayList<String>(added);
      added.clear();
      return out;
    }
  }

  /** Words that came just as the job ended are sent once more, now that nothing runs. */
  private void again() {
    List<String> late = takeAdded();
    if (!late.isEmpty()) hear(null, String.join(". ", late), false, "", null, false);
  }

  /** They asked for live mode to be switched off too, once the request is done. */
  private volatile boolean offAfter;

  private void ends(Map<String, Object> reply) {
    if (Boolean.TRUE.equals(reply.get("off"))) offAfter = true;
  }

  /** Nothing more to do on the phone: the answer, or the question it waits on. */
  private void answer(Map<String, Object> reply) {
    synchronized (rests) {
      if (resting) {
        heldAnswers.add(reply);
        return;
      }
    }
    notes(reply);
    usefulAt = SystemClock.elapsedRealtime();
    if (offAfter && "done".equals(LiveText.text(reply, "route")) && !LiveText.asks(reply)) {
      aloud(reply);
      finishSoon(handsFree ? "" : LiveText.clip(LiveText.text(reply, "show"), LiveText.MOST));
      return;
    }
    if ("give".equals(LiveText.text(reply, "route"))) {
      giveOther(reply);
      return;
    }
    boolean asks = LiveText.asks(reply);
    // It will wait behind the voice, and may be dropped with it. Anything else that is said now has taken the old question's place.
    LiveVoice voice = LiveVoice.peek();
    Over cut = over;
    boolean held = voice != null && voice.held();
    // Together, so that a pause finds the whole question or none of it.
    synchronized (rests) {
      if (resting) {
        heldAnswers.add(reply);
        return;
      }
      if (asks) unreadAt = cut != null && !cut.at.isEmpty() ? cut.at : HEARD_LAST;
      // A question that still waits stays unread, whatever else is said meanwhile.
      unread = asks ? held : unread && asking;
      if (asks) {
        pending = LiveText.map(reply, "pending");
        askedAt = usefulAt;
        asking = true;
      }
    }
    put(LiveText.shown(LiveText.text(reply, "show"), asks), asks);
    aloud(reply);
    if ("assistant".equals(LiveText.text(reply, "route"))) {
      // It went to the assistant: two short tones, so that is never missed (operator, 18 Dec 2026: "you should make some sound").
      if (reply.get("at_other") == null) away = true;
      newsAt = usefulAt;
      main.post(new Runnable() {
        @Override
        public void run() {
          if (on) sound(ToneGenerator.TONE_PROP_ACK, HANDED_MS);
        }
      });
    }
  }

  private void stopWork() {
    final boolean was = working || thinks;
    round++;
    main.post(new Runnable() {
      @Override
      public void run() {
        if (!on) return;
        if (resting) {
          synchronized (rests) {
            kept = null;
          }
          asksAgain = false;
          takeAdded();
          later.clear();
          return;
        }
        newSession();
        working = false;
        thinks = false;
        dots();
        takeAdded();
        later.clear();
        forget();
        answered();
        show(was ? "Stopped." : "Nothing was running. Say \u201cstop listening\u201d to switch live mode off.");
      }
    });
  }

  /** Hands-free: the phone was locked while a job ran. Nothing more is pressed or read. Main thread. */
  private void stopForLock() {
    round++;
    newSession();
    working = false;
    thinks = false;
    dots();
    takeAdded();
    later.clear();
    if (asking) answered();
    usefulAt = SystemClock.elapsedRealtime();
    Log.i(TAG, "wake: the phone was locked, the job stops");
    show(getString(R.string.wake_locked));
    aloud(getString(R.string.wake_locked));
  }

  /** Main thread. The job of the old session id finds its session gone and stops before its next press. */
  private void newSession() {
    sid = session + "-" + (++sids);
    PhoneControlReceiver.live("start", host, sid);
  }

  /** Said to be done instead of what runs: the running one ends and this one starts. */
  private void takeOver(final Map<String, Object> reply) {
    round++;
    main.post(new Runnable() {
      @Override
      public void run() {
        if (!on) return;
        if (resting) {
          synchronized (rests) {
            kept = LivePause.kept(reply, doing);
          }
          return;
        }
        newSession();
        startWork(reply);
      }
    });
  }

  // --- Doing it ------------------------------------------------------------------------

  /** Its words go along with the work that goes on. */
  private void tellToo(Map<String, Object> reply) {
    String words = LiveText.text(reply, "heard");
    if (words.isEmpty()) return;
    synchronized (added) {
      added.add(words);
    }
  }

  /** What was said during the work is part of the request too, also when a pause falls before the server has it. */
  private void keepToo(String heard, List<String> more, int mine) {
    if (more.isEmpty()) return;
    synchronized (rests) {
      Map<String, Object> goes = goes(mine);
      if (goes != null) goes.put("heard", (heard.isEmpty() ? "" : heard + ". ") + String.join(". ", more));
    }
  }

  /** The request in hand of this round, also when a pause has just put it aside; else null. Under rests. */
  private Map<String, Object> goes(int mine) {
    return !over(mine) ? atWork : resting && mine == restRound ? kept : null;
  }

  /** Done for the request outside a job's own list, so that after a pause it is not done again. sure: it was made. */
  private void didToo(String what, boolean sure, int mine) {
    synchronized (rests) {
      // Not sure and no pause: the result says why.
      if (sure || over(mine)) LivePause.did(goes(mine), what);
    }
  }

  /** The job has ended, so what it did is the request's; what comes next stands after it. */
  private void jobOver(Map<String, Object> result, int mine) {
    synchronized (rests) {
      if (over(mine) || !result.containsKey("done")) return;
      LivePause.add(atWork, progressed);
      progressed = null;
    }
  }

  private void startWork(final Map<String, Object> first) {
    // A locked phone: no job, launch or press, whatever a reply says.
    if (handsFree && locked(this)) {
      PhoneJobRunner.release();
      show(getString(R.string.wake_locked));
      aloud(getString(R.string.wake_locked));
      return;
    }
    final int mine;
    synchronized (rests) {
      if (resting) {
        PhoneJobRunner.release();
        // The request in hand stays the one that goes on; what came after it is told with it.
        if (kept == null) kept = LivePause.kept(first, doing);
        else tellToo(first);
        return;
      }
      atWork = LivePause.kept(first, doing);
      mine = ++round;
      working = true;
    }
    dots();
    // Shown already while the model was at work on them.
    if (!Boolean.TRUE.equals(first.get("seen"))) show(LiveText.heard(LiveText.text(first, "heard")));
    try {
      work.execute(new Runnable() {
        @Override
        public void run() {
          Map<String, Object> last = null;
          try {
            last = workThrough(first, mine);
          } catch (Exception e) {
            Log.w(TAG, "live mode work: " + e.getClass().getSimpleName() + " " + e.getMessage());
            last = new LinkedHashMap<String, Object>();
            last.put("show", "I lost the connection to your assistant's computer part way. Nothing more was pressed.");
          }
          synchronized (rests) {
            if (!on || mine != round) return;
            working = false;
          }
          dots();
          doingAt = SystemClock.elapsedRealtime();
          if (last != null) answer(last);
          again();
        }
      });
    } catch (RejectedExecutionException e) {
      working = false;
      dots();
    }
  }

  /** What to do next, after the end of a job. */
  private Map<String, Object> nextStep(Map<String, Object> body, final int mine) throws Exception {
    body.put("waits", true);
    return whenReady(post("step", body), new Callable<Boolean>() {
      @Override
      public Boolean call() {
        // What was said meanwhile asks again at once.
        return over(mine) || wasAdded();
      }
    });
  }

  private boolean over(int mine) {
    return !on || mine != round;
  }

  /** Runs the reply, and whatever the server answers to its result, until nothing is left to press. */
  private Map<String, Object> workThrough(Map<String, Object> reply, int mine) throws Exception {
    boolean stopsAtPin = true;
    while (true) {
      String request;
      synchronized (rests) {
        if (over(mine)) return null;
        atWork = LivePause.kept(reply, doing);
        // The request itself, where the reply's own words are only the yes to a press.
        request = LiveText.text(atWork, "heard");
        progressed = null;
      }
      boolean back = Boolean.TRUE.equals(reply.get("paused"));
      // It was locked part way.
      if (handsFree && locked(this)) {
        Map<String, Object> stopped = new LinkedHashMap<String, Object>();
        stopped.put("route", "done");
        stopped.put("show", getString(R.string.wake_locked));
        return stopped;
      }
      String heard = LiveText.text(reply, "heard");
      String note = LiveText.text(reply, "show");
      Map<String, Object> mission = LiveText.map(reply, "mission");
      Map<String, Object> job = LiveText.map(reply, "job");
      Map<String, Object> press = LiveText.map(reply, "press");
      Map<String, Object> quick = LiveText.map(reply, "hands");
      String launch = LiveText.text(reply, "launch");
      notes(reply);
      show(LiveText.clip(note, LiveText.MOST));
      Map<String, Object> result = new LinkedHashMap<String, Object>();
      result.put("status", "opened");
      // Where the phone's time goes, apart from the job's own parts (27 Dec 2026).
      Map<String, Object> times = new LinkedHashMap<String, Object>();
      long opening = SystemClock.elapsedRealtime();
      if (over(mine)) return null;
      String unopened = launch.isEmpty() ? "" : open(launch, LiveText.text(reply, "search"));
      if (!launch.isEmpty()) times.put("open_ms", SystemClock.elapsedRealtime() - opening);
      if (back) {
        LivePause.tell(result, reply);
      } else if (!unopened.isEmpty()) {
        result.put("status", "handed_back");
        result.put("why", unopened);
      } else if (press != null) {
        String made = pressIt(press, mine);
        if ("done".equals(made) || made.startsWith(NOT_THROUGH)) didToo(LivePause.pressed(press, "done".equals(made)), "done".equals(made), mine);
        result.put("status", "done".equals(made) ? "done" : "handed_back");
        if (!"done".equals(made)) result.put("why", made);
      } else if (quick != null) {
        result = quickHands(quick, mine);
      }
      if (over(mine)) return null;
      if (job != null && !"handed_back".equals(result.get("status"))) {
        result = runJob(job, mine, stopsAtPin);
        jobOver(result, mine);
      }
      Look look = null;
      String stuck = "";
      if (job != null || press != null || mission != null || fullAccess(this)) {
        // A touch at a place has waited already, and the bar of a video hides again after 3 s.
        long looking = SystemClock.elapsedRealtime();
        look = look(LiveText.atPlace(result) ? 0 : PhoneScreenReader.SETTLE_LIMIT_MS);
        times.put("look_ms", SystemClock.elapsedRealtime() - looking);
        // After a pause the page may be the person's own: no PIN goes into it before the server has seen it.
        for (int i = 0; !back && i < PIN_ROUNDS && !over(mine) && (look.gate != null || LivePin.WHY.equals(result.get("why"))); i++) {
          if (look.gate != null) stuck = through(look.gate, mine);
          if (!stuck.isEmpty()) break;
          // The steps after the PIN are known already.
          if (LivePin.WHY.equals(result.get("why"))) {
            job = LiveText.rest(job, LiveText.list(result, "done").size());
            synchronized (rests) {
              if (over(mine)) return null;
              // Kept with the steps that are left, as they are counted from here on.
              LivePause.left(atWork, job);
              progressed = null;
            }
            result = runJob(job, mine, true);
            jobOver(result, mine);
          }
          look = look();
        }
      }
      if (over(mine)) return null;
      if (!stuck.isEmpty()) {
        result.put("status", "handed_back");
        result.put("why", stuck);
      }
      // They said what to do on that very page, so the next job may act on it.
      stopsAtPin = !SAID.equals(stuck);
      usefulAt = SystemClock.elapsedRealtime();
      String status = LiveText.text(result, "status");
      List<String> more = takeAdded();
      if (!more.isEmpty()) more.addAll(restOfIt(mine));
      keepToo(request, more, mine);
      if (over(mine)) return null;
      if (mission == null && more.isEmpty() && ("done".equals(status) || "opened".equals(status))) {
        Map<String, Object> done = LiveText.finished(heard, LiveText.text(reply, "after"));
        // Finished lists are the ones most worth timing, and no step is posted for them.
        if (job != null || !times.isEmpty()) timing(job, result, times);
        return done;
      }
      Map<String, Object> body = seen(look == null || !more.isEmpty() ? look() : look);
      if (NOBODY.equals(stuck)) body.put("asks_pin", look.gate == null ? "pin" : look.gate.kind);
      body.putAll(result);
      body.putAll(times);
      body.put("heard", heard);
      if (job != null) body.put("job", job);
      if (mission != null) body.put("mission", mission);
      if (!more.isEmpty()) body.put("steer", more);
      reply = nextStep(body, mine);
      // Decided without what was said meanwhile: asked again with it, instead of doing the wrong thing first.
      for (int i = 0; !over(mine) && wasAdded() && (i < 2 && moves(reply) || "thinking".equals(LiveText.text(reply, "route"))); i++) {
        more.addAll(takeAdded());
        more.addAll(restOfIt(mine));
        keepToo(request, more, mine);
        if (over(mine)) return null;
        body.put("steer", more);
        reply = nextStep(body, mine);
      }
      if (over(mine)) return null;
      if (reply == null) throw new IllegalStateException("not signed in");
      inHand(reply);
      ends(reply);
      if (!moves(reply)) return reply;
    }
  }

  /**
   * The phone wants a finger, a PIN or a password. With full access what the person said for it is typed, once.
   * Else they are asked, and it waits while they do it. "" when the way is clear, else why it is not.
   */
  private String through(LivePin first, int mine) {
    final int calm = PhoneControlReceiver.pauses();
    boolean full = fullAccess(this);
    String door = "", failed = "";
    long began = SystemClock.elapsedRealtime(), until = began + PIN_WAIT_MS;
    int had;
    synchronized (added) {
      had = added.size();
    }
    LivePin gate = first;
    Set<String> typed = new HashSet<String>();
    try {
      // Between two such pages there is a moment without one, so it looks twice.
      for (int clear = 0; !over(mine); ) {
        if (gate == null) {
          if (++clear == 2) return "";
        } else {
          clear = 0;
          long now = SystemClock.elapsedRealtime();
          String secret = full ? secret(gate) : null;
          String spot = gate.kind + " " + gate.front;
          // One that worked before, once: a page that asks again after it wants another.
          if (secret == null && full && !typed.contains(spot) && gate.takes(PROVEN.get(spot))) secret = PROVEN.get(spot);
          if (secret != null) {
            typed.add(spot);
            show("password".equals(gate.kind) ? "Typing your password" : "code".equals(gate.kind) ? "Typing the code" : "Typing your PIN");
            String made = PhoneJobRunner.pin(sid, secret, gate.kind);
            if ("done".equals(made) || "stopped".equals(made)) didToo(LivePause.typed(gate.kind, "done".equals(made)), "done".equals(made), mine);
            Log.i(TAG, "live mode PIN: " + made);
            // Under rests: a pause forgets the PINs that pay after it.
            synchronized (rests) {
              if (calm == PhoneControlReceiver.pauses() && "done".equals(made) && !"code".equals(gate.kind)) PROVEN.put(spot, secret);
              else PROVEN.remove(spot);
            }
            failed = "done".equals(made) ? "" : "wrong".equals(made) ? "That did not work. Say it again, or type it."
                : "I could not type it here. Please type it yourself.";
            door = "";
            until = SystemClock.elapsedRealtime() + PIN_WAIT_MS;
          } else {
            if (now > until) return NOBODY;
            synchronized (added) {
              if (added.size() > had) return SAID;
            }
            // Asked once for each door: from the finger to the PIN box it is still the same one.
            String asked = failed + gate.kind + gate.unseen;
            if (!asked.equals(door) && now - began > (gate.unseen ? UNSEEN_ASK_MS : PIN_ASK_MS)) {
              door = asked;
              wants = gate.kind;
              put(failed.isEmpty() ? gate.line(full) : failed, true);
              aloud(failed.isEmpty() ? gate.line(full) : failed);
            }
          }
        }
        SystemClock.sleep(200);
        gate = look().gate;
      }
      return "stopped";
    } finally {
      wants = "";
      if (!door.isEmpty() && calm == PhoneControlReceiver.pauses()) answered();
    }
  }

  /** Words about the running request stopped it: the person is heard out before the next move is decided. */
  private List<String> restOfIt(int mine) {
    long until = SystemClock.elapsedRealtime() + HEAR_OUT_MS;
    while (!over(mine) && (talking() || turn.open()) && SystemClock.elapsedRealtime() < until) SystemClock.sleep(50);
    return takeAdded();
  }

  /** The answer is something to do on the phone. */
  private static boolean moves(Map<String, Object> reply) {
    String route = LiveText.text(reply, "route");
    return "open_app".equals(route) || "job".equals(route) || "press".equals(route) || "hands".equals(route);
  }

  private boolean wasAdded() {
    synchronized (added) {
      return !added.isEmpty();
    }
  }

  /** What a finished job says about its time and its checks. */
  private static final String[] TIMED = {"spent", "phone_ms", "jev_calls", "checks_made", "checks_failed", "load_waits",
      "waits_cut", "waits_cut_ms", "looks_short"};

  private static void timed(Map<String, Object> to, Map<String, Object> from) {
    for (String name : TIMED) if (from.containsKey(name)) to.put(name, from.get(name));
    // "checks" in a post says this app can check (post), so the count goes under another name.
    if (from.containsKey("checks")) to.put("checks_made", from.get("checks"));
  }

  /** Never waited for; a server without this path answers 404, which changes nothing. */
  private void timing(Map<String, Object> job, Map<String, Object> result, Map<String, Object> times) {
    final Map<String, Object> body = new LinkedHashMap<String, Object>(times);
    timed(body, result);
    body.put("session", session);
    body.put("steps", LiveText.list(job, "steps").size());
    body.put("status", result.get("status"));
    try {
      work.execute(new Runnable() {
        @Override
        public void run() {
          try {
            client.postJson("api/v1/voice-live/timing", MiniJson.write(body), 10_000);
          } catch (Exception e) {
            Log.w(TAG, "live mode timing: " + e.getClass().getSimpleName());
          }
        }
      });
    } catch (RuntimeException e) {
      Log.w(TAG, "live mode timing: " + e.getClass().getSimpleName());
    }
  }

  /** One job of quick hands (HandsChannel). The result in the words the server reads; null when live mode stopped. */
  private Map<String, Object> quickHands(Map<String, Object> open, final int mine) {
    final String key = client.openKey();
    Map<String, Object> head = new LinkedHashMap<String, Object>();
    head.put("session", session);
    head.put("full", fullAccess(this));
    if (handsFree) handsFree(this, head);
    letGo();
    PhoneJobRunner.Quick phone = PhoneJobRunner.quick(sid, finger, fullAccess(this));
    // The job a "stop" just ended needs a moment to notice.
    for (int i = 0; i < 20 && phone == null && !over(mine); i++) {
      SystemClock.sleep(200);
      phone = PhoneJobRunner.quick(sid, finger, fullAccess(this));
    }
    HandsChannel.Link link = new HandsChannel.Link() {
      @Override
      public String post(String json, int waitMs) throws Exception {
        return client.postKept(key, "api/v1/voice-live/hands", json, waitMs);
      }
    };
    HandsChannel.Person person = new HandsChannel.Person() {
      @Override
      public boolean over() {
        return LiveModeService.this.over(mine);
      }

      @Override
      public boolean added() {
        return wasAdded();
      }

      @Override
      public boolean locked() {
        return LiveModeService.locked(LiveModeService.this);
      }

      @Override
      public void show(String line) {
        LiveModeService.this.show(LiveText.clip(line, LiveText.MOST));
      }

      @Override
      public String label(String pkg) {
        String label = knownLabels.get(pkg);
        return label == null ? pkg : label;
      }
    };
    Object silence = open.get("silence_s");
    return HandsChannel.run(link, phone, person, head, LiveText.text(open, "job"),
        silence instanceof Number ? ((Number) silence).intValue() : 15, SAID);
  }

  /** One job for Jev, each of its steps named as it comes. The result in the words the server reads. */
  private Map<String, Object> runJob(Map<String, Object> job, final int mine, boolean stopsAtPin) {
    Map<String, Object> result = new LinkedHashMap<String, Object>();
    result.put("status", "handed_back");
    String mySid = sid;
    Map<String, Object> told = new LinkedHashMap<String, Object>(job);
    told.put("stops_at_pin", stopsAtPin);
    told.put("full", fullAccess(this));
    told.put("steps", LiveText.onScreen(LiveText.list(job, "steps"), perX, perY));
    String coded = Base64.encodeToString(MiniJson.write(told).getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
    letGo();
    if (over(mine)) return result;
    String started = PhoneJobRunner.start(this, mySid, coded, finger);
    // The job a "stop" just ended needs a moment to notice.
    for (int i = 0; i < 20 && "busy".equals(started) && !over(mine); i++) {
      SystemClock.sleep(200);
      started = PhoneJobRunner.start(this, mySid, coded, finger);
    }
    if (!"started".equals(started)) {
      result.put("why", "no-key".equals(started) ? "the phone has no key for Jev yet" : "Jev could not start: " + started);
      return result;
    }
    // From here on the phone's record is this job's, also before the first look at it.
    progress(mine, new LinkedHashMap<String, Object>());
    List<String> steps = LiveText.list(job, "steps");
    String named = "";
    long until = SystemClock.elapsedRealtime() + JOB_LIMIT_MS;
    while (!over(mine) && SystemClock.elapsedRealtime() < until) {
      SystemClock.sleep(250);
      Map<String, Object> now = over(mine) ? null : progress(PhoneJobRunner.status(mySid));
      if (now == null) continue;
      progress(mine, now);
      List<String> done = LiveText.list(now, "done");
      String step = LiveText.step(steps, done.size());
      if (!step.equals(named)) show(step);
      named = step;
      if (!Boolean.TRUE.equals(now.get("finished"))) {
        if (!wasAdded()) continue;
        // "No, not that one" stops it before the next press (operator, 18 Dec 2026: "listen to what I last said").
        main.post(new Runnable() {
          @Override
          public void run() {
            if (!over(mine)) newSession();
          }
        });
        for (int i = 0; i < 50 && mySid.equals(sid) && !over(mine); i++) SystemClock.sleep(20);
        result.put("why", SAID);
        result.put("done", done);
        result.put("did", LiveText.list(now, "did"));
        // The job's times are in its result only. It is not waited for, so new words are answered as fast as before.
        Map<String, Object> ended = progress(PhoneJobRunner.status(mySid));
        timed(result, ended != null && Boolean.TRUE.equals(ended.get("finished")) ? ended : now);
        return result;
      }
      result.put("status", LiveText.text(now, "status"));
      result.put("why", LiveText.text(now, "why"));
      result.put("done", done);
      result.put("did", LiveText.list(now, "did"));
      timed(result, now);
      if ("needs_you".equals(result.get("status"))) {
        if (now.get("x") instanceof Number && now.get("y") instanceof Number) {
          // Only the picture shows it.
          result.put("button", LiveText.clip(LiveText.text(now, "button"), 60));
          result.put("x", now.get("x"));
          result.put("y", now.get("y"));
          result.put("touch", true);
          touchPage = page();
        } else {
          place(result, LiveText.text(now, "button"));
        }
      }
      return result;
    }
    result.put("why", "it took too long");
    return result;
  }

  private void progress(int mine, Map<String, Object> now) {
    synchronized (rests) {
      if (!over(mine)) progressed = now;
    }
  }

  @SuppressWarnings("unchecked")
  private static Map<String, Object> progress(String status) {
    if (status == null || !status.startsWith("job:")) return null;
    try {
      Object parsed = MiniJson.parse(new String(Base64.decode(status.substring(4), Base64.DEFAULT),
          StandardCharsets.UTF_8));
      return parsed instanceof Map ? (Map<String, Object>) parsed : null;
    } catch (RuntimeException e) {
      return null;
    }
  }

  /** A press Jev calls final: where it is, so the question can name it and a yes can press it. */
  private void place(Map<String, Object> result, String button) {
    if (button.isEmpty() && LiveText.text(result, "why").startsWith("pressing Enter")) {
      result.put("key", "enter");
      result.put("button", "Enter");
      return;
    }
    PhoneSteps.Screen screen = screen(new String[]{""});
    PhoneSteps.Item item = button.isEmpty() || screen == null ? null : LiveText.named(screen, button);
    if (item == null) {
      result.put("status", "handed_back");
      return;
    }
    result.put("button", label(item));
    result.put("x", (item.box[0] + item.box[2]) / 2);
    result.put("y", (item.box[1] + item.box[3]) / 2);
  }

  private static String label(PhoneSteps.Item item) {
    return LiveText.clip(item.name.isEmpty() ? PhoneSteps.describe(item) : item.name, 60);
  }

  /** The press the person said yes to, only while that very button is still there. "done", or why not. */
  private String pressIt(Map<String, Object> press, int mine) {
    Map<String, Object> op = new LinkedHashMap<String, Object>();
    if ("enter".equals(LiveText.text(press, "key"))) {
      op.put("name", "enter");
      if (over(mine)) return PhoneControlSession.PAUSED_WHY;
      return said(PhoneJobRunner.single(sid, "key", op));
    }
    if (!(press.get("x") instanceof Number) || !(press.get("y") instanceof Number)) return "the button has no place";
    int x = ((Number) press.get("x")).intValue(), y = ((Number) press.get("y")).intValue();
    String wanted = LiveText.text(press, "label");
    boolean full = fullAccess(this);
    if (Boolean.TRUE.equals(press.get("touch"))) {
      if (!full) return "it needs full access";
      if (!LiveText.samePage(touchPage, page())) return "the page is another one now, so nothing was pressed";
      if (over(mine)) return PhoneControlSession.PAUSED_WHY;
      return said(PhoneJobRunner.press(sid, finger, x, y));
    }
    PhoneSteps.Screen screen = screen(new String[]{""});
    if (screen == null) return "the screen could not be read";
    for (PhoneSteps.Item item : screen.items) {
      if (!label(item).equals(wanted)) continue;
      if (x < item.box[0] || x > item.box[2] || y < item.box[1] || y > item.box[3]) continue;
      if (over(mine)) return PhoneControlSession.PAUSED_WHY;
      if (full) return said(PhoneJobRunner.press(sid, finger, x, y));
      op.put("x", x);
      op.put("y", y);
      if (over(mine)) return PhoneControlSession.PAUSED_WHY;
      return said(PhoneJobRunner.single(sid, "tap", op));
    }
    return "the button " + wanted + " is no longer there, so nothing was pressed";
  }

  private static final String NOT_THROUGH = "the press did not go through (";

  private static String said(String made) {
    return "done".equals(made) ? made : NOT_THROUGH + made + ")";
  }

  /** A real touch, made by the computer over its link to this phone, for what ignores the app's own press (PhoneJobRunner). */
  private final PhoneJobRunner.Finger finger = new PhoneJobRunner.Finger() {
    @Override
    public String make(String kind, int x1, int y1, int x2, int y2, int ms, String text) {
      final int calm = PhoneControlReceiver.pauses();
      if (resting) return "unsure";
      Map<String, Object> body = new LinkedHashMap<String, Object>();
      body.put("session", session);
      if (handsFree) handsFree(LiveModeService.this, body);
      body.put("full", true);
      body.put("kind", kind);
      body.put("x1", x1);
      body.put("y1", y1);
      body.put("x2", x2);
      body.put("y2", y2);
      body.put("ms", ms);
      if (text != null) body.put("text", text);
      try {
        String answer = client.postJson("api/v1/voice-live/finger", MiniJson.write(body), 10_000);
        Object made = answer == null ? null : ((Map<?, ?>) MiniJson.parse(answer)).get("made");
        if ("no-link".equals(made)) {
          if (resting || calm != PhoneControlReceiver.pauses()) return "unsure";
          String result = BackupTouch.make(LiveModeService.this, calm, kind, x1, y1, x2, y2, ms);
          Log.i(TAG, "live mode backup touch kind=" + kind + " result=" + result);
          return result;
        }
        // No answer at all: nobody is signed in, so nothing was sent.
        return made instanceof String ? (String) made : answer == null ? "no-link" : "unsure";
      } catch (Exception e) {
        Log.w(TAG, "live mode finger: " + e.getClass().getSimpleName() + " " + e.getMessage());
        return TouchBackupPolicy.fingerFailed(e); // "unsure": it may have landed, so it is not made again
      }
    }
  };

  /** Opens the app, on its own results when there are words to search for. "", or why not. */
  private String open(String pkg, String search) {
    ComponentName results = search.isEmpty() ? null : knownSearches.get(pkg);
    if (results != null && started(new Intent(Intent.ACTION_SEARCH).setComponent(results)
        .putExtra(SearchManager.QUERY, search))) {
      SystemClock.sleep(2500);
      return "";
    }
    Intent front = getPackageManager().getLaunchIntentForPackage(pkg);
    if (front == null || !started(front)) return "the app did not open";
    SystemClock.sleep(1500);
    return search.isEmpty() ? "" : "the app is open but did not take the search; use its search box";
  }

  private boolean started(Intent intent) {
    if (resting) return false;
    // A slow app leaves the old screen up: one read of it must not pass for the new one.
    PhoneScreenReader.unsettle();
    try {
      startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
      return true;
    } catch (RuntimeException e) {
      Log.w(TAG, "live mode could not open an app: " + e.getClass().getSimpleName());
      return false;
    }
  }

  // --- Seeing ---------------------------------------------------------------------------

  private static final class Look {
    String app = "";
    String text = "";
    /** Why there is no text: "password", "private", or "" when it could not be read. */
    String hidden = "";
    /** The phone wants a finger or a PIN here; else null. */
    LivePin gate;
    /** The same screen as a picture, with full access. shown: it was taken, or is left out on purpose. */
    PhoneJobRunner.Shot shot;
    boolean shown;
    /** Looked at for words just said, so its picture does not wait for them to be judged (1 Jan 2027). */
    boolean forWords;

    /** A page that asks for a PIN or a password is never in a picture. */
    Look withPicture(String sid) {
      if (!shown && gate == null) shot = PhoneJobRunner.see(sid, forWords);
      shown = true;
      return this;
    }
  }

  private Future<Look> lookSoon() {
    try {
      return eyes.submit(new Callable<Look>() {
        @Override
        public Look call() {
          Look now = look();
          now.forWords = true;
          return fullAccess(LiveModeService.this) ? now.withPicture(sid) : now;
        }
      });
    } catch (RejectedExecutionException e) {
      return null;
    }
  }

  private PhoneSteps.Screen screen(String[] front) {
    return screen(front, PhoneScreenReader.SETTLE_LIMIT_MS);
  }

  private PhoneSteps.Screen screen(String[] front, long most) {
    DictationAccessibilityService service = DictationAccessibilityService.INSTANCE;
    if (service == null || resting) return null;
    String xml = PhoneScreenReader.readForJob(service, PhoneControlReceiver.ourAreas(false),
        new ArrayList<AccessibilityNodeInfo>(), front, most);
    // What was in front when they paused is the person's own from then on.
    return xml == null || resting ? null : PhoneSteps.readScreen(xml);
  }

  private String page() {
    String[] front = {""};
    PhoneSteps.Screen screen = screen(front);
    return front[0] + "\n" + (screen == null ? "" : screen.outline);
  }

  /** The screen in front as text. Without full access a bank, a password app or a password field gives none. */
  private Look look() {
    return look(PhoneScreenReader.SETTLE_LIMIT_MS);
  }

  /** most: how long a page that keeps moving may take to rest. 0 takes it as it is. */
  private Look look(long most) {
    boolean full = fullAccess(this);
    Look seen = new Look();
    if (resting) {
      seen.shown = true;
      return seen;
    }
    // A locked phone's screen is not read, and nothing of it leaves the phone.
    if (handsFree && locked(this)) {
      seen.hidden = "private";
      seen.shown = true;
      return seen;
    }
    String[] front = {""};
    PhoneSteps.Screen screen = screen(front, most);
    if (resting) {
      seen.shown = true;
      return seen;
    }
    String label = knownLabels.get(front[0]);
    seen.app = label == null ? front[0] : label;
    seen.gate = LivePin.on(screen, front[0]);
    if (full && seen.gate == null) seen.gate = LivePin.unseen(screen, front[0], getPackageName());
    boolean shade = "com.android.systemui".equals(front[0]);
    boolean secret = !full && screen != null && LiveText.password(screen);
    boolean denied = full ? seen.gate != null && seen.gate.unseen : BubbleDenylist.isDenied(front[0]) && !shade;
    if (secret) seen.hidden = "password";
    else if (full ? denied : isPrivate(this, front[0])) seen.hidden = "private";
    if (screen == null || secret || denied) return seen;
    DisplayMetrics size = getResources().getDisplayMetrics();
    String text = floats(size) + LiveText.placed(screen, size.widthPixels, size.heightPixels);
    seen.text = text.length() > SCREEN_CHARS ? text.substring(0, SCREEN_CHARS) : text;
    return seen;
  }

  /** A line on the small window that lies over the app in front, with whose it is and where. */
  private static String floats(DisplayMetrics size) {
    android.view.accessibility.AccessibilityWindowInfo w = PhoneJobRunner.floating(DictationAccessibilityService.INSTANCE);
    if (w == null) return "";
    android.graphics.Rect r = new android.graphics.Rect();
    w.getBoundsInScreen(r);
    String label = knownLabels.get(PhoneJobRunner.appOf(w));
    return "A small " + (w.isInPictureInPictureMode() ? "video" : "window") + (label == null ? "" : " of " + label) + " floats over the screen, "
        + LiveText.place(new int[]{r.left, r.top, r.right, r.bottom}, size.widthPixels, size.heightPixels) + ". The step \"Close the floating window\" closes it.\n";
  }

  private Look ready(Future<Look> ready) {
    Look look = null;
    if (ready != null) {
      try {
        look = ready.get(working ? 400 : 3000, TimeUnit.MILLISECONDS);
      } catch (Exception e) {
        look = null;
      }
    }
    // While a job runs, "stop" must not wait for a look at the screen.
    if (look != null) return look;
    if (ready == null || !working) {
      // No look was taken ahead, as after talk that was not for the phone. Its picture is taken while sending, and a
      // wait there for the job's hold would keep these words, a "stop" too, back for as long as the hold lasts.
      Look now = look();
      now.forWords = true;
      return now;
    }
    Look none = new Look();
    none.shown = true;
    return none;
  }

  private Map<String, Object> seen(Look look) {
    Map<String, Object> body = new LinkedHashMap<String, Object>();
    body.put("front_app", look.app);
    body.put("screen", look.text);
    if (!look.hidden.isEmpty()) body.put("hidden", look.hidden);
    if (!fullAccess(this)) return body;
    body.put("full", true);
    PhoneJobRunner.Shot shot = look.withPicture(sid).shot;
    if (shot != null) {
      body.put("picture", Base64.encodeToString(shot.jpeg, Base64.NO_WRAP));
      body.put("picture_size", shot.size);
      perX = shot.perX;
      perY = shot.perY;
    }
    return body;
  }

  private void listApps() {
    PackageManager pm = getPackageManager();
    Map<String, ComponentName> searches = new LinkedHashMap<String, ComponentName>();
    for (ResolveInfo info : pm.queryIntentActivities(new Intent(Intent.ACTION_SEARCH), PackageManager.MATCH_DEFAULT_ONLY)) {
      ActivityInfo a = info.activityInfo;
      if (!a.exported || a.permission != null || searches.containsKey(a.packageName)) continue;
      searches.put(a.packageName, new ComponentName(a.packageName, a.name));
    }
    knownSearches = searches;
    Intent launcher = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
    List<Object> found = new ArrayList<Object>();
    Map<String, String> names = new LinkedHashMap<String, String>();
    Set<String> had = new HashSet<String>();
    for (ResolveInfo info : pm.queryIntentActivities(launcher, 0)) {
      String pkg = info.activityInfo.packageName;
      CharSequence label = info.loadLabel(pm);
      if (label == null || !had.add(pkg)) continue;
      names.put(pkg, label.toString());
      if (found.size() >= MOST_APPS) continue;
      Map<String, Object> app = new LinkedHashMap<String, Object>();
      app.put("label", label.toString());
      app.put("package", pkg);
      if (searches.containsKey(pkg)) app.put("search", true);
      found.add(app);
    }
    knownLabels = names;
    knownApps = found;
  }
}
