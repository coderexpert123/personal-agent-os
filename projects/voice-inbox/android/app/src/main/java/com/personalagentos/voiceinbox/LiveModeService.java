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
 * Named classes, not lambdas: build.ps1 compiles against android.jar alone.
 */
public class LiveModeService extends Service {

  private static final String TAG = "VoiceInbox";
  static final String ACTION_TOGGLE = "com.personalagentos.voiceinbox.action.LIVE_MODE";
  static final String ACTION_STOP = "com.personalagentos.voiceinbox.action.LIVE_MODE_STOP";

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

  private final Handler main = new Handler(Looper.getMainLooper());
  private final ExecutorService send = Executors.newSingleThreadExecutor();
  /** More than one thread: a job that lost its turn may still be waiting for an answer. */
  private final ExecutorService work = Executors.newCachedThreadPool();
  private final ExecutorService eyes = Executors.newSingleThreadExecutor();
  private final AtomicInteger waiting = new AtomicInteger();

  private DictationApiClient client;
  private AudioManager audio;
  private ToneGenerator tone;
  private BroadcastReceiver screenOff;

  private final String session = "live-" + UUID.randomUUID().toString().substring(0, 13);
  /** The phone-control session: a new one after "stop", which ends the old one's job. */
  private volatile String sid;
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
  /** The microphone's setting and how loud the last piece was, for the server's log. */
  private volatile String heardAs = "";
  private volatile long beepUntil;
  private volatile long usefulAt;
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
  private String with = "";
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

  private final LiveWords words = new LiveWords();
  private LiveCaption caption;
  private volatile String lastSaid = "";
  private final LiveTurn turn = new LiveTurn();
  /** What the person says about a running job may take them this long to finish. */
  private static final long HEAR_OUT_MS = 15_000;

  // --- Switching on and off ---------------------------------------------------------

  /** On when it is off, off when it is on: the app icon's shortcut, the notification and the bubble. */
  static void toggle(Context context) {
    final LiveModeService live = running;
    if (live != null) {
      live.finishSoon("");
      return;
    }
    Intent start = new Intent(context, LiveModeService.class).setAction(ACTION_TOGGLE);
    try {
      context.startForegroundService(start);
    } catch (RuntimeException e) {
      Log.w(TAG, "live mode start failed: " + e.getClass().getSimpleName());
      Toast.makeText(context, R.string.live_mode_failed, Toast.LENGTH_LONG).show();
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

  /** For a check over adb, where nobody speaks (PhoneControlReceiver, adb shell only). */
  static String overAdb(Context context, String op, String text) {
    if ("live-full".equals(op)) {
      if ("on".equals(text) || "off".equals(text)) setFullAccess(context, "on".equals(text));
      return fullAccess(context) ? "on" : "off";
    }
    final LiveModeService live = running;
    if ("live-start".equals(op)) {
      if (live == null) toggle(context);
      return "ok";
    }
    if (live == null) return "off";
    if ("live-end".equals(op)) {
      live.finishSoon("");
      return "ok";
    }
    if ("live-status".equals(op)) {
      return (live.working ? "working" : live.asking ? "asking" : "listening") + " | "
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

  private void foreground() {
    Intent stop = new Intent(this, LiveModeService.class).setAction(ACTION_STOP);
    Notification note = new Notification.Builder(this, CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_notify)
        .setContentTitle(getString(R.string.live_mode_label))
        .setContentText(getString(R.string.live_mode_notification))
        .setOngoing(true)
        .addAction(new Notification.Action.Builder(null, getString(R.string.live_mode_off),
            PendingIntent.getService(this, 0, stop, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE))
            .build())
        .build();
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
      finish("");
    } else if (!on) {
      begin();
    }
    return START_NOT_STICKY;
  }

  private boolean inCall() {
    int mode = audio == null ? AudioManager.MODE_NORMAL : audio.getMode();
    return mode == AudioManager.MODE_IN_CALL || mode == AudioManager.MODE_IN_COMMUNICATION;
  }

  private void begin() {
    String problem = null;
    audio = getSystemService(AudioManager.class);
    client = new DictationApiClient(this);
    client.keepOpen();
    with = client.openLabel();
    KeyguardManager keyguard = getSystemService(KeyguardManager.class);
    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
      problem = getString(R.string.dictation_need_mic_permission);
    } else if (DictationAccessibilityService.INSTANCE == null) {
      problem = getString(R.string.live_mode_need_service);
    } else if (inCall()) {
      problem = getString(R.string.live_mode_call);
    } else if (keyguard != null && keyguard.isKeyguardLocked()) {
      problem = getString(R.string.live_mode_locked);
    } else {
      sid = session + "-" + (++sids);
      if ("busy".equals(PhoneControlReceiver.live("start", sid))) problem = getString(R.string.live_mode_busy);
    }
    if (problem != null) {
      Toast.makeText(this, problem, Toast.LENGTH_LONG).show();
      stopSelf();
      return;
    }
    on = true;
    running = this;
    usefulAt = SystemClock.elapsedRealtime();
    screenOff = new BroadcastReceiver() {
      @Override
      public void onReceive(Context context, Intent intent) {
        finish("");
      }
    };
    registerReceiver(screenOff, new IntentFilter(Intent.ACTION_SCREEN_OFF));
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
    show("Listening" + (with.isEmpty() ? "" : ", with your " + with + " assistant"));
    main.postDelayed(TICK, TICK_MS);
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
    if (sid != null) PhoneControlReceiver.live("end", sid);
    if (caption != null) caption.remove();
    caption = null;
    getSystemService(CameraManager.class).unregisterAvailabilityCallback(cameras);
    inUse.clear();
    if (screenOff != null) {
      unregisterReceiver(screenOff);
      screenOff = null;
    }
    if (tone != null) tone.release();
    tone = null;
    forget();
    synchronized (PROVEN) {
      for (Iterator<String> doors = PROVEN.keySet().iterator(); doors.hasNext(); ) if (doors.next().startsWith("upi ")) doors.remove();
    }
    if (was) {
      Toast.makeText(this, why.isEmpty() ? getString(R.string.live_mode_is_off) : why, Toast.LENGTH_LONG).show();
    }
    send.shutdownNow();
    work.shutdownNow();
    eyes.shutdownNow();
    stopForeground(true);
    stopSelf();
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
      long now = SystemClock.elapsedRealtime();
      boolean mid = hearing || waiting.get() > 0 || turn.open();
      if (asking && !mid && now - askedAt > QUESTION_MS) {
        String kind = LiveText.text(pending, "kind");
        answered();
        if ("press".equals(kind)) show("Left it. Nothing was pressed.");
        else if ("hand".equals(kind)) show("Left it. Your assistant did not get it.");
        else if ("open".equals(kind)) show("It is in your inbox.");
      }
      if (!PhoneControlSession.ACTIVE.equals(PhoneControlReceiver.live("beat", sid))) {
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
      long quiet = now - usefulAt, most = away || awayOther ? AWAY_MS : IDLE_MS;
      if (!working && !thinks && quiet > (mid ? most + LAST_WORDS_MS : most)) {
        finish(getString(R.string.live_mode_idle));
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
              if ("ask".equals(LiveText.text(reply, "route"))) news = reply;
            }
            if (awayOther && news == null) {
              reply = toOther("news", new LinkedHashMap<String, Object>());
              awayOther = reply != null && left(reply);
              if (reply != null && "ask".equals(LiveText.text(reply, "route"))) {
                // The server of this talk knows nothing of it, and "take me there" is for the other profile.
                tell(LiveText.text(reply, "show"));
                Map<String, Object> open = LiveText.map(reply, "pending");
                if (open != null) open.put("other", true);
                news = reply;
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

  /** The other profile's server; it is told by which name the phone knows it. null when that one is signed out. */
  @SuppressWarnings("unchecked")
  private Map<String, Object> toOther(String path, Map<String, Object> body) throws Exception {
    body.put("session", session);
    body.put("named", client.otherLabel());
    String answer = client.postOther("api/v1/voice-live/" + path, MiniJson.write(body), 30_000);
    Object parsed = answer == null ? null : MiniJson.parse(answer);
    return parsed instanceof Map ? (Map<String, Object>) parsed : null;
  }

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
        if (!on) return;
        long now = SystemClock.elapsedRealtime();
        if (question) words.ask(line);
        else words.say(line, now);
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
    if (tone == null) return;
    beepUntil = SystemClock.elapsedRealtime() + BEEP_HEARD_MS;
    tone.startTone(kind, ms);
  }

  /** Dots while it works on something and has no line to show. Any thread. */
  private void dots() {
    main.post(new Runnable() {
      @Override
      public void run() {
        if (!on) return;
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
    try {
      while (reply != null && "thinking".equals(LiveText.text(reply, "route")) && !dropped.call()) {
        usefulAt = SystemClock.elapsedRealtime();
        if (usefulAt > ask && !asking && !hearing) {
          ask = usefulAt + SLOWER_MS;
          Map<String, Object> wait = new LinkedHashMap<String, Object>();
          wait.put("kind", "wait");
          wait.put("say", SLOW);
          pending = wait;
          askedAt = usefulAt;
          asking = true;
          put(SLOW, true);
        }
        Map<String, Object> body = new LinkedHashMap<String, Object>();
        if (ticket.isEmpty()) body.put("seq", seq);
        else body.put("ticket", ticket);
        body.put("had", had);
        try {
          reply = post("answer", body);
          lost = 0;
        } catch (java.io.IOException e) {
          // The answer is kept there, so a lost connection is tried again.
          if (++lost > 5) throw e;
          SystemClock.sleep(1_000L * lost);
          continue;
        }
        String line = LiveText.text(reply, "show");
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
    if (caption == null || caption.host != service) caption = LiveCaption.over(service);
    if (caption == null) return;
    long now = SystemClock.elapsedRealtime();
    caption.show(words.at(now));
    long wait = words.changesIn(now);
    if (wait > 0) main.postDelayed(DRAW, wait);
  }

  // --- Listening ----------------------------------------------------------------------

  private void listen() {
    AudioRecord mic = null;
    LiveNoise noise = new LiveNoise(SystemClock.elapsedRealtime());
    try {
      mic = LiveMic.open();
      mic.startRecording();
      LiveVad vad = new LiveVad();
      Future<Look> look = null;
      boolean media = false;
      String player = "";
      while (on) {
        short[] frame = LiveMic.frame(mic);
        noise.frame(frame, vad.room());
        Map<String, Object> due = turn.due(hearing, SystemClock.elapsedRealtime());
        if (due != null) heard(due);
        // One command mostly follows another, so the sound stays low for a moment after the last word.
        if (!vad.speaking() && SystemClock.elapsedRealtime() > loudAgainAt) loudAgain();
        // A dictation into a text field is not an instruction.
        if (DictationService.captureInFlight) {
          if (vad.speaking()) vad.reset();
          hearing = false;
          continue;
        }
        // Its own beep starts nothing; a sentence the person is in the middle of goes on.
        if (!vad.speaking() && SystemClock.elapsedRealtime() < beepUntil) continue;
        boolean was = vad.speaking();
        short[] piece = vad.feed(frame);
        if (!was && vad.speaking()) {
          media = audio != null && audio.isMusicActive();
          player = player(media);
          if (media) hush();
          look = lookSoon();
          hearing = true;
        } else if (was && !vad.speaking()) {
          if (piece != null && !othersRecord()) {
            // A sign at once that something was heard; the words follow with the answer.
            if (!media && !asking && wants.isEmpty()) show("\u2026");
            heardAs = "call level=" + Math.round(vad.spoken()) + " room=" + Math.round(vad.room());
            hear(LiveVad.wav(piece), null, media, player, look, false);
            noise.piece(SystemClock.elapsedRealtime());
          }
          loudAgainAt = SystemClock.elapsedRealtime() + HUSHED_MS;
          hearing = false;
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
      if (mic != null) mic.release();
      loudAgain();
      tellNoise(noise);
    }
  }

  /** After the session, on the listening thread: how loud it was, and its last 30 s of sound when it heard nothing. */
  private void tellNoise(LiveNoise noise) {
    Map<String, Object> body = noise.report();
    short[] sound = noise.unheard();
    if (sound != null) body.put("audio", Base64.encodeToString(LiveVad.wav(sound), Base64.NO_WRAP));
    body.put("session", session);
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
          if (!on) return;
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
    try {
      work.execute(new Runnable() {
        @Override
        public void run() {
          Object m = reply.get("move");
          Map<?, ?> move = m instanceof Map ? (Map<?, ?>) m : null;
          Object inner = move == null ? null : move.get(key);
          Map<?, ?> it = inner instanceof Map ? (Map<?, ?>) inner : null;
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
          String made = LiveMedia.seek(LiveModeService.this, (long) num(it, "to", -1), (long) num(it, "by", 0), num(it, "share", -1));
          Log.i(TAG, "live mode seek: " + made);
          if (!on) return;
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

  /** One piece of speech goes to the server. Nothing is dropped: the third of three quick ones was (18 Dec 2026). */
  private void hear(final byte[] wav, final String said, final boolean media, final String player, final Future<Look> look,
      final boolean agreed) {
    final String mic = wav == null ? "" : heardAs;
    final int[] piece = turn.heard(SystemClock.elapsedRealtime());
    // Words over a running job hold its next move until they are judged: a correction must land before it presses again.
    if (working && wav != null) PhoneJobRunner.holdFor(JUDGE_HOLD_MS);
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
            if (!mic.isEmpty()) body.put("mic", mic);
            if (agreed) body.put("agreed", true);
            body.put("seq", piece[0]);
            body.put("since", piece[1]);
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
          if (on && reply != null && "thinking".equals(LiveText.text(reply, "route"))) {
            // They answered, so the question goes now and not when the model is done: "Which one?" was still there long after one was
            // chosen (19 Dec 2026). A press that waits for a yes keeps its question until the answer is sorted.
            if (!LiveText.text(reply, "show").isEmpty() && asking && pending == null) answered();
            show(LiveText.text(reply, "show"));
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

  /** Opens the server's line to the speech service, or the first sentence waits a second or more for it. */
  private void getReady() {
    Map<String, Object> body = new LinkedHashMap<String, Object>();
    body.put("session", session);
    body.put("full", fullAccess(this));
    try {
      Object answer = MiniJson.parse(String.valueOf(client.postJson("api/v1/voice-live/ready", MiniJson.write(body), 10_000)));
      if (answer instanceof Map && left((Map<?, ?>) answer)) away = true;
    } catch (Exception e) {
      Log.w(TAG, "live mode ready: " + e.getClass().getSimpleName() + " " + e.getMessage());
    }
  }

  @SuppressWarnings("unchecked")
  private Map<String, Object> post(String path, Map<String, Object> body) throws Exception {
    body.put("session", session);
    boolean asks = "utterance".equals(path) || "step".equals(path);
    Future<?> names = asks ? listing : null;
    if (knownApps.isEmpty() && names != null) {
      try {
        names.get(6, TimeUnit.SECONDS);
      } catch (Exception e) {
        Log.w(TAG, "live mode goes on without the app names: " + e.getClass().getSimpleName());
      }
    }
    if (asks) {
      body.put("apps", knownApps);
      if (!client.otherLabel().isEmpty()) {
        Map<String, Object> two = new LinkedHashMap<String, Object>();
        two.put("open", with);
        two.put("other", client.otherLabel());
        body.put("assistants", two);
      }
    }
    String answer = client.postJson("api/v1/voice-live/" + path, MiniJson.write(body), 60_000);
    if (answer == null) return null;
    Object parsed = MiniJson.parse(answer);
    if (!(parsed instanceof Map)) throw new IllegalStateException("bad answer");
    return (Map<String, Object>) parsed;
  }

  // --- What the server answered --------------------------------------------------------

  private void heard(Map<String, Object> reply) {
    keep(reply);
    String route = LiveText.text(reply, "route");
    // Not a change to the running job: it goes on. A correction or a stop ends it from runJob instead.
    if (!"adjust".equals(route) && !"stop_job".equals(route) && !"cancelled".equals(route)) PhoneJobRunner.release();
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
    if (!"open_app".equals(route) && !"job".equals(route) && !"press".equals(route)) {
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
    show(LiveText.text(reply, "show"));
    Intent there = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
        .putExtra(MainActivity.EXTRA_CONVERSATION_ID, LiveText.text(reply, "conversation"));
    if (Boolean.TRUE.equals(reply.get("other"))) there.putExtra(ProfileStore.EXTRA_PROFILE_ID, client.otherKey());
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
    usefulAt = SystemClock.elapsedRealtime();
    if (offAfter && "done".equals(LiveText.text(reply, "route")) && !LiveText.asks(reply)) {
      finishSoon(LiveText.clip(LiveText.text(reply, "show"), LiveText.MOST));
      return;
    }
    if ("give".equals(LiveText.text(reply, "route"))) {
      giveOther(reply);
      return;
    }
    boolean asks = LiveText.asks(reply);
    if (asks) {
      pending = LiveText.map(reply, "pending");
      askedAt = usefulAt;
      asking = true;
    }
    put(LiveText.clip(LiveText.text(reply, "show"), asks ? LiveText.ASKS : LiveText.MOST), asks);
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

  /** Main thread. The job of the old session id finds its session gone and stops before its next press. */
  private void newSession() {
    sid = session + "-" + (++sids);
    PhoneControlReceiver.live("start", sid);
  }

  /** Said to be done instead of what runs: the running one ends and this one starts. */
  private void takeOver(final Map<String, Object> reply) {
    round++;
    main.post(new Runnable() {
      @Override
      public void run() {
        if (!on) return;
        newSession();
        startWork(reply);
      }
    });
  }

  // --- Doing it ------------------------------------------------------------------------

  private void startWork(final Map<String, Object> first) {
    final int mine = ++round;
    working = true;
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
          if (!on || mine != round) return;
          working = false;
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
      String heard = LiveText.text(reply, "heard");
      String note = LiveText.text(reply, "show");
      Map<String, Object> mission = LiveText.map(reply, "mission");
      Map<String, Object> job = LiveText.map(reply, "job");
      Map<String, Object> press = LiveText.map(reply, "press");
      String launch = LiveText.text(reply, "launch");
      show(LiveText.clip(note, LiveText.MOST));
      Map<String, Object> result = new LinkedHashMap<String, Object>();
      result.put("status", "opened");
      String unopened = launch.isEmpty() ? "" : open(launch, LiveText.text(reply, "search"));
      if (!unopened.isEmpty()) {
        result.put("status", "handed_back");
        result.put("why", unopened);
      } else if (press != null) {
        String made = pressIt(press);
        result.put("status", "done".equals(made) ? "done" : "handed_back");
        if (!"done".equals(made)) result.put("why", made);
      }
      if (over(mine)) return null;
      if (job != null && !"handed_back".equals(result.get("status"))) result = runJob(job, mine, stopsAtPin);
      Look look = null;
      String stuck = "";
      if (job != null || press != null || mission != null || fullAccess(this)) {
        // A touch at a place has waited already, and the bar of a video hides again after 3 s.
        look = look(LiveText.atPlace(result) ? 0 : PhoneScreenReader.SETTLE_LIMIT_MS);
        for (int i = 0; i < PIN_ROUNDS && !over(mine) && (look.gate != null || LivePin.WHY.equals(result.get("why"))); i++) {
          if (look.gate != null) stuck = through(look.gate, mine);
          if (!stuck.isEmpty()) break;
          // The steps after the PIN are known already.
          if (LivePin.WHY.equals(result.get("why"))) {
            job = LiveText.rest(job, LiveText.list(result, "done").size());
            result = runJob(job, mine, true);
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
      if (over(mine)) return null;
      if (mission == null && more.isEmpty() && ("done".equals(status) || "opened".equals(status))) {
        Map<String, Object> done = new LinkedHashMap<String, Object>();
        done.put("route", "done");
        done.put("heard", heard);
        String after = LiveText.text(reply, "after");
        done.put("show", after.isEmpty() ? "Done." : after);
        return done;
      }
      Map<String, Object> body = seen(look == null || !more.isEmpty() ? look() : look);
      if (NOBODY.equals(stuck)) body.put("asks_pin", look.gate == null ? "pin" : look.gate.kind);
      body.putAll(result);
      body.put("heard", heard);
      if (job != null) body.put("job", job);
      if (mission != null) body.put("mission", mission);
      if (!more.isEmpty()) body.put("steer", more);
      reply = nextStep(body, mine);
      // Decided without what was said meanwhile: asked again with it, instead of doing the wrong thing first.
      for (int i = 0; !over(mine) && wasAdded() && (i < 2 && moves(reply) || "thinking".equals(LiveText.text(reply, "route"))); i++) {
        more.addAll(takeAdded());
        more.addAll(restOfIt(mine));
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
            Log.i(TAG, "live mode PIN: " + made);
            if ("done".equals(made) && !"code".equals(gate.kind)) PROVEN.put(spot, secret);
            else PROVEN.remove(spot);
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
            }
          }
        }
        SystemClock.sleep(200);
        gate = look().gate;
      }
      return "stopped";
    } finally {
      wants = "";
      if (!door.isEmpty()) answered();
    }
  }

  /** Words about the running request stopped it: the person is heard out before the next move is decided. */
  private List<String> restOfIt(int mine) {
    long until = SystemClock.elapsedRealtime() + HEAR_OUT_MS;
    while (!over(mine) && (hearing || turn.open()) && SystemClock.elapsedRealtime() < until) SystemClock.sleep(50);
    return takeAdded();
  }

  /** The answer is something to do on the phone. */
  private static boolean moves(Map<String, Object> reply) {
    String route = LiveText.text(reply, "route");
    return "open_app".equals(route) || "job".equals(route) || "press".equals(route);
  }

  private boolean wasAdded() {
    synchronized (added) {
      return !added.isEmpty();
    }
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
    // A new job carries what was said already; nothing it holds back is left for it.
    PhoneJobRunner.release();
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
    List<String> steps = LiveText.list(job, "steps");
    String named = "";
    long until = SystemClock.elapsedRealtime() + JOB_LIMIT_MS;
    while (!over(mine) && SystemClock.elapsedRealtime() < until) {
      SystemClock.sleep(250);
      Map<String, Object> now = over(mine) ? null : progress(PhoneJobRunner.status(mySid));
      if (now == null) continue;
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
        return result;
      }
      result.put("status", LiveText.text(now, "status"));
      result.put("why", LiveText.text(now, "why"));
      result.put("done", done);
      result.put("did", LiveText.list(now, "did"));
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
  private String pressIt(Map<String, Object> press) {
    Map<String, Object> op = new LinkedHashMap<String, Object>();
    if ("enter".equals(LiveText.text(press, "key"))) {
      op.put("name", "enter");
      return said(PhoneJobRunner.single(sid, "key", op));
    }
    if (!(press.get("x") instanceof Number) || !(press.get("y") instanceof Number)) return "the button has no place";
    int x = ((Number) press.get("x")).intValue(), y = ((Number) press.get("y")).intValue();
    String wanted = LiveText.text(press, "label");
    boolean full = fullAccess(this);
    if (Boolean.TRUE.equals(press.get("touch"))) {
      if (!full) return "it needs full access";
      if (!LiveText.samePage(touchPage, page())) return "the page is another one now, so nothing was pressed";
      return said(PhoneJobRunner.press(sid, finger, x, y));
    }
    PhoneSteps.Screen screen = screen(new String[]{""});
    if (screen == null) return "the screen could not be read";
    for (PhoneSteps.Item item : screen.items) {
      if (!label(item).equals(wanted)) continue;
      if (x < item.box[0] || x > item.box[2] || y < item.box[1] || y > item.box[3]) continue;
      if (full) return said(PhoneJobRunner.press(sid, finger, x, y));
      op.put("x", x);
      op.put("y", y);
      return said(PhoneJobRunner.single(sid, "tap", op));
    }
    return "the button " + wanted + " is no longer there, so nothing was pressed";
  }

  private static String said(String made) {
    return "done".equals(made) ? made : "the press did not go through (" + made + ")";
  }

  /** A real touch, made by the computer over its link to this phone, for what ignores the app's own press (PhoneJobRunner). */
  private final PhoneJobRunner.Finger finger = new PhoneJobRunner.Finger() {
    @Override
    public String make(String kind, int x1, int y1, int x2, int y2, int ms, String text) {
      Map<String, Object> body = new LinkedHashMap<String, Object>();
      body.put("session", session);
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
          String result = BackupTouch.make(LiveModeService.this, kind, x1, y1, x2, y2, ms);
          Log.i(TAG, "live mode backup touch kind=" + kind + " result=" + result);
          return result;
        }
        return made instanceof String ? (String) made : "no-link";
      } catch (java.net.SocketTimeoutException e) {
        return "unsure"; // it may have landed, so it is not made again
      } catch (Exception e) {
        Log.w(TAG, "live mode finger: " + e.getClass().getSimpleName() + " " + e.getMessage());
        return "no-link";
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

    /** A page that asks for a PIN or a password is never in a picture. */
    Look withPicture(String sid) {
      if (!shown && gate == null) shot = PhoneJobRunner.see(sid);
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
    if (service == null) return null;
    String xml = PhoneScreenReader.readForJob(service, PhoneControlReceiver.bannerArea(),
        new ArrayList<AccessibilityNodeInfo>(), front, most);
    return xml == null ? null : PhoneSteps.readScreen(xml);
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
    String[] front = {""};
    PhoneSteps.Screen screen = screen(front, most);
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
    if (look != null || ready == null || !working) return look != null ? look : look();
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
