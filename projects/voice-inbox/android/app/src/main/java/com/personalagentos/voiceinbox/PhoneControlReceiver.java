package com.personalagentos.voiceinbox;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * The "Assistant is using your phone" banner. Driven over adb by
 * scripts/phone_control.py with ordered broadcasts; the result data tells the
 * script whether it may go on ("active") or the person pressed Stop
 * ("stopped"). The receiver demands android.permission.DUMP from the sender,
 * which the adb shell holds and ordinary apps cannot get.
 *
 * The banner has two layers in the same place, each with a working Stop:
 * an application overlay, and an accessibility overlay on top of it whenever
 * the dictation service is connected. Each covers the other's gap. Android
 * hides application overlays on Settings and other protected screens (seen on
 * the phone 2026-12-16), and uiautomator suspends accessibility services while
 * it reads the screen. State lives in this process (kept alive by
 * NotificationService) and only on the main thread.
 */
public class PhoneControlReceiver extends BroadcastReceiver {

  private static final String TAG = "VoiceInbox";
  /** The script looks for this window title to prove the banner is really up. */
  static final String WINDOW_TITLE = "PaPhoneControlBanner";
  static final String TOP_WINDOW_TITLE = WINDOW_TITLE + "Top";

  private static final PhoneControlSession SESSION = new PhoneControlSession();
  private static final Handler MAIN = new Handler(Looper.getMainLooper());
  private static Layer base;
  private static Layer top;
  private static String purposeText = "";
  private static int edge = Gravity.TOP;

  /** One window of the banner and the context it was added through. */
  private static final class Layer {
    final Context host;
    final View view;
    final TextView purpose;
    final WindowManager.LayoutParams params;

    Layer(Context host, int type, String title) {
      this.host = host;
      purpose = new TextView(host);
      view = build(host, purpose);
      params = new WindowManager.LayoutParams(
          WindowManager.LayoutParams.MATCH_PARENT,
          WindowManager.LayoutParams.WRAP_CONTENT,
          type,
          WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
              | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
              | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON,
          PixelFormat.TRANSLUCENT);
      params.setTitle(title);
      // Both layers must land on the same spot. The top one sits above the
      // system bars, so Android never moves it clear of them; the camera cutout
      // is the only inset both follow (measured on the phone, held sideways).
      if (Build.VERSION.SDK_INT >= 30) {
        params.setFitInsetsTypes(WindowInsets.Type.displayCutout());
      }
      params.gravity = edge | Gravity.FILL_HORIZONTAL;
      purpose.setText(purposeText);
      host.getSystemService(WindowManager.class).addView(view, params);
    }

    void refresh() {
      purpose.setText(purposeText);
      int gravity = edge | Gravity.FILL_HORIZONTAL;
      if (params.gravity == gravity) return;
      params.gravity = gravity;
      host.getSystemService(WindowManager.class).updateViewLayout(view, params);
    }

    void remove() {
      try {
        host.getSystemService(WindowManager.class).removeViewImmediate(view);
      } catch (Exception e) {
        Log.w(TAG, "phone control banner removal failed", e);
      }
    }
  }

  private static final Runnable LEASE_CHECK = new Runnable() {
    @Override
    public void run() {
      long now = SystemClock.elapsedRealtime();
      if (SESSION.bannerDue(now)) {
        MAIN.postDelayed(this, SESSION.leaseUntil() - now + 50);
      } else {
        hide();
      }
    }
  };

  @Override
  public void onReceive(Context context, Intent intent) {
    if (intent == null) return;
    String op = intent.getStringExtra("op");
    String sid = intent.getStringExtra("sid");
    long now = SystemClock.elapsedRealtime();
    String result;
    if ("start".equals(op)) {
      if (!Settings.canDrawOverlays(context)) {
        reply("no-overlay");
        return;
      }
      result = SESSION.start(sid, now);
    } else if ("beat".equals(op)) {
      result = SESSION.beat(sid, now);
    } else if ("end".equals(op)) {
      SESSION.end(sid);
      result = PhoneControlSession.NONE;
    } else {
      result = SESSION.status(sid, now);
    }
    if (SESSION.bannerDue(now)) {
      if (!show(context.getApplicationContext(), intent.getStringExtra("purpose"),
          "bottom".equals(intent.getStringExtra("edge")))) {
        SESSION.end(sid);
        result = "no-overlay";
      }
    } else {
      hide();
    }
    reply(result);
  }

  private void reply(String data) {
    if (isOrderedBroadcast()) setResultData(data);
  }

  private static boolean show(Context app, String purpose, boolean bottom) {
    if (purpose != null && !purpose.isEmpty()) purposeText = purpose;
    edge = bottom ? Gravity.BOTTOM : Gravity.TOP;
    try {
      if (base == null) {
        base = new Layer(app, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY, WINDOW_TITLE);
      } else {
        base.refresh();
      }
    } catch (Exception e) {
      Log.w(TAG, "phone control banner failed", e);
      hide();
      return false;
    }
    showTop();
    MAIN.removeCallbacks(LEASE_CHECK);
    MAIN.post(LEASE_CHECK);
    return true;
  }

  /** The layer protected screens cannot hide. The script checks what is visible. */
  private static void showTop() {
    DictationAccessibilityService service = DictationAccessibilityService.INSTANCE;
    if (top != null && top.host != service) dropTop();
    if (service == null) return;
    try {
      if (top == null) {
        top = new Layer(service, WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            TOP_WINDOW_TITLE);
      } else {
        top.refresh();
      }
    } catch (Exception e) {
      Log.w(TAG, "phone control top banner failed", e);
      dropTop();
    }
  }

  private static void dropTop() {
    Layer gone = top;
    top = null;
    if (gone != null) gone.remove();
  }

  /** The dictation service (re)connected: put the top layer back if a session is on. */
  static void onServiceReady() {
    if (SESSION.bannerDue(SystemClock.elapsedRealtime())) showTop();
  }

  /** The dictation service is going away and takes its windows with it. */
  static void onServiceGone() {
    dropTop();
  }

  private static void hide() {
    MAIN.removeCallbacks(LEASE_CHECK);
    dropTop();
    Layer gone = base;
    base = null;
    purposeText = "";
    if (gone != null) gone.remove();
  }

  private static View build(Context app, TextView purposeView) {
    float d = app.getResources().getDisplayMetrics().density;
    int pad = Math.round(12 * d);
    LinearLayout row = new LinearLayout(app);
    row.setOrientation(LinearLayout.HORIZONTAL);
    row.setGravity(Gravity.CENTER_VERTICAL);
    row.setPadding(pad, pad / 2, pad / 2, pad / 2);
    GradientDrawable ground = new GradientDrawable();
    ground.setColor(Color.rgb(156, 39, 16));
    row.setBackground(ground);

    LinearLayout words = new LinearLayout(app);
    words.setOrientation(LinearLayout.VERTICAL);
    TextView title = new TextView(app);
    title.setText(R.string.phone_control_title);
    title.setTextColor(Color.WHITE);
    title.setTextSize(15);
    title.setTypeface(null, android.graphics.Typeface.BOLD);
    words.addView(title);
    purposeView.setTextColor(Color.WHITE);
    purposeView.setTextSize(13);
    purposeView.setMaxLines(2);
    words.addView(purposeView);
    row.addView(words, new LinearLayout.LayoutParams(
        0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

    Button stop = new Button(app);
    stop.setText(R.string.phone_control_stop);
    stop.setOnClickListener(new View.OnClickListener() {
      @Override
      public void onClick(View v) {
        SESSION.stopByPerson();
        hide();
      }
    });
    row.addView(stop);
    return row;
  }
}
