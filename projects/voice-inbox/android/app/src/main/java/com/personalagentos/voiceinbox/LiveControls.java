package com.personalagentos.voiceinbox;

import android.content.Context;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.widget.LinearLayout;

/**
 * Pause and Stop of live mode's own session, which has no banner: two signs low on the screen while it works. Paused,
 * "Paused" with Go on and Stop at the top, clear of the keyboard the person may be using. A window of its own, as the
 * caption lets every touch through. Main thread only.
 */
final class LiveControls {

  private static final String TAG = "VoiceInbox";
  static final String WINDOW_TITLE = "PaLiveControls";

  /** The one that is up, or null. */
  private static LiveControls now;

  private final DictationAccessibilityService host;
  private final boolean paused;
  private final View view;
  private final WindowManager.LayoutParams params;

  private LiveControls(DictationAccessibilityService service, boolean paused) {
    host = service;
    this.paused = paused;
    view = paused ? pill(service) : signs(service);
    params = new WindowManager.LayoutParams(
        WindowManager.LayoutParams.WRAP_CONTENT,
        WindowManager.LayoutParams.WRAP_CONTENT,
        WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
        PixelFormat.TRANSLUCENT);
    params.setTitle(WINDOW_TITLE);
    // Counted from the screen's own edge, as the banner is.
    if (Build.VERSION.SDK_INT >= 30) params.setFitInsetsTypes(WindowInsets.Type.displayCutout());
    params.gravity = (paused ? Gravity.TOP : Gravity.BOTTOM) | Gravity.CENTER_HORIZONTAL;
    params.y = paused ? 0 : Math.round(56 * service.getResources().getDisplayMetrics().density);
    service.getSystemService(WindowManager.class).addView(view, params);
  }

  /** Puts the window up, changes it or takes it down. */
  static void update(DictationAccessibilityService service, boolean show, boolean paused) {
    if (now != null && (!show || now.host != service || now.paused != paused)) {
      LiveControls gone = now;
      now = null;
      gone.remove();
    }
    if (!show || service == null || now != null) return;
    try {
      now = new LiveControls(service, paused);
    } catch (RuntimeException e) {
      Log.w(TAG, "live mode controls: " + e.getClass().getSimpleName());
    }
  }

  /** Its place on the screen; empty when it is not up or not visible. */
  static Rect spot() {
    Rect spot = new Rect();
    if (now == null || now.view.getVisibility() != View.VISIBLE) return spot;
    int[] at = new int[2];
    now.view.getLocationOnScreen(at);
    spot.set(at[0], at[1], at[0] + now.view.getWidth(), at[1] + now.view.getHeight());
    return spot;
  }

  /** Out of the way for one touch under it, and back. */
  static void aside(boolean on) {
    if (now != null) now.view.setVisibility(on ? View.INVISIBLE : View.VISIBLE);
  }

  /** Above what was put up since. */
  static void raise() {
    if (now == null) return;
    try {
      WindowManager windows = now.host.getSystemService(WindowManager.class);
      windows.removeViewImmediate(now.view);
      windows.addView(now.view, now.params);
    } catch (RuntimeException e) {
      Log.w(TAG, "live mode controls raise: " + e.getClass().getSimpleName());
      now = null;
    }
  }

  private void remove() {
    try {
      host.getSystemService(WindowManager.class).removeViewImmediate(view);
    } catch (RuntimeException e) {
      Log.w(TAG, "live mode controls removal: " + e.getClass().getSimpleName());
    }
  }

  private static View pill(final Context host) {
    return PhoneControlIcons.pill(host, new GradientDrawable(),
        PhoneControlIcons.button(host, R.drawable.phone_play, R.string.phone_control_go_on, new View.OnClickListener() {
          @Override
          public void onClick(View v) {
            PhoneControlReceiver.goOnByPerson(host);
          }
        }), stop(host));
  }

  private static View signs(final Context host) {
    float d = host.getResources().getDisplayMetrics().density;
    LinearLayout row = new LinearLayout(host);
    row.setOrientation(LinearLayout.HORIZONTAL);
    GradientDrawable ground = new GradientDrawable();
    ground.setColor(0xCC060B1A);
    ground.setCornerRadius(27 * d);
    row.setBackground(ground);
    int side = Math.round(6 * d), high = Math.round(3 * d), size = Math.round(48 * d);
    row.setPadding(side, high, side, high);
    row.addView(PhoneControlIcons.button(host, R.drawable.phone_pause, R.string.phone_control_pause, new View.OnClickListener() {
      @Override
      public void onClick(View v) {
        PhoneControlReceiver.pauseByPerson(host);
      }
    }), new LinearLayout.LayoutParams(size, size));
    row.addView(stop(host), new LinearLayout.LayoutParams(size, size));
    return row;
  }

  private static View stop(Context host) {
    return PhoneControlIcons.button(host, R.drawable.phone_stop, R.string.phone_control_stop, new View.OnClickListener() {
      @Override
      public void onClick(View v) {
        LiveModeService.stoppedByPerson();
      }
    });
  }
}
