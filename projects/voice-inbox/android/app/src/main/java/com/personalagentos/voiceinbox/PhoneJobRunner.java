package com.personalagentos.voiceinbox;

import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.ColorSpace;
import android.graphics.Rect;
import android.hardware.HardwareBuffer;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.util.Log;
import android.view.Display;
import android.view.accessibility.AccessibilityNodeInfo;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.ConcurrentModificationException;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Runs a phone-steps job (PhoneSteps) inside the app, 18 Dec 2026: the screen is
 * read here, Jev is asked straight from here, and each action is done on the
 * item's own node (click, set text, scroll) or as a global Back. Nothing goes
 * through the Mac between steps, and a floating button or the keyboard can no
 * longer take a tap meant for something under it.
 *
 * Started and watched over adb by scripts/phone_control.py ("do", "do-status",
 * PhoneControlReceiver), only inside a session the person said yes to. Every
 * look and action first renews that session; Stop, or a lapsed session, ends
 * the job before anything more is touched. The TypeSafe key arrives once over
 * adb ("jev-key") and is kept encrypted under an Android Keystore key.
 */
final class PhoneJobRunner {

  private static final String TAG = "VoiceInbox";
  private static final String JEV_URL = "https://api.typesafe.ai/v1/systemone";
  private static final String PREFS = "phone-steps";
  private static final String KEY_ALIAS = "pa-jev-key";

  private static final Object LOCK = new Object();
  private static Job current;

  private static final class Job {
    final String sid;
    final Map<String, Object> progress = new LinkedHashMap<String, Object>();
    volatile Map<String, Object> result;
    final long began = SystemClock.elapsedRealtime();

    Job(String sid) {
      this.sid = sid;
    }
  }

  private PhoneJobRunner() {}

  /** "started", or why not: "busy", "no-key", "no-service", "bad-job". */
  @SuppressWarnings("unchecked")
  static String start(final Context context, final String sid, String jobBase64) {
    final DictationAccessibilityService service = DictationAccessibilityService.INSTANCE;
    if (service == null) return "no-service";
    final String key = loadKey(context);
    if (key == null) return "no-key";
    final Map<String, Object> job;
    try {
      job = (Map<String, Object>) MiniJson.parse(
          new String(Base64.decode(jobBase64, Base64.DEFAULT), StandardCharsets.UTF_8));
    } catch (RuntimeException e) {
      return "bad-job";
    }
    final Job run;
    synchronized (LOCK) {
      if (current != null && current.result == null) return "busy";
      run = current = new Job(sid);
    }
    new Thread("phone-steps") {
      @Override
      public void run() {
        Map<String, Object> result;
        try {
          result = PhoneSteps.run((String) job.get("goal"), strings(job.get("steps")), texts(job.get("values")),
              texts(job.get("notes")), new HashSet<String>(strings(job.get("plain"))),
              new OnPhone(service, sid), new Ask(key), run.progress);
        } catch (RuntimeException e) {
          Log.w(TAG, "phone steps failed: " + e.getClass().getSimpleName());
          result = new LinkedHashMap<String, Object>();
          result.put("status", "handed_back");
          result.put("why", "the phone app failed: " + e.getClass().getSimpleName());
        }
        result.put("phone_ms", SystemClock.elapsedRealtime() - run.began);
        run.result = result;
      }
    }.start();
    return "started";
  }

  /** "job:<base64 JSON>" with the progress so far and, once finished, the result; "none" without a job. */
  static String status(String sid) {
    Job job;
    synchronized (LOCK) {
      job = current;
    }
    if (job == null || !job.sid.equals(sid)) return "job-none";
    for (int attempt = 0; ; attempt++) {
      try {
        Map<String, Object> out = new LinkedHashMap<String, Object>(job.progress);
        Map<String, Object> result = job.result;
        out.put("finished", result != null);
        if (result != null) out.putAll(result);
        return "job:" + Base64.encodeToString(MiniJson.write(out).getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
      } catch (ConcurrentModificationException e) {
        if (attempt > 5) return "job-busy";
        SystemClock.sleep(20);
      }
    }
  }

  @SuppressWarnings("unchecked")
  private static List<String> strings(Object value) {
    List<String> out = new ArrayList<String>();
    if (value instanceof List) for (Object o : (List<Object>) value) out.add(String.valueOf(o));
    return out;
  }

  @SuppressWarnings("unchecked")
  private static Map<String, String> texts(Object value) {
    Map<String, String> out = new LinkedHashMap<String, String>();
    if (value instanceof Map) {
      for (Map.Entry<String, Object> e : ((Map<String, Object>) value).entrySet()) {
        out.put(e.getKey(), String.valueOf(e.getValue()));
      }
    }
    return out;
  }

  // --- The phone, through the dictation service ---------------------------------

  private static final class OnPhone implements PhoneSteps.Phone {
    final DictationAccessibilityService service;
    final String sid;
    /** The last picture's size, named in a refusal so a bad one can be told apart. */
    static volatile String lastPicture = "";
    List<AccessibilityNodeInfo> nodes = new ArrayList<AccessibilityNodeInfo>();
    String app = "";

    OnPhone(DictationAccessibilityService service, String sid) {
      this.service = service;
      this.sid = sid;
    }

    private void alive() throws PhoneSteps.Stopped {
      String status = PhoneControlReceiver.renewForJob(sid);
      if (!PhoneControlSession.ACTIVE.equals(status)) {
        throw new PhoneSteps.Stopped(PhoneControlSession.STOPPED.equals(status)
            ? "stopped: the person pressed Stop" : "the phone session ended");
      }
    }

    @Override
    public String look() throws PhoneSteps.Stopped {
      alive();
      List<AccessibilityNodeInfo> kept = new ArrayList<AccessibilityNodeInfo>();
      String[] front = {""};
      String xml = PhoneScreenReader.readForJob(service, PhoneControlReceiver.bannerArea(), kept, front);
      nodes = kept;
      app = front[0];
      return xml;
    }

    @Override
    public String app() {
      return app;
    }

    @Override
    public String act(String kind, PhoneSteps.Item item, String text) throws PhoneSteps.Stopped {
      alive();
      AccessibilityNodeInfo node = item != null && item.index >= 0 && item.index < nodes.size()
          ? nodes.get(item.index) : null;
      if ("back".equals(kind)) {
        service.performGlobalAction(android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_BACK);
      } else if ("enter".equals(kind)) {
        AccessibilityNodeInfo focus = service.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
        if (focus != null && Build.VERSION.SDK_INT >= 30) {
          focus.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.getId());
        }
      } else if ("scroll_down".equals(kind) || "scroll_up".equals(kind)) {
        AccessibilityNodeInfo list = null;
        long biggest = 0;
        Rect r = new Rect();
        for (AccessibilityNodeInfo n : nodes) {
          if (!n.isScrollable()) continue;
          n.getBoundsInScreen(r);
          long area = (long) r.width() * r.height();
          if (area > biggest) {
            biggest = area;
            list = n;
          }
        }
        if (list != null) {
          list.performAction("scroll_down".equals(kind)
              ? AccessibilityNodeInfo.ACTION_SCROLL_FORWARD : AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD);
        }
      } else if ("type".equals(kind) && node != null) {
        node.performAction(AccessibilityNodeInfo.ACTION_CLICK);
        node.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
        Bundle args = new Bundle();
        args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
        node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args);
      } else if (node != null) {
        // tap, turn_on, turn_off: the item itself, or the nearest clickable one holding it.
        AccessibilityNodeInfo at = node;
        while (at != null && !at.isClickable()) at = at.getParent();
        if (at != null) at.performAction(AccessibilityNodeInfo.ACTION_CLICK);
      }
      SystemClock.sleep(250);
      return look();
    }

    @Override
    public void pause(long ms) throws PhoneSteps.Stopped {
      long until = SystemClock.elapsedRealtime() + ms;
      while (SystemClock.elapsedRealtime() < until) {
        SystemClock.sleep(Math.min(100, Math.max(1, until - SystemClock.elapsedRealtime())));
      }
      alive();
    }

    @Override
    public long now() {
      return SystemClock.elapsedRealtime();
    }

    /**
     * A small JPEG of the screen (longest side 800), taken by the dictation service (operator
     * order, 18 Dec 2026). Null, never an error, when Android refuses: a
     * protected (bank, payment) screen, too soon after the last picture, or
     * Android below 11. One retry for "too soon".
     */
    @Override
    public byte[] picture() throws PhoneSteps.Stopped {
      alive();
      if (Build.VERSION.SDK_INT < 30) return null;
      for (int attempt = 0; attempt < 2; attempt++) {
        final CountDownLatch done = new CountDownLatch(1);
        final HardwareBuffer[] buffer = {null};
        final ColorSpace[] colours = {null};
        final int[] problem = {0};
        // The app's own window only (Android 14+): the banner, floating buttons and the
        // keyboard stay out of the picture, so nothing of the app is covered (operator,
        // 18 Dec 2026). A second try, or an older phone, takes the whole screen.
        int window = -1;
        if (attempt == 0 && Build.VERSION.SDK_INT >= 34) {
          android.view.accessibility.AccessibilityNodeInfo root = service.getRootInActiveWindow();
          if (root != null) window = root.getWindowId();
        }
        final boolean ownWindow = window >= 0;
        try {
          android.accessibilityservice.AccessibilityService.TakeScreenshotCallback reply =
              new android.accessibilityservice.AccessibilityService.TakeScreenshotCallback() {
                @Override
                public void onSuccess(android.accessibilityservice.AccessibilityService.ScreenshotResult shot) {
                  buffer[0] = shot.getHardwareBuffer();
                  colours[0] = shot.getColorSpace();
                  done.countDown();
                }

                @Override
                public void onFailure(int code) {
                  problem[0] = code;
                  done.countDown();
                }
              };
          if (ownWindow) {
            service.takeScreenshotOfWindow(window, service.getMainExecutor(), reply);
          } else {
            service.takeScreenshot(Display.DEFAULT_DISPLAY, service.getMainExecutor(), reply);
          }
          if (!done.await(3, TimeUnit.SECONDS)) {
            Log.w(TAG, "phone picture: no reply");
            return null;
          }
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          return null;
        } catch (RuntimeException e) {
          Log.w(TAG, "phone picture failed: " + e.getClass().getSimpleName());
          if (ownWindow && attempt == 0) continue; // the whole screen instead
          return null;
        }
        if (buffer[0] == null) {
          Log.w(TAG, "phone picture refused: " + problem[0]);
          if ((ownWindow || problem[0] == android.accessibilityservice.AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT)
              && attempt == 0) {
            SystemClock.sleep(400);
            continue;
          }
          return null;
        }
        try {
          Bitmap hardware = Bitmap.wrapHardwareBuffer(buffer[0], colours[0]);
          if (hardware == null) return null;
          // A screenshot comes as a hardware bitmap, which a software Canvas cannot
          // draw (IllegalArgumentException, 2.1.28 on the phone, 18 Dec 2026): copy
          // it into ordinary memory first.
          Bitmap wrapped = hardware.copy(Bitmap.Config.ARGB_8888, false);
          hardware.recycle();
          if (wrapped == null) return null;
          // A third of the screen's size, longest side 800 (Jev counts the picture once per
          // question and refused six with 540x1200 as max_tokens_exceeded, 18 Dec 2026),
          // never under its 280 pixels a side, drawn
          // into a plain sRGB picture: the screen's own wide-colour buffer is not
          // what a JPEG reader expects (a Settings picture was refused, 18 Dec 2026).
          int w = wrapped.getWidth(), h = wrapped.getHeight();
          float scale = Math.min(0.5f, 800f / Math.max(w, h));
          scale = Math.max(scale, 280f / Math.max(1, Math.min(w, h)));
          int sw = Math.max(1, Math.round(w * scale)), sh = Math.max(1, Math.round(h * scale));
          Bitmap small = Bitmap.createBitmap(sw, sh, Bitmap.Config.ARGB_8888,
              false, ColorSpace.get(ColorSpace.Named.SRGB));
          android.graphics.Canvas canvas = new android.graphics.Canvas(small);
          canvas.drawColor(android.graphics.Color.BLACK);
          canvas.drawBitmap(wrapped, null, new Rect(0, 0, sw, sh),
              new android.graphics.Paint(android.graphics.Paint.FILTER_BITMAP_FLAG));
          wrapped.recycle();
          ByteArrayOutputStream jpeg = new ByteArrayOutputStream();
          small.compress(Bitmap.CompressFormat.JPEG, 75, jpeg);
          small.recycle();
          lastPicture = sw + "x" + sh + ", " + (jpeg.size() / 1024) + " KB";
          return jpeg.toByteArray();
        } catch (RuntimeException e) {
          Log.w(TAG, "phone picture unreadable: " + e.getClass().getSimpleName() + ": " + e.getMessage());
          return null;
        } finally {
          buffer[0].close();
        }
      }
      return null;
    }
  }

  // --- Jev ----------------------------------------------------------------------

  private static final class Ask implements PhoneSteps.Asker {
    final String key;

    Ask(String key) {
      this.key = key;
    }

    @Override
    public Map<String, Object> ask(Map<String, Object> state, Map<String, Object> questions)
        throws PhoneSteps.Unavailable {
      return ask(state, questions, null);
    }

    @Override
    public Map<String, Object> ask(Map<String, Object> state, Map<String, Object> questions, byte[] picture)
        throws PhoneSteps.Unavailable {
      Map<String, Object> sent = new LinkedHashMap<String, Object>();
      sent.put("model", PhoneSteps.JEV_MODEL);
      sent.put("state", state);
      sent.put("questions", questions);
      if (picture != null) {
        Map<String, Object> image = new LinkedHashMap<String, Object>();
        image.put("type", "image");
        image.put("format", "jpeg");
        image.put("data_base64", Base64.encodeToString(picture, Base64.NO_WRAP));
        Map<String, Object> assets = new LinkedHashMap<String, Object>();
        assets.put(String.valueOf(state.get("screen_picture")), image);
        sent.put("assets", assets);
      }
      byte[] body = MiniJson.write(sent).getBytes(StandardCharsets.UTF_8);
      String problem = "no answer";
      for (int attempt = 0; attempt < 2; attempt++) {
        HttpURLConnection link = null;
        try {
          link = (HttpURLConnection) new URL(JEV_URL).openConnection();
          link.setConnectTimeout(6000);
          link.setReadTimeout(picture != null ? 20000 : 6000);
          link.setRequestMethod("POST");
          link.setDoOutput(true);
          link.setRequestProperty("Authorization", "Bearer " + key);
          link.setRequestProperty("Content-Type", "application/json");
          link.setRequestProperty("Accept", "application/json");
          if (picture != null) link.setRequestProperty("TypeSafe-Danger-Zone-Images", "true"); // still a preview
          OutputStream out = link.getOutputStream();
          out.write(body);
          out.close();
          int code = link.getResponseCode();
          if (code == 200) return PhoneSteps.check(read(link.getInputStream()), questions);
          String reply = errorText(link);
          if (picture != null) keepRefused(body, code, reply);
          problem = "HTTP " + code + said(reply) + (picture != null ? "; picture " + OnPhone.lastPicture : "");
          if (code != 429 && code < 500) break;
        } catch (IOException e) {
          problem = e.getClass().getSimpleName();
        } finally {
          if (link != null) link.disconnect();
        }
        SystemClock.sleep(400);
      }
      throw new PhoneSteps.Unavailable("TypeSafe did not answer (" + problem + ")");
    }

    /** The refusal's own text, unzipped when it came gzipped; "" when there is none. */
    private static String errorText(HttpURLConnection link) {
      try {
        InputStream err = link.getErrorStream();
        if (err == null) return "";
        if ("gzip".equalsIgnoreCase(link.getContentEncoding())) err = new java.util.zip.GZIPInputStream(err);
        return read(err);
      } catch (IOException | RuntimeException e) {
        return "";
      }
    }

    /** TypeSafe's own words for a refusal, briefly (for example "Invalid image dimensions."). */
    private static String said(String reply) {
      java.util.regex.Matcher m = java.util.regex.Pattern.compile("\"message\"\\s*:\\s*\"([^\"]{1,160})").matcher(reply);
      if (m.find()) return ": " + m.group(1);
      String plain = reply.replaceAll("\\s+", " ").trim();
      return plain.isEmpty() ? "" : ": " + (plain.length() > 120 ? plain.substring(0, 120) : plain);
    }

    /**
     * The last refused picture request as sent (no key: that travels in a header) and
     * TypeSafe's reply, in the app's own files where adb can read them, so the refusal
     * can be replayed from the computer (18 Dec 2026: 540x1200 JPEG refused with no reason).
     */
    private static void keepRefused(byte[] body, int code, String reply) {
      try {
        DictationAccessibilityService service = DictationAccessibilityService.INSTANCE;
        java.io.File dir = service == null ? null : service.getExternalFilesDir(null);
        if (dir == null) return;
        java.io.FileOutputStream sent = new java.io.FileOutputStream(new java.io.File(dir, "jev-refused-request.json"));
        sent.write(body);
        sent.close();
        java.io.FileOutputStream got = new java.io.FileOutputStream(new java.io.File(dir, "jev-refused-reply.txt"));
        got.write(("HTTP " + code + "\n" + reply).getBytes(StandardCharsets.UTF_8));
        got.close();
      } catch (IOException | RuntimeException e) {
        Log.w(TAG, "could not keep the refused request: " + e.getClass().getSimpleName());
      }
    }

    private static String read(InputStream in) throws IOException {
      ByteArrayOutputStream bytes = new ByteArrayOutputStream();
      byte[] buf = new byte[8192];
      int n;
      while ((n = in.read(buf)) > 0) bytes.write(buf, 0, n);
      in.close();
      return new String(bytes.toByteArray(), StandardCharsets.UTF_8);
    }
  }

  // --- The key, encrypted at rest ---------------------------------------------------

  private static SecretKey keystoreKey() throws Exception {
    KeyStore store = KeyStore.getInstance("AndroidKeyStore");
    store.load(null);
    if (store.containsAlias(KEY_ALIAS)) return ((KeyStore.SecretKeyEntry) store.getEntry(KEY_ALIAS, null)).getSecretKey();
    KeyGenerator maker = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
    maker.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .build());
    return maker.generateKey();
  }

  /** Keeps the TypeSafe key, encrypted. "stored", or "failed". */
  static String storeKey(Context context, String key) {
    if (key == null || key.trim().isEmpty()) return "failed";
    try {
      Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
      cipher.init(Cipher.ENCRYPT_MODE, keystoreKey());
      byte[] iv = cipher.getIV();
      byte[] sealed = cipher.doFinal(key.trim().getBytes(StandardCharsets.UTF_8));
      byte[] both = new byte[iv.length + sealed.length];
      System.arraycopy(iv, 0, both, 0, iv.length);
      System.arraycopy(sealed, 0, both, iv.length, sealed.length);
      context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
          .putString("jev", Base64.encodeToString(both, Base64.NO_WRAP)).putInt("jev_iv", iv.length).apply();
      return "stored";
    } catch (Exception e) {
      Log.w(TAG, "jev key not stored: " + e.getClass().getSimpleName());
      return "failed";
    }
  }

  static String loadKey(Context context) {
    SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    String kept = prefs.getString("jev", null);
    if (kept == null) return null;
    try {
      byte[] both = Base64.decode(kept, Base64.NO_WRAP);
      int ivLength = prefs.getInt("jev_iv", 12);
      Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
      byte[] iv = new byte[ivLength];
      System.arraycopy(both, 0, iv, 0, ivLength);
      cipher.init(Cipher.DECRYPT_MODE, keystoreKey(), new GCMParameterSpec(128, iv));
      return new String(cipher.doFinal(both, ivLength, both.length - ivLength), StandardCharsets.UTF_8);
    } catch (Exception e) {
      Log.w(TAG, "jev key unreadable: " + e.getClass().getSimpleName());
      return null;
    }
  }
}
