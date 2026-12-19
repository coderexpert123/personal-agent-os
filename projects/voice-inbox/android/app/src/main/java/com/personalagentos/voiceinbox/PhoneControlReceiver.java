package com.personalagentos.voiceinbox;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.text.StaticLayout;
import android.text.TextPaint;
import android.util.Log;
import android.util.TypedValue;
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
 * the phone 2026-12-16), and the accessibility layer is gone whenever the
 * dictation service is off. The same session can ask for the screen as text
 * ("read", see PhoneScreenReader). State lives in this process (kept alive by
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
  /** The banner's second line reads "waiting" instead of the purpose (no command for a while). */
  private static boolean waitingShown = false;
  private static int edge = Gravity.TOP;
  /** Live voice control (LiveModeService) holds the session: no banner, its words are LiveCaption's. */
  private static boolean heldByLive = false;
  private static final int GROUND = Color.rgb(156, 39, 16);
  /** How long to wait for the banner to arrive where it was sent. */
  private static final long MOVE_LIMIT_MS = 1000;

  /** One window of the banner and the context it was added through. */
  private static final class Layer {
    final Context host;
    final View view;
    final TextView purpose;
    final TextView title;
    final GradientDrawable ground = new GradientDrawable();
    final WindowManager.LayoutParams params;

    Layer(Context host, int type, String windowTitle) {
      this.host = host;
      purpose = new FitText(host);
      title = new TextView(host);
      view = build(host, purpose, title, ground);
      title.setText(R.string.phone_control_title);
      ground.setColor(GROUND);
      params = new WindowManager.LayoutParams(
          WindowManager.LayoutParams.MATCH_PARENT,
          WindowManager.LayoutParams.WRAP_CONTENT,
          type,
          WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
              | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
              | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON,
          PixelFormat.TRANSLUCENT);
      params.setTitle(windowTitle);
      // Both layers must land on the same spot. The top one sits above the
      // system bars, so Android never moves it clear of them; the camera cutout
      // is the only inset both follow (measured on the phone, held sideways).
      if (Build.VERSION.SDK_INT >= 30) {
        params.setFitInsetsTypes(WindowInsets.Type.displayCutout());
      }
      params.gravity = edge | Gravity.FILL_HORIZONTAL;
      purpose.setText(shownText());
      host.getSystemService(WindowManager.class).addView(view, params);
    }

    void refresh() {
      purpose.setText(shownText());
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

  /** No command for a while: the banner says it is waiting, until the next one comes. */
  private static final Runnable WAIT_CHECK = new Runnable() {
    @Override
    public void run() {
      long now = SystemClock.elapsedRealtime();
      if (!SESSION.bannerDue(now) || heldByLive) return;
      if (SESSION.waiting(now)) {
        waitingShown = true;
        showText();
      } else {
        MAIN.postDelayed(this, SESSION.waitingFrom() - now + 50);
      }
    }
  };

  private static String shownText() {
    return waitingShown ? PhoneControlSession.WAITING_TEXT : purposeText;
  }

  private static void showText() {
    if (base != null) base.purpose.setText(shownText());
    if (top != null) top.purpose.setText(shownText());
  }

  /** A command just came (start or beat): the purpose is back, and the wait is counted afresh. Main thread. */
  private static void commandCame() {
    MAIN.removeCallbacks(WAIT_CHECK);
    if (waitingShown) {
      waitingShown = false;
      showText();
    }
    MAIN.postDelayed(WAIT_CHECK, PhoneControlSession.WAITING_MS + 50);
  }

  @Override
  public void onReceive(Context context, Intent intent) {
    if (intent == null) return;
    String op = intent.getStringExtra("op");
    String sid = intent.getStringExtra("sid");
    long now = SystemClock.elapsedRealtime();
    if ("read".equals(op)) {
      read(sid);
      return;
    }
    if ("jev-key".equals(op)) {
      reply(PhoneJobRunner.storeKey(context.getApplicationContext(), intent.getStringExtra("key")));
      return;
    }
    if ("do".equals(op)) {
      String status = SESSION.status(sid, now);
      reply(PhoneControlSession.ACTIVE.equals(status)
          ? PhoneJobRunner.start(context.getApplicationContext(), sid, intent.getStringExtra("job")) : status);
      return;
    }
    if ("do-status".equals(op)) {
      reply(PhoneJobRunner.status(sid));
      return;
    }
    // Live voice control without a voice, for a check over adb: switched on, told something, switched off.
    if (op != null && op.startsWith("live-")) {
      reply(LiveModeService.overAdb(context.getApplicationContext(), op, intent.getStringExtra("text")));
      return;
    }
    if ("do-pointer".equals(op)) {
      reply(PhoneJobRunner.pointerDone(sid, intent.getStringExtra("id")));
      return;
    }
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
    if (PhoneControlSession.ACTIVE.equals(result) && ("start".equals(op) || "beat".equals(op))) commandCame();
    if (PhoneControlSession.ACTIVE.equals(result)) heldByLive = false; // the assistant's own session, with its banner
    if (SESSION.bannerDue(now) && !heldByLive) {
      if (!show(context.getApplicationContext(), intent.getStringExtra("purpose"),
          "bottom".equals(intent.getStringExtra("edge")))) {
        SESSION.end(sid);
        result = "no-overlay";
      }
    } else {
      hide();
    }
    if (isOrderedBroadcast() && PhoneControlSession.ACTIVE.equals(result) && !arrived()) {
      replyOnArrival(goAsync(), sid, now + MOVE_LIMIT_MS);
      return;
    }
    reply(result);
  }

  /**
   * "active" is the script's go-ahead to tap, so it must not come while the
   * banner still covers the button it was told to clear (or its own Stop would
   * take the tap). Without an arrival the answer is "not-moved": nothing is tapped.
   */
  private static void replyOnArrival(PendingResult pending, String sid, long limit) {
    MAIN.postDelayed(new Runnable() {
      @Override
      public void run() {
        long now = SystemClock.elapsedRealtime();
        String status = SESSION.status(sid, now);
        boolean active = PhoneControlSession.ACTIVE.equals(status);
        if (active && !arrived()) {
          if (now < limit) {
            MAIN.postDelayed(this, 16);
            return;
          }
          status = "not-moved";
        }
        pending.setResultData(status);
        pending.finish();
      }
    }, 16);
  }

  /**
   * The banner side of a phone step that came over the app's own link instead
   * of adb (PhoneRemote, 18 Dec 2026): the same session rules as onReceive.
   * A beat that finds the lease lapsed starts it again, as the script's own
   * guard does over adb; only Stop is final. Main thread only.
   */
  static String remoteBanner(Context context, String op, String sid, String purpose, boolean bottom) {
    long now = SystemClock.elapsedRealtime();
    String result;
    if ("start".equals(op)) {
      if (!Settings.canDrawOverlays(context)) return "no-overlay";
      result = SESSION.start(sid, now);
    } else if ("beat".equals(op)) {
      result = SESSION.beat(sid, now);
      if (PhoneControlSession.NONE.equals(result)) result = SESSION.start(sid, now);
    } else if ("end".equals(op)) {
      SESSION.end(sid);
      result = PhoneControlSession.NONE;
    } else {
      result = SESSION.status(sid, now);
    }
    if (PhoneControlSession.ACTIVE.equals(result) && ("start".equals(op) || "beat".equals(op))) commandCame();
    if (PhoneControlSession.ACTIVE.equals(result)) heldByLive = false;
    if (SESSION.bannerDue(now) && !heldByLive) {
      if (!show(context.getApplicationContext(), purpose, bottom)) {
        SESSION.end(sid);
        result = "no-overlay";
      }
    } else {
      hide();
    }
    return result;
  }

  /**
   * Live voice control's side of the session (LiveModeService, 18 Dec 2026): the same one
   * the assistant uses, so a job stops the moment its session is gone, but without the
   * banner. "start" opens it, or moves a running live one to a new id, which stops the job
   * of the old id; it never takes the phone from the assistant ("busy"). "beat" renews it.
   * Main thread only.
   */
  static String live(String op, String sid) {
    long now = SystemClock.elapsedRealtime();
    if ("end".equals(op)) {
      SESSION.end(sid);
      if (!SESSION.bannerDue(now)) heldByLive = false;
      return PhoneControlSession.NONE;
    }
    if (!"start".equals(op)) return SESSION.beat(sid, now);
    if (SESSION.bannerDue(now) && !heldByLive) return "busy";
    hide();
    heldByLive = true;
    return SESSION.start(sid, now);
  }

  /** The banner is laid out in the half of the screen it was last sent to. */
  private static boolean arrived() {
    Layer layer = top != null ? top : base;
    if (layer == null) return false;
    Rect spot = bannerSpot();
    if (spot.isEmpty() || layer.view.isLayoutRequested()) return false;
    Rect screen = new Rect();
    layer.view.getWindowVisibleDisplayFrame(screen);
    return (spot.centerY() > screen.centerY()) == (edge == Gravity.BOTTOM);
  }

  /** The screen as text, off the main thread. Stop pressed meanwhile wins over the text. */
  private void read(String sid) {
    if (!isOrderedBroadcast()) return;
    String status = SESSION.status(sid, SystemClock.elapsedRealtime());
    if (!PhoneControlSession.ACTIVE.equals(status)) {
      reply(status);
      return;
    }
    DictationAccessibilityService service = DictationAccessibilityService.INSTANCE;
    final Rect banner = bannerSpot();
    PendingResult pending = goAsync();
    // Named classes, not lambdas: build.ps1 compiles against android.jar alone.
    new Thread("phone-screen-read") {
      @Override
      public void run() {
        final String tree = PhoneScreenReader.read(service, banner);
        MAIN.post(new Runnable() {
          @Override
          public void run() {
            String after = SESSION.status(sid, SystemClock.elapsedRealtime());
            pending.setResultData(PhoneControlSession.ACTIVE.equals(after) ? tree : after);
            pending.finish();
          }
        });
      }
    }.start();
  }

  /**
   * For a job running on the phone (PhoneJobRunner, off the main thread): renews
   * the session as a beat from the script would, and says whether it may go on.
   */
  static String renewForJob(final String sid) {
    final String[] status = {PhoneControlSession.NONE};
    final java.util.concurrent.CountDownLatch done = new java.util.concurrent.CountDownLatch(1);
    MAIN.post(new Runnable() {
      @Override
      public void run() {
        status[0] = SESSION.beat(sid, SystemClock.elapsedRealtime());
        if (PhoneControlSession.ACTIVE.equals(status[0])) commandCame();
        done.countDown();
      }
    });
    try {
      if (!done.await(2, java.util.concurrent.TimeUnit.SECONDS)) return PhoneControlSession.NONE;
    } catch (InterruptedException e) {
      return PhoneControlSession.NONE;
    }
    return status[0];
  }

  /** bannerSpot() for a job off the main thread. */
  static Rect bannerArea() {
    final Rect[] spot = {new Rect()};
    final java.util.concurrent.CountDownLatch done = new java.util.concurrent.CountDownLatch(1);
    MAIN.post(new Runnable() {
      @Override
      public void run() {
        spot[0] = bannerSpot();
        done.countDown();
      }
    });
    try {
      done.await(2, java.util.concurrent.TimeUnit.SECONDS);
    } catch (InterruptedException e) {
      // an empty spot only means nothing under the banner counts as visible
    }
    return spot[0];
  }

  /** What this app has lying over other apps goes out of the way for one touch under it, and comes back. Any thread. */
  static void aside(final boolean on) {
    MAIN.post(new Runnable() {
      @Override
      public void run() {
        int how = on ? View.INVISIBLE : View.VISIBLE;
        if (top != null) top.view.setVisibility(how);
        if (base != null) base.view.setVisibility(how);
        DictationAccessibilityService service = DictationAccessibilityService.INSTANCE;
        if (service != null) service.bubbleAside(on);
      }
    });
  }

  /** Where the banner is on the screen right now; empty when it is not up. */
  private static Rect bannerSpot() {
    Rect spot = new Rect();
    Layer layer = top != null ? top : base;
    if (layer == null || layer.view.getVisibility() != View.VISIBLE) return spot;
    int[] at = new int[2];
    layer.view.getLocationOnScreen(at);
    spot.set(at[0], at[1], at[0] + layer.view.getWidth(), at[1] + layer.view.getHeight());
    return spot;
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
    if (!heldByLive && SESSION.bannerDue(SystemClock.elapsedRealtime())) showTop();
  }

  /** The dictation service is going away and takes its windows with it. */
  static void onServiceGone() {
    dropTop();
  }

  private static void hide() {
    MAIN.removeCallbacks(LEASE_CHECK);
    MAIN.removeCallbacks(WAIT_CHECK);
    waitingShown = false;
    dropTop();
    Layer gone = base;
    base = null;
    purposeText = "";
    if (gone != null) gone.remove();
  }

  /** Shows all of its text: smaller letters first, then more lines; never cut off. */
  private static final class FitText extends TextView {
    private static final int[] SIZES_SP = {13, 12, 11, 10};
    private static final int LINES = 2;

    FitText(Context host) {
      super(host);
      setTextSize(SIZES_SP[0]);
    }

    @Override
    protected void onMeasure(int widthSpec, int heightSpec) {
      int width = MeasureSpec.getSize(widthSpec) - getPaddingLeft() - getPaddingRight();
      if (MeasureSpec.getMode(widthSpec) != MeasureSpec.UNSPECIFIED && width > 0) {
        float fits = 0;
        for (int sp : SIZES_SP) {
          fits = TypedValue.applyDimension(
              TypedValue.COMPLEX_UNIT_SP, sp, getResources().getDisplayMetrics());
          TextPaint paint = new TextPaint(getPaint());
          paint.setTextSize(fits);
          CharSequence words = getText();
          if (StaticLayout.Builder.obtain(words, 0, words.length(), paint, width)
              .setBreakStrategy(getBreakStrategy()).build().getLineCount() <= LINES) break;
        }
        // Only on a real change: setting it always would ask for another layout forever.
        if (getTextSize() != fits) setTextSize(TypedValue.COMPLEX_UNIT_PX, fits);
      }
      super.onMeasure(widthSpec, heightSpec);
    }
  }

  private static View build(Context app, TextView purposeView, TextView title, GradientDrawable ground) {
    float d = app.getResources().getDisplayMetrics().density;
    int pad = Math.round(12 * d);
    LinearLayout row = new LinearLayout(app);
    row.setOrientation(LinearLayout.HORIZONTAL);
    row.setGravity(Gravity.CENTER_VERTICAL);
    row.setPadding(pad, pad / 2, pad / 2, pad / 2);
    row.setBackground(ground);

    LinearLayout words = new LinearLayout(app);
    words.setOrientation(LinearLayout.VERTICAL);
    title.setTextColor(Color.WHITE);
    title.setTextSize(15);
    title.setTypeface(null, android.graphics.Typeface.BOLD);
    words.addView(title);
    purposeView.setTextColor(Color.WHITE);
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
