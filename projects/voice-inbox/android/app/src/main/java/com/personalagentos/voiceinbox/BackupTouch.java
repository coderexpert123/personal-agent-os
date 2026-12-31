package com.personalagentos.voiceinbox;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.content.Context;
import android.graphics.Path;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Makes a touch on the phone itself when the computer said it could not
 * ("no-link"). It switches the backup accessibility service on for that one
 * touch and off again in a finally, and refuses any screen the policy does not
 * allow (bank/payment/wallet names, denylist, split screen or floating windows).
 */
final class BackupTouch {

  private BackupTouch() {}

  private static final long WAIT_SERVICE_MS = 3_000;
  private static final long DRAG_HOLD_MS = 600;
  private static final long TAP_MS = 50;
  /** From the start of the first tap of two to the start of the second; more than TAP_MS. */
  private static final long SECOND_TAP_MS = 150;

  /** calm: PhoneControlReceiver.pauses() when the touch was asked for; "unsure" and no touch once it is another. */
  static synchronized String make(Context context, int calm, String kind, int x1, int y1, int x2, int y2, int ms) {
    if (context == null) return "no-link";
    if (Looper.myLooper() == Looper.getMainLooper()) return "no-link";
    if (!TouchBackupPolicy.supports(kind)) return "no-link";
    DictationAccessibilityService dictation = DictationAccessibilityService.INSTANCE;
    if (dictation == null) return "no-link";
    try {
      if (!allowedNow(dictation)) return "no-link";
      String current;
      try {
        current = Settings.Secure.getString(
            context.getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
      } catch (Exception e) {
        return "no-link";
      }
      String pkg = context.getPackageName();
      String mine = pkg + "/" + TouchBackupService.class.getName();
      String dict = pkg + "/" + DictationAccessibilityService.class.getName();
      String next = TouchBackupPolicy.enabledList(current, mine, dict);
      if (next == null) return "no-link";
      TouchBackupService.wanted = true;
      if (!next.equals(current)) {
        try {
          Settings.Secure.putString(
              context.getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES, next);
        } catch (Exception e) {
          return "no-link";
        }
      }
      long deadline = SystemClock.elapsedRealtime() + WAIT_SERVICE_MS;
      while (TouchBackupService.INSTANCE == null && SystemClock.elapsedRealtime() < deadline) {
        SystemClock.sleep(50);
      }
      TouchBackupService service = TouchBackupService.INSTANCE;
      if (service == null) return "no-link";
      if (!allowedNow(dictation)) return "no-link";
      return send(service, calm, kind, x1, y1, x2, y2, ms);
    } finally {
      TouchBackupService.wanted = false;
      TouchBackupService active = TouchBackupService.INSTANCE;
      if (active != null) active.disableSelf();
    }
  }

  /** The front screen and every application window on it must be allowed. */
  private static boolean allowedNow(DictationAccessibilityService dictation) {
    String front = null;
    AccessibilityNodeInfo root = dictation.getRootInActiveWindow();
    if (root != null) {
      try {
        CharSequence name = root.getPackageName();
        front = name == null ? null : name.toString();
      } finally {
        root.recycle();
      }
    }
    if (!TouchBackupPolicy.allowed(front)) return false;
    List<AccessibilityWindowInfo> windows;
    try {
      windows = dictation.getWindows();
    } catch (Exception e) {
      return false;
    }
    if (windows == null) return true;
    boolean ok = true;
    for (AccessibilityWindowInfo window : windows) {
      try {
        if (window.getType() != AccessibilityWindowInfo.TYPE_APPLICATION) continue;
        AccessibilityNodeInfo windowRoot = window.getRoot();
        if (windowRoot == null) continue;
        String pkg;
        try {
          CharSequence name = windowRoot.getPackageName();
          pkg = name == null ? null : name.toString();
        } finally {
          windowRoot.recycle();
        }
        if (!TouchBackupPolicy.allowed(pkg)) ok = false;
      } finally {
        window.recycle();
      }
    }
    return ok;
  }

  private static String send(AccessibilityService service, int calm, String kind,
      int x1, int y1, int x2, int y2, int ms) {
    long timeoutMs = Math.max(0, ms) + 3_000L;
    if ("drag".equals(kind)) {
      GestureDescription.StrokeDescription hold = new GestureDescription.StrokeDescription(
          line(x1, y1, x1, y1), 0, DRAG_HOLD_MS, true);
      GestureDescription holdGesture = new GestureDescription.Builder()
          .addStroke(hold)
          .build();
      int held = dispatch(service, calm, holdGesture, timeoutMs);
      if (held == -1) return "no-link";
      if (held != 1) return "unsure";
      GestureDescription.StrokeDescription move =
          hold.continueStroke(line(x1, y1, x2, y2), 0, Math.max(1, ms), false);
      GestureDescription moveGesture = new GestureDescription.Builder()
          .addStroke(move)
          .build();
      int moved = dispatch(service, calm, moveGesture, timeoutMs);
      if (moved == -1) return "unsure";
      return moved == 1 ? "done" : "unsure";
    }
    if ("double".equals(kind)) {
      GestureDescription twice = new GestureDescription.Builder()
          .addStroke(new GestureDescription.StrokeDescription(line(x1, y1, x1, y1), 0, TAP_MS))
          .addStroke(new GestureDescription.StrokeDescription(line(x1, y1, x1, y1), SECOND_TAP_MS, TAP_MS))
          .build();
      int tapped = dispatch(service, calm, twice, timeoutMs);
      if (tapped == -1) return "no-link";
      return tapped == 1 ? "done" : "unsure";
    }
    long duration;
    Path path;
    if ("tap".equals(kind)) {
      duration = TAP_MS;
      path = line(x1, y1, x1, y1);
    } else if ("hold".equals(kind)) {
      duration = Math.max(1, ms);
      path = line(x1, y1, x1, y1);
    } else {
      duration = Math.max(1, ms);
      path = line(x1, y1, x2, y2);
    }
    GestureDescription gesture = new GestureDescription.Builder()
        .addStroke(new GestureDescription.StrokeDescription(path, 0, duration))
        .build();
    int result = dispatch(service, calm, gesture, timeoutMs);
    if (result == -1) return "no-link";
    return result == 1 ? "done" : "unsure";
  }

  private static Path line(int x1, int y1, int x2, int y2) {
    Path path = new Path();
    path.moveTo(x1, y1);
    path.lineTo(x2, y2);
    return path;
  }

  /** 1 completed, 2 cancelled or paused, 3 timed out, -1 not dispatched. */
  private static int dispatch(AccessibilityService service, int calm, GestureDescription gesture, long timeoutMs) {
    final AtomicInteger outcome = new AtomicInteger(0);
    final CountDownLatch latch = new CountDownLatch(1);
    AccessibilityService.GestureResultCallback callback = new AccessibilityService.GestureResultCallback() {
      @Override
      public void onCompleted(GestureDescription gestureDescription) {
        outcome.set(1);
        latch.countDown();
      }

      @Override
      public void onCancelled(GestureDescription gestureDescription) {
        outcome.set(2);
        latch.countDown();
      }
    };
    boolean sent;
    try {
      if (calm != PhoneControlReceiver.pauses()) return 2;
      sent = service.dispatchGesture(gesture, callback, new Handler(Looper.getMainLooper()));
    } catch (Exception e) {
      return -1;
    }
    if (!sent) return -1;
    try {
      if (!latch.await(timeoutMs, TimeUnit.MILLISECONDS)) return 3;
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return 3;
    }
    return outcome.get();
  }
}
