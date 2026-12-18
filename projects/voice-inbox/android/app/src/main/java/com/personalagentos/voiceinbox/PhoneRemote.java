package com.personalagentos.voiceinbox;

import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;
import android.util.Log;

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
 * Only what the app can do itself: the banner (start, beat, end), reading the
 * screen as text, a whole job of steps (PhoneJobRunner), and opening an app or
 * a web address. Taps by position, typing and swipes still need adb. The same
 * banner, Stop button and session rules apply as over adb.
 */
final class PhoneRemote {

  private static final String TAG = "VoiceInbox";
  private static final Handler MAIN = new Handler(Looper.getMainLooper());
  private static final AtomicBoolean BUSY = new AtomicBoolean(false);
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

  /** The port Wireless debugging listens on now, or -1. */
  static int findAdbPort(Context context) {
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

  /** Called after each poll of a profile; returns at once. */
  static void check(final Context context, final String origin, final String token) {
    if (origin == null || origin.isEmpty() || token == null || token.isEmpty()) return;
    reportAdbPort(context, origin, token);
    if (!BUSY.compareAndSet(false, true)) return;
    final Context app = context.getApplicationContext();
    new Thread("phone-remote") {
      @Override
      public void run() {
        try {
          long lastStep = 0;
          while (true) {
            Map<String, Object> op = next(origin, token);
            if (op != null) {
              String result;
              try {
                result = handle(app, op);
              } catch (RuntimeException e) {
                Log.w(TAG, "phone step failed: " + e.getClass().getSimpleName());
                result = "failed";
              }
              Map<String, Object> answer = new LinkedHashMap<String, Object>();
              answer.put("id", String.valueOf(op.get("id")));
              answer.put("result", result);
              http("POST", origin + "/api/v1/phone/result", token, MiniJson.write(answer));
              lastStep = SystemClock.elapsedRealtime();
              continue;
            }
            if (lastStep == 0 || SystemClock.elapsedRealtime() - lastStep > LINGER_MS) return;
            SystemClock.sleep(LINGER_EVERY_MS);
          }
        } catch (IOException | RuntimeException e) {
          Log.w(TAG, "phone steps link: " + e.getClass().getSimpleName());
        } finally {
          BUSY.set(false);
        }
      }
    }.start();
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

  static String handle(final Context context, Map<String, Object> op) {
    final String kind = text(op, "op");
    final String sid = text(op, "sid");
    if ("ping".equals(kind)) return "pong";
    if (sid.isEmpty()) return "bad-op";
    KeyguardManager keyguard = (KeyguardManager) context.getSystemService(Context.KEYGUARD_SERVICE);
    boolean locked = keyguard != null && keyguard.isKeyguardLocked();
    if (locked && !"end".equals(kind) && !"beat".equals(kind)) return "locked";
    final String purpose = text(op, "purpose");
    final boolean bottom = "bottom".equals(text(op, "edge"));
    if ("start".equals(kind) || "beat".equals(kind) || "end".equals(kind) || "status".equals(kind)) {
      return banner(context, kind, sid, purpose, bottom);
    }
    String status = banner(context, "beat", sid, "", bottom);
    if (!PhoneControlSession.ACTIVE.equals(status)) return status;
    if ("read".equals(kind)) {
      DictationAccessibilityService service = DictationAccessibilityService.INSTANCE;
      if (service == null) return "no-service";
      String tree = PhoneScreenReader.read(service, PhoneControlReceiver.bannerArea());
      String after = banner(context, "status", sid, "", bottom);
      return PhoneControlSession.ACTIVE.equals(after) ? tree : after;
    }
    if ("do".equals(kind)) {
      String started = PhoneJobRunner.start(context, sid, text(op, "job"));
      if (!"started".equals(started)) return started;
      long until = SystemClock.elapsedRealtime() + JOB_LIMIT_MS;
      String last = "job-none";
      while (SystemClock.elapsedRealtime() < until) {
        SystemClock.sleep(400);
        last = PhoneJobRunner.status(sid);
        if (finished(last)) return last;
      }
      return last;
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
        context.startActivity(intent);
      } catch (RuntimeException e) {
        return "no-app";
      }
      SystemClock.sleep("launch".equals(kind) ? 1500 : 2000);
      return banner(context, "status", sid, "", bottom).equals(PhoneControlSession.ACTIVE) ? "done"
          : PhoneControlSession.STOPPED;
    }
    return "bad-op";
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

  /** The body on 200, null on any other answer. */
  private static String http(String method, String url, String token, String json) throws IOException {
    HttpURLConnection link = (HttpURLConnection) new URL(url).openConnection();
    try {
      link.setConnectTimeout(8000);
      link.setReadTimeout(15000);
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
