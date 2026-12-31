package com.personalagentos.voiceinbox;

import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;
import android.util.Log;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Set;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Phone steps that come over the app's own link to the assistant, the backup
 * for adb (operator, 18 Dec 2026: "like it is for the voice inbox app itself").
 * scripts/phone_control.py uses adb while it reaches the phone; when it does not
 * (the debugging port closes on every phone restart), it queues each step on
 * the assistant's server, and this class takes them with GET /api/v1/phone/next
 * over whichever path the profile already uses (direct, or the Cloudflare
 * gateway), runs them, and posts the answer to /api/v1/phone/result.
 *
 * What the app can do itself: the banner (start, beat, end), reading the screen
 * as text or as a picture, a whole job of steps (PhoneJobRunner), opening an app
 * or a web address, one press, text, key or scroll on the item at a spot
 * (PhoneJobRunner.single, 18 Dec 2026: "make the backup link good enough"), and
 * the phone's live mode (live-start, live-say, live-status, live-end: starting
 * it, telling it the operator's words, its state, and turning it off, which
 * works even when the phone is locked or the banner is gone). Full access
 * ("live-full") stays on adb only. A real finger gesture still needs adb. The
 * same banner, Stop button and session rules apply as over adb.
 *
 * Only a profile the person allowed (the profile screen; seeded once with the
 * one in use) gets anything, and while full access is off no step reads or
 * touches a private app.
 */
final class PhoneRemote {

  private static final String TAG = "VoiceInbox";
  private static final Handler MAIN = new Handler(Looper.getMainLooper());
  /** The assistants whose steps are being fetched now: one at work must not keep another out of the line. */
  private static final Set<String> BUSY = Collections.synchronizedSet(new HashSet<String>());
  /** After a step, keep asking for the next one this long: steps come back to back. */
  private static final long LINGER_MS = 30_000;
  private static final long LINGER_EVERY_MS = 700;
  private static final long JOB_LIMIT_MS = PhoneSteps.MAX_MS + 30_000;

  private PhoneRemote() {}

  // --- The wireless-debugging port, for the direct link ------------------------
  // Android turns Wireless debugging back on by itself on any Wi-Fi, but on a new
  // random port after every restart or network change, and the computer can
  // only find that port on the same network. The app looks it up (at most once
  // a minute) and tells its server, so the computer reconnects over Tailscale
  // from anywhere (operator, 18 Dec 2026: "resilient to change in wifi").
  private static final long PORT_LOOK_EVERY_MS = 60_000;
  private static final AtomicBoolean PORT_BUSY = new AtomicBoolean(false);
  private static volatile long portLookedAt = 0;
  private static volatile String portSent = "";
  /** The last port that answered as adb, and when the whole range was last tried. */
  private static volatile int portKnown = -1;
  private static volatile long portsTriedAt = 0;
  private static final long PORTS_TRY_EVERY_MS = 5 * 60_000;

  static void reportAdbPort(final Context context, final String origin, final String token) {
    long now = SystemClock.elapsedRealtime();
    if (portLookedAt != 0 && now - portLookedAt < PORT_LOOK_EVERY_MS) return;
    if (!PORT_BUSY.compareAndSet(false, true)) return;
    portLookedAt = now;
    final Context app = context.getApplicationContext();
    new Thread("adb-port") {
      @Override
      public void run() {
        try {
          int port = findAdbPort(app);
          String key = origin + "#" + port;
          if (port <= 0 || key.equals(portSent)) return;
          Map<String, Object> body = new LinkedHashMap<String, Object>();
          body.put("port", port);
          if (http("POST", origin + "/api/v1/phone/adb-port", token, MiniJson.write(body)) != null) portSent = key;
        } catch (IOException | RuntimeException e) {
          Log.w(TAG, "adb port report: " + e.getClass().getSimpleName());
        } finally {
          PORT_BUSY.set(false);
        }
      }
    }.start();
  }

  /**
   * The port Wireless debugging listens on now, or -1. After the restart of 18 Dec 2026
   * Wireless debugging was on, but Android did not announce it on the network, so the
   * lookup stayed silent and the computer never learned the port. So the port known from
   * before is asked first, then the network, then every port a service can be given, on
   * the phone itself (only on Wi-Fi, where Wireless debugging can run).
   */
  static int findAdbPort(Context context) {
    if (PhonePorts.speaksAdb(portKnown)) return portKnown;
    int port = announcedPort(context);
    if (port <= 0 && onWifi(context)) {
      long now = SystemClock.elapsedRealtime();
      if (portsTriedAt == 0 || now - portsTriedAt >= PORTS_TRY_EVERY_MS) {
        portsTriedAt = now;
        port = PhonePorts.find();
        Log.i(TAG, "adb port tried by hand: " + (port > 0 ? "found" : "none"));
      }
    }
    portKnown = port;
    return port;
  }

  private static boolean onWifi(Context context) {
    try {
      ConnectivityManager cm = context.getSystemService(ConnectivityManager.class);
      for (Network network : cm.getAllNetworks()) {
        NetworkCapabilities can = cm.getNetworkCapabilities(network);
        if (can != null && can.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
            && !can.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return true;
      }
    } catch (RuntimeException e) {
      Log.w(TAG, "wifi check: " + e.getClass().getSimpleName());
    }
    return false;
  }

  /** The port Android itself names, by property or on the network, or -1. */
  private static int announcedPort(Context context) {
    try {
      Class<?> props = Class.forName("android.os.SystemProperties");
      String value = (String) props.getMethod("get", String.class).invoke(null, "service.adb.tls.port");
      int port = Integer.parseInt(value == null ? "" : value.trim());
      if (port > 0) return port;
    } catch (Exception e) {
      // not readable by apps on this phone: look it up on the network instead
    }
    final NsdManager nsd = (NsdManager) context.getSystemService(Context.NSD_SERVICE);
    if (nsd == null) return -1;
    final Set<String> mine = new HashSet<String>();
    try {
      for (NetworkInterface face : Collections.list(NetworkInterface.getNetworkInterfaces())) {
        for (InetAddress address : Collections.list(face.getInetAddresses())) mine.add(address.getHostAddress());
      }
    } catch (Exception e) {
      return -1;
    }
    final int[] port = {-1};
    final CountDownLatch found = new CountDownLatch(1);
    final AtomicBoolean resolving = new AtomicBoolean(false);
    NsdManager.DiscoveryListener listener = new NsdManager.DiscoveryListener() {
      @Override public void onStartDiscoveryFailed(String type, int code) { found.countDown(); }
      @Override public void onStopDiscoveryFailed(String type, int code) {}
      @Override public void onDiscoveryStarted(String type) {}
      @Override public void onDiscoveryStopped(String type) {}
      @Override public void onServiceLost(NsdServiceInfo info) {}
      @Override
      @SuppressWarnings("deprecation")
      public void onServiceFound(NsdServiceInfo info) {
        if (!resolving.compareAndSet(false, true)) return;
        nsd.resolveService(info, new NsdManager.ResolveListener() {
          @Override public void onResolveFailed(NsdServiceInfo i, int code) { resolving.set(false); }
          @Override
          public void onServiceResolved(NsdServiceInfo i) {
            InetAddress host = i.getHost();
            if (host != null && mine.contains(host.getHostAddress())) {
              port[0] = i.getPort();
              found.countDown();
            }
            resolving.set(false);
          }
        });
      }
    };
    try {
      nsd.discoverServices("_adb-tls-connect._tcp", NsdManager.PROTOCOL_DNS_SD, listener);
      found.await(5, TimeUnit.SECONDS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    } catch (RuntimeException e) {
      return -1;
    } finally {
      try {
        nsd.stopServiceDiscovery(listener);
      } catch (RuntimeException e) {
        // never started
      }
    }
    return port[0];
  }

  // --- Which assistants may control this phone ---------------------------------------
  private static final String ALLOW_PREFS = "phone-control";
  private static final String ALLOWED = "allowed";

  /** The allowed profile keys; written the first time a profile is in use. */
  static synchronized Set<String> allowedProfiles(Context context) {
    SharedPreferences own = context.getSharedPreferences(ALLOW_PREFS, Context.MODE_PRIVATE);
    Set<String> stored = own.getStringSet(ALLOWED, null);
    String current = "";
    if (stored == null) {
      Map<String, ?> all = context.getSharedPreferences(ProfileStore.PREFS, Context.MODE_PRIVATE).getAll();
      current = ProfileStore.currentKey(all, ProfileStore.decode(all));
    }
    Set<String> allowed = PhoneLinkPolicy.seed(stored, current);
    if (allowed == null) return new HashSet<String>();
    if (stored == null) own.edit().putStringSet(ALLOWED, allowed).apply();
    return allowed;
  }

  /** A family build starts with nobody allowed, so the full version put over it finds phone control off. */
  static synchronized void allowNoneUnlessSet(Context context) {
    SharedPreferences own = context.getSharedPreferences(ALLOW_PREFS, Context.MODE_PRIVATE);
    if (!own.contains(ALLOWED)) own.edit().putStringSet(ALLOWED, new HashSet<String>()).apply();
  }

  static boolean allowed(Context context, String profileKey) {
    return allowedProfiles(context).contains(profileKey);
  }

  /** A sign-in can change a profile's key (MainActivity.persistProfiles): the permission goes with it. */
  static synchronized void carryAllowed(Context context, List<Profile> before, List<Profile> after) {
    SharedPreferences own = context.getSharedPreferences(ALLOW_PREFS, Context.MODE_PRIVATE);
    Set<String> stored = own.getStringSet(ALLOWED, null);
    if (stored == null) return;
    Set<String> carried = PhoneLinkPolicy.carry(stored, before, after);
    if (!carried.equals(stored)) own.edit().putStringSet(ALLOWED, carried).apply();
  }

  static synchronized void allow(Context context, String profileKey, boolean on) {
    Set<String> next = allowedProfiles(context);
    if (on) next.add(profileKey);
    else next.remove(profileKey);
    context.getSharedPreferences(ALLOW_PREFS, Context.MODE_PRIVATE).edit().putStringSet(ALLOWED, next).apply();
  }

  /** The assistant a step came from. */
  static final class Server {
    final String origin, token, profileKey;

    Server(String origin, String token, String profileKey) {
      this.origin = origin;
      this.token = token;
      this.profileKey = profileKey;
    }
  }

  // --- The job's running summary, written by the assistant's server ------------------
  /** Every assistant this phone is signed in to, as last polled, by profile key. */
  private static final Map<String, Server> SERVERS =
      Collections.synchronizedMap(new LinkedHashMap<String, Server>());

  /**
   * Asks the assistant that started the job for its running summary (operator, 18 Dec
   * 2026: the phone sends the action lines, the server asks a small model), and no
   * other. A job started over adb does not say whose it is (from is null): the profiles
   * allowed to control this phone are asked one after another, and only the server
   * that started it knows its id. Null when none answers. Blocks: PhoneJobRunner calls
   * it off the job's own thread.
   */
  static String summary(Context context, Server from, String json) {
    Map<String, Server> known;
    synchronized (SERVERS) {
      known = new LinkedHashMap<String, Server>(SERVERS);
    }
    for (String key : PhoneLinkPolicy.summaryTo(from == null ? null : from.profileKey, known.keySet(),
        allowedProfiles(context))) {
      Server server = from == null ? known.get(key) : from;
      try {
        String body = http("POST", server.origin + "/api/v1/phone/summary", server.token, json, 30000);
        if (body == null) continue;
        Object parsed = MiniJson.parse(body);
        Object text = parsed instanceof Map ? ((Map<?, ?>) parsed).get("summary") : null;
        if (text instanceof String && !((String) text).trim().isEmpty()) return ((String) text).trim();
      } catch (IOException | RuntimeException e) {
        Log.w(TAG, "job summary: " + e.getClass().getSimpleName());
      }
    }
    return null;
  }

  /** Called after each poll of a profile; returns at once. */
  static void check(final Context context, final String origin, final String token, String profileKey) {
    if (origin == null || origin.isEmpty() || token == null || token.isEmpty()) return;
    final Server from = new Server(origin, token, profileKey);
    SERVERS.put(profileKey, from);
    // A family build has no phone control: no port report and no port scan.
    if (AppParts.phoneControl(context)) {
      if (allowed(context, profileKey)) reportAdbPort(context, origin, token);
    }
    if (!BUSY.add(origin)) return;
    final Context app = context.getApplicationContext();
    new Thread("phone-remote") {
      @Override
      public void run() {
        try {
          long lastStep = 0;
          while (true) {
            final Map<String, Object> op = next(origin, token);
            if (op != null) {
              if ("do".equals(text(op, "op"))) {
                // A job takes minutes; meanwhile another task may ask for its place in line.
                new Thread("phone-remote-job") {
                  @Override
                  public void run() {
                    try {
                      answer(app, from, op);
                    } catch (IOException | RuntimeException e) {
                      Log.w(TAG, "phone job link: " + e.getClass().getSimpleName());
                    }
                  }
                }.start();
              } else {
                answer(app, from, op);
              }
              lastStep = SystemClock.elapsedRealtime();
              continue;
            }
            if (lastStep == 0 || SystemClock.elapsedRealtime() - lastStep > LINGER_MS) return;
            SystemClock.sleep(LINGER_EVERY_MS);
          }
        } catch (IOException | RuntimeException e) {
          Log.w(TAG, "phone steps link: " + e.getClass().getSimpleName());
        } finally {
          BUSY.remove(origin);
        }
      }
    }.start();
  }

  /** Runs one step and posts what came of it. */
  private static void answer(Context app, Server from, Map<String, Object> op) throws IOException {
    String result;
    try {
      result = handle(app, from, op);
    } catch (RuntimeException e) {
      Log.w(TAG, "phone step failed: " + e.getClass().getSimpleName());
      result = "failed";
    }
    Map<String, Object> answer = new LinkedHashMap<String, Object>();
    answer.put("id", String.valueOf(op.get("id")));
    answer.put("result", result);
    http("POST", from.origin + "/api/v1/phone/result", from.token, MiniJson.write(answer));
  }

  @SuppressWarnings("unchecked")
  private static Map<String, Object> next(String origin, String token) throws IOException {
    String body = http("GET", origin + "/api/v1/phone/next", token, null);
    if (body == null) return null;
    Object parsed = MiniJson.parse(body);
    if (!(parsed instanceof Map)) return null;
    Object op = ((Map<String, Object>) parsed).get("op");
    return op instanceof Map ? (Map<String, Object>) op : null;
  }

  private static String text(Map<String, Object> op, String name) {
    Object value = op.get(name);
    return value == null ? "" : String.valueOf(value);
  }

  static String handle(final Context context, Server from, Map<String, Object> op) {
    final String kind = text(op, "op");
    final String sid = text(op, "sid");
    // A family build has no phone control: every request, ping included, is refused.
    if (!AppParts.phoneControl(context)) return "not-allowed";
    if (PhoneLinkPolicy.refuses(kind, allowed(context, from.profileKey))) return "not-allowed";
    if ("ping".equals(kind)) return "pong";
    if (sid.isEmpty()) return "bad-op";
    KeyguardManager keyguard = (KeyguardManager) context.getSystemService(Context.KEYGUARD_SERVICE);
    boolean locked = keyguard != null && keyguard.isKeyguardLocked();
    // "queue" says "locked" itself, and keeps a place already held.
    if (locked && !"queue".equals(kind) && !"end".equals(kind) && !"beat".equals(kind) && !"live-end".equals(kind)
        && !"status".equals(kind) && !"paused-for".equals(kind)) return "locked";
    final String purpose = text(op, "purpose");
    final boolean bottom = "bottom".equals(text(op, "edge"));
    if ("start".equals(kind) || "queue".equals(kind) || "beat".equals(kind) || "end".equals(kind) || "status".equals(kind)
        || "paused-for".equals(kind)) {
      return banner(context, kind, sid, purpose, bottom);
    }
    // Live mode over the app's own link, the backup for adb: these four names and no other
    // ("live-full" stays adb-only). Turning it off goes before the session check, like "end".
    if ("live-end".equals(kind)) {
      return PhoneControlSession.BUSY.equals(banner(context, "held-by-other", sid, "", bottom))
          ? PhoneControlSession.BUSY : live(context, kind, "");
    }
    // Read before the session is asked: a pause from here on changes the number.
    final int calm = PhoneControlReceiver.pauses();
    String status = banner(context, "beat", sid, "", bottom);
    // Not plain "busy": a single move answers that while a job runs.
    if (PhoneControlSession.BUSY.equals(status)) return "phone-busy";
    if (!PhoneControlSession.ACTIVE.equals(status)) return status;
    final boolean looks = "look".equals(text(op, "for"));
    if (!"do".equals(kind) && !kind.startsWith("live-") && !looks) {
      status = banner(context, "must-look", sid, "", bottom);
      if (!PhoneControlSession.ACTIVE.equals(status)) return status;
    }
    if ("live-start".equals(kind) || "live-say".equals(kind) || "live-status".equals(kind)) {
      String answer = live(context, kind, text(op, "text"));
      if ("live-say".equals(kind) && "ok".equals(answer)) banner(context, "looked", sid, "", bottom);
      return answer;
    }
    final boolean screenMove = PhoneLinkPolicy.screenMove(kind, text(op, "name"));
    if (screenMove && privateInFront(context)) return "private-app";
    if ("read".equals(kind)) {
      DictationAccessibilityService service = DictationAccessibilityService.INSTANCE;
      if (service == null) return "no-service";
      String tree = PhoneScreenReader.read(service, PhoneControlReceiver.ourAreas(false));
      if (privateInFront(context)) return "private-app"; // it came up while being read
      String after = banner(context, "status", sid, "", bottom);
      if (PhoneControlSession.ACTIVE.equals(after)) {
        if (calm != PhoneControlReceiver.pauses()) return PhoneControlSession.LOOK_FIRST;
        if (looks && tree.startsWith("tree:")) banner(context, "looked", sid, "", bottom);
      }
      return PhoneControlSession.ACTIVE.equals(after) ? tree : after;
    }
    if ("do".equals(kind)) {
      String started = PhoneJobRunner.start(context, sid, text(op, "job"), null, from);
      if (!"started".equals(started)) return started;
      banner(context, "looked", sid, "", bottom);
      long until = SystemClock.elapsedRealtime() + JOB_LIMIT_MS;
      String last = "job-none";
      while (SystemClock.elapsedRealtime() < until) {
        SystemClock.sleep(400);
        last = PhoneJobRunner.status(sid);
        if (finished(last)) break;
      }
      if (calm != PhoneControlReceiver.pauses()) {
        String now = banner(context, "status", sid, "", bottom);
        if (PhoneControlSession.PAUSED.equals(now) || PhoneControlSession.PAUSE_OVER.equals(now)
            || PhoneControlSession.STOPPED.equals(now)) return now;
      }
      return last;
    }
    if (PhoneJobRunner.SINGLE.contains(kind)) {
      String made = PhoneJobRunner.single(sid, kind, op);
      if ("picture".equals(kind) && privateInFront(context)) return "private-app";
      String after = banner(context, "status", sid, "", bottom);
      if (PhoneControlSession.ACTIVE.equals(after)) {
        if (calm != PhoneControlReceiver.pauses()) return PhoneControlSession.LOOK_FIRST;
        if (looks && made.startsWith("jpeg:")) banner(context, "looked", sid, "", bottom);
      }
      return PhoneControlSession.ACTIVE.equals(after) ? made : after;
    }
    if ("launch".equals(kind) || "open".equals(kind)) {
      Intent intent;
      String pkg = text(op, "package");
      if ("launch".equals(kind)) {
        intent = context.getPackageManager().getLaunchIntentForPackage(pkg);
        if (intent == null) return "no-app";
      } else {
        String url = text(op, "url");
        if (!url.startsWith("https://") && !url.startsWith("http://")) return "bad-op";
        intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
        if (!pkg.isEmpty()) intent.setPackage(pkg);
      }
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
      try {
        if (calm != PhoneControlReceiver.pauses()) {
          String now = banner(context, "status", sid, "", bottom);
          return PhoneControlSession.ACTIVE.equals(now) ? PhoneControlSession.LOOK_FIRST : now;
        }
        context.startActivity(intent);
      } catch (RuntimeException e) {
        return "no-app";
      }
      SystemClock.sleep("launch".equals(kind) ? 1500 : 2000);
      String after = banner(context, "status", sid, "", bottom);
      if (PhoneControlSession.ACTIVE.equals(after)) {
        return calm == PhoneControlReceiver.pauses() ? "done" : PhoneControlSession.LOOK_FIRST;
      }
      return PhoneControlSession.PAUSED.equals(after) || PhoneControlSession.LOOK_FIRST.equals(after)
          || PhoneControlSession.PAUSE_OVER.equals(after) ? after : PhoneControlSession.STOPPED;
    }
    return "bad-op";
  }

  /** A private app is on screen (or nothing can be told) and full access is off. */
  private static boolean privateInFront(Context context) {
    if (LiveModeService.fullAccess(context)) return false;
    DictationAccessibilityService service = DictationAccessibilityService.INSTANCE;
    if (service == null) return false; // the step itself answers no-service
    try {
      AccessibilityNodeInfo root = service.getRootInActiveWindow();
      // A window just opening has no root for a moment: wait as a read would.
      for (long until = SystemClock.elapsedRealtime() + PhoneScreenReader.SETTLE_LIMIT_MS;
          root == null && SystemClock.elapsedRealtime() < until; root = service.getRootInActiveWindow()) {
        SystemClock.sleep(120);
      }
      if (root == null || root.getPackageName() == null
          || LiveModeService.isPrivate(context, root.getPackageName().toString())) return true;
      for (AccessibilityWindowInfo window : service.getWindows()) {
        if (window.getType() == AccessibilityWindowInfo.TYPE_APPLICATION
            && LiveModeService.isPrivate(context, PhoneJobRunner.appOf(window))) return true;
      }
      return false;
    } catch (RuntimeException e) {
      return true;
    }
  }

  @SuppressWarnings("unchecked")
  private static boolean finished(String status) {
    if (status == null || !status.startsWith("job:")) return true; // lost: report it as it is
    try {
      Object parsed = MiniJson.parse(new String(Base64.decode(status.substring(4), Base64.DEFAULT),
          StandardCharsets.UTF_8));
      return parsed instanceof Map && Boolean.TRUE.equals(((Map<String, Object>) parsed).get("finished"));
    } catch (RuntimeException e) {
      return false;
    }
  }

  /** The banner's answer, worked out on the main thread. */
  private static String banner(final Context context, final String op, final String sid, final String purpose,
      final boolean bottom) {
    final String[] result = {PhoneControlSession.NONE};
    final CountDownLatch done = new CountDownLatch(1);
    MAIN.post(new Runnable() {
      @Override
      public void run() {
        try {
          result[0] = PhoneControlReceiver.remoteBanner(context, op, sid, purpose, bottom);
        } finally {
          done.countDown();
        }
      }
    });
    try {
      if (!done.await(3, TimeUnit.SECONDS)) return PhoneControlSession.NONE;
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return PhoneControlSession.NONE;
    }
    return result[0];
  }

  /** One call to the phone's live mode, worked out on the main thread (it touches views and starts the service). */
  private static String liveCall(final Context context, final String op, final String text) {
    final String[] result = {""};
    final CountDownLatch done = new CountDownLatch(1);
    MAIN.post(new Runnable() {
      @Override
      public void run() {
        try {
          result[0] = LiveModeService.overAdb(context, op, text);
        } finally {
          done.countDown();
        }
      }
    });
    try {
      if (!done.await(3, TimeUnit.SECONDS)) return "failed";
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return "failed";
    }
    return result[0];
  }

  /**
   * Live mode's answer. A start that answers "ok" can still fail quietly: the service
   * stops itself when it lacks the microphone permission or the dictation service, in a
   * call, or while another session holds the phone (LiveModeService.begin). So after a
   * start, wait briefly for its status to leave "off" and answer "failed" if it does not.
   */
  private static String live(final Context context, final String op, final String text) {
    String answer = liveCall(context, op, text);
    if ("live-start".equals(op) && "ok".equals(answer)) {
      long until = SystemClock.elapsedRealtime() + 4000;
      while (SystemClock.elapsedRealtime() < until) {
        SystemClock.sleep(200);
        String status = liveCall(context, "live-status", "");
        String word = status == null ? "" : status.split(" \\|", 2)[0].trim();
        if ("bad-op".equals(word)) return "bad-op";
        if (!word.isEmpty() && !"off".equals(word)) return "ok";
      }
      return "failed";
    }
    return answer;
  }

  /** The body on 200, null on any other answer. */
  private static String http(String method, String url, String token, String json) throws IOException {
    return http(method, url, token, json, 15000);
  }

  private static String http(String method, String url, String token, String json, int readMs) throws IOException {
    HttpURLConnection link = (HttpURLConnection) new URL(url).openConnection();
    try {
      link.setConnectTimeout(8000);
      link.setReadTimeout(readMs);
      link.setRequestMethod(method);
      link.setRequestProperty("Authorization", "Bearer " + token);
      link.setRequestProperty("Accept", "application/json");
      if (json != null) {
        link.setDoOutput(true);
        link.setRequestProperty("Content-Type", "application/json");
        OutputStream out = link.getOutputStream();
        out.write(json.getBytes(StandardCharsets.UTF_8));
        out.close();
      }
      if (link.getResponseCode() != 200) return null;
      InputStream in = link.getInputStream();
      ByteArrayOutputStream bytes = new ByteArrayOutputStream();
      byte[] buf = new byte[8192];
      int n;
      while ((n = in.read(buf)) > 0) bytes.write(buf, 0, n);
      in.close();
      return new String(bytes.toByteArray(), StandardCharsets.UTF_8);
    } finally {
      link.disconnect();
    }
  }
}
