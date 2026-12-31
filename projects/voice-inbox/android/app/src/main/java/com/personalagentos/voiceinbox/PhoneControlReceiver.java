package com.personalagentos.voiceinbox;

import android.app.KeyguardManager;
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
import android.widget.LinearLayout;
import android.widget.TextView;
import java.util.ArrayList;
import java.util.List;

/**
 * The "Assistant is using your phone" banner. Driven over adb by
 * scripts/phone_control.py with ordered broadcasts; the result data tells the
 * script whether it may go on ("active") or the person pressed Stop
 * ("stopped"). The receiver demands android.permission.DUMP from the sender,
 * which the adb shell holds and ordinary apps cannot get. While another request
 * has the phone, "queue" answers "waiting-N" and "start" answers "busy"; neither
 * touches the banner, which is the holder's.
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
  private static final int GROUND = Color.rgb(156, 39, 16);
  /** How long to wait for the banner to arrive where it was sent. */
  private static final long MOVE_LIMIT_MS = 1000;
  private static final String PAUSE_PREFS = "phone-control-pause";
  /** Only counted up: whoever moves the phone keeps the number it began with and stops when it differs. */
  private static volatile int pauses;
  /** Set once for each process, by restore. */
  private static Context app;
  /** The holder of the paused banner, also in PAUSE_PREFS. */
  private static String remembered = "";

  /** When a pause ends by itself, elapsedRealtime; 0 when there is none. */
  private static volatile long restUntil;

  static int pauses() {
    return pauses;
  }

  /** The person has paused, live mode or the assistant's own control. Any thread. */
  static boolean resting() {
    return SystemClock.elapsedRealtime() < restUntil;
  }

  /** After whatever may have ended a pause. Main thread. */
  private static void rested() {
    if (!paused()) restUntil = 0;
  }

  /** Main thread. */
  static boolean paused() {
    return SESSION.paused(SystemClock.elapsedRealtime());
  }

  private static void remember(String sid) {
    if (sid.equals(remembered)) return;
    remembered = sid;
    if (app != null) app.getSharedPreferences(PAUSE_PREFS, Context.MODE_PRIVATE).edit().putString("sid", sid).commit();
  }

  /**
   * A pause the last process was in is over for that session: it must not come back un-paused. The id stays until the
   * next pause puts its own there, as the app may be ended again. It holds nobody else up: every begin has a new one.
   */
  private static void restore(Context context) {
    if (app != null) return;
    app = context.getApplicationContext();
    android.content.SharedPreferences own = app.getSharedPreferences(PAUSE_PREFS, Context.MODE_PRIVATE);
    String sid = own.getString("sid", "");
    if (sid.isEmpty()) return;
    SESSION.lostInPause(sid);
  }

  /** The Pause sign or notification action. Main thread. */
  static void pauseByPerson(Context context) {
    long now = SystemClock.elapsedRealtime();
    if (!SESSION.bannerDue(now) || SESSION.paused(now)) return;
    pauses++;
    restUntil = now + PhoneControlSession.PAUSE_MS;
    SESSION.pause(now);
    if (SESSION.bannerShown(now)) {
      remember(SESSION.host(now));
      MAIN.removeCallbacks(WAIT_CHECK);
      waitingShown = false;
      rebuild(context);
    }
    LiveModeService.pausedByPerson();
  }

  /** The Go on sign or notification action. Main thread. */
  static void goOnByPerson(Context context) {
    long now = SystemClock.elapsedRealtime();
    if (!SESSION.paused(now)) {
      rested();
      if (!SESSION.bannerDue(now)) hide();
      return;
    }
    int cannot = LiveModeService.cannotGoOn(context);
    if (cannot != 0) {
      android.widget.Toast.makeText(context, cannot, android.widget.Toast.LENGTH_LONG).show();
      return;
    }
    boolean mine = !SESSION.byLive();
    SESSION.goOn(now);
    rested();
    remember("");
    if (SESSION.bannerShown(now)) {
      rebuild(context);
      commandCame();
    } else if (mine) {
      hide();
    }
    LiveModeService.goneOnByPerson();
  }

  /** Both layers anew, in the look of the present state. */
  private static void rebuild(Context context) {
    dropTop();
    if (base != null) base.remove();
    base = null;
    boolean up = show(context.getApplicationContext(), null, edge == Gravity.BOTTOM);
    if (!up) Log.w(TAG, "phone control banner not rebuilt");
  }

  /** One window of the banner and the context it was added through. */
  private static final class Layer {
    final Context host;
    final View view;
    final TextView purpose;
    final TextView title;
    final GradientDrawable ground = new GradientDrawable();
    final WindowManager.LayoutParams params;
    final boolean paused;

    Layer(Context host, int type, String windowTitle) {
      this.host = host;
      purpose = new FitText(host);
      title = new TextView(host);
      paused = paused();
      if (paused) {
        view = PhoneControlIcons.pill(host, ground, goOnButton(host), stopButton(host));
      } else {
        view = build(host, purpose, title, ground);
        title.setText(R.string.phone_control_title);
        ground.setColor(GROUND);
      }
      params = new WindowManager.LayoutParams(
          paused ? WindowManager.LayoutParams.WRAP_CONTENT : WindowManager.LayoutParams.MATCH_PARENT,
          WindowManager.LayoutParams.WRAP_CONTENT,
          type,
          WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
              | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
              | (paused ? 0 : WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON),
          PixelFormat.TRANSLUCENT);
      params.setTitle(windowTitle);
      // Both layers must land on the same spot. The top one sits above the
      // system bars, so Android never moves it clear of them; the camera cutout
      // is the only inset both follow (measured on the phone, held sideways).
      if (Build.VERSION.SDK_INT >= 30) {
        params.setFitInsetsTypes(WindowInsets.Type.displayCutout());
      }
      params.gravity = gravity();
      purpose.setText(shownText());
      host.getSystemService(WindowManager.class).addView(view, params);
    }

    void refresh() {
      purpose.setText(shownText());
      int gravity = gravity();
      if (params.gravity == gravity) return;
      params.gravity = gravity;
      host.getSystemService(WindowManager.class).updateViewLayout(view, params);
    }

    /** Paused, it stands at the top whatever the edge, clear of the keyboard. */
    private int gravity() {
      return paused ? Gravity.TOP | Gravity.CENTER_HORIZONTAL : edge | Gravity.FILL_HORIZONTAL;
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
      if (!SESSION.bannerDue(now) || SESSION.byLive() || SESSION.paused(now)) return;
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
    restore(context);
    if (intent == null) return;
    String op = intent.getStringExtra("op");
    String sid = intent.getStringExtra("sid");
    long now = SystemClock.elapsedRealtime();
    boolean looks = "look".equals(intent.getStringExtra("for"));
    if ("read".equals(op)) {
      read(sid, looks);
      return;
    }
    if ("jev-key".equals(op)) {
      reply(PhoneJobRunner.storeKey(context.getApplicationContext(), intent.getStringExtra("key")));
      return;
    }
    if ("looked".equals(op)) {
      reply(SESSION.looked(sid, now));
      return;
    }
    if ("paused-for".equals(op)) {
      reply(SESSION.pausedFor(sid, now));
      return;
    }
    if ("do".equals(op)) {
      String status = SESSION.status(sid, now);
      if (PhoneControlSession.ACTIVE.equals(status)) {
        status = PhoneJobRunner.start(context.getApplicationContext(), sid, intent.getStringExtra("job"));
        if ("started".equals(status)) SESSION.looked(sid, now);
      }
      reply(status);
      return;
    }
    if ("do-status".equals(op)) {
      reply(PhoneJobRunner.status(sid));
      return;
    }
    // Live voice control without a voice, for a check over adb: switched on, told something, switched off.
    if (op != null && op.startsWith("live-")) {
      if ("live-end".equals(op) && sid != null && !sid.isEmpty() && SESSION.heldByOther(sid, now)) {
        reply(PhoneControlSession.BUSY); // that live mode is someone else's
        return;
      }
      String answer = LiveModeService.overAdb(context.getApplicationContext(), op, intent.getStringExtra("text"));
      if ("live-say".equals(op) && "ok".equals(answer)) SESSION.looked(sid, now);
      reply(answer);
      return;
    }
    if ("do-pointer".equals(op)) {
      reply(PhoneJobRunner.pointerDone(sid, intent.getStringExtra("id")));
      return;
    }
    String result;
    if ("start".equals(op) || "queue".equals(op)) {
      result = ask(context, op, sid, now);
    } else if ("beat".equals(op)) {
      result = SESSION.beat(sid, now);
    } else if ("end".equals(op)) {
      result = end(sid, now);
    } else {
      result = SESSION.status(sid, now);
    }
    boolean active = PhoneControlSession.ACTIVE.equals(result);
    if (active && ("start".equals(op) || "queue".equals(op) || "beat".equals(op))) commandCame();
    if (active && ("start".equals(op) || "beat".equals(op))) touchMayCome();
    if (SESSION.bannerShown(now)) {
      // Only the holder's call touches the banner.
      if (active && !show(context.getApplicationContext(), intent.getStringExtra("purpose"),
          "bottom".equals(intent.getStringExtra("edge")))) {
        SESSION.end(sid);
        result = "no-overlay";
      }
    } else {
      hide();
    }
    if (!"queue".equals(op) && !"end".equals(op)) result = SESSION.said(result, sid, looks);
    if (isOrderedBroadcast() && PhoneControlSession.ACTIVE.equals(result) && !arrived()) {
      replyOnArrival(goAsync(), sid, looks, now + MOVE_LIMIT_MS);
      return;
    }
    reply(result);
  }

  /** A request for the phone, "start" or "queue", over either link. Main thread only. */
  private static String ask(Context context, String op, String sid, long now) {
    if (!Settings.canDrawOverlays(context)) return "no-overlay";
    SESSION.liveBusy(LiveModeService.busyForPerson());
    if ("start".equals(op)) return SESSION.start(sid, now);
    KeyguardManager keyguard = context.getSystemService(KeyguardManager.class);
    if (keyguard != null && keyguard.isKeyguardLocked()
        && !PhoneControlSession.STOPPED.equals(SESSION.status(sid, now))) {
      SESSION.keepPlace(sid, now);
      return "locked";
    }
    return SESSION.queue(sid, now);
  }

  /** "none", or "busy" when the banner still up is another request's. */
  private static String end(String sid, long now) {
    SESSION.end(sid);
    return SESSION.bannerShown(now) ? PhoneControlSession.BUSY : PhoneControlSession.NONE;
  }

  /**
   * "active" is the script's go-ahead to tap, so it must not come while the
   * banner still covers the button it was told to clear (or its own Stop would
   * take the tap). Without an arrival the answer is "not-moved": nothing is tapped.
   */
  private static void replyOnArrival(PendingResult pending, String sid, boolean looks, long limit) {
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
        status = SESSION.said(status, sid, looks);
        // The touch follows this answer, not the broadcast it answers: the moment is counted from here.
        if (PhoneControlSession.ACTIVE.equals(status)) touchMayCome();
        pending.setResultData(status);
        pending.finish();
      }
    }, 16);
  }

  /**
   * The banner side of a phone step that came over the app's own link instead
   * of adb (PhoneRemote, 18 Dec 2026): the same session rules as onReceive.
   * A beat that finds the lease lapsed starts it again, as the script's own
   * guard does over adb, unless someone else has the phone or is next; only Stop is
   * final. Main thread only.
   */
  static String remoteBanner(Context context, String op, String sid, String purpose, boolean bottom) {
    restore(context);
    long now = SystemClock.elapsedRealtime();
    String result;
    if ("held-by-other".equals(op)) {
      return SESSION.heldByOther(sid, now) ? PhoneControlSession.BUSY : PhoneControlSession.NONE;
    }
    if ("must-look".equals(op)) return SESSION.said(SESSION.status(sid, now), sid, false);
    if ("looked".equals(op)) return SESSION.looked(sid, now);
    if ("paused-for".equals(op)) return SESSION.pausedFor(sid, now);
    if ("start".equals(op) || "queue".equals(op)) {
      result = ask(context, op, sid, now);
    } else if ("beat".equals(op)) {
      result = SESSION.beat(sid, now);
      if (PhoneControlSession.NONE.equals(result)) result = ask(context, "start", sid, now);
    } else if ("end".equals(op)) {
      result = end(sid, now);
    } else {
      result = SESSION.status(sid, now);
    }
    boolean active = PhoneControlSession.ACTIVE.equals(result);
    if (active && ("start".equals(op) || "queue".equals(op) || "beat".equals(op))) commandCame();
    if (SESSION.bannerShown(now)) {
      if (active && !show(context.getApplicationContext(), purpose, bottom)) {
        SESSION.end(sid);
        result = "no-overlay";
      }
    } else {
      hide();
    }
    return result;
  }

  /**
   * Live voice control's side of the session (LiveModeService, 18 Dec 2026): the same one the
   * assistant uses, so a job stops the moment its session is gone. host is the assistant's
   * session that handed the phone over (handOffHost), or empty. "start" takes a first or a new
   * id, which stops the job of the old one; the rules are PhoneControlSession.liveStart.
   * Main thread only.
   */
  static String live(String op, String host, String sid) {
    long now = SystemClock.elapsedRealtime();
    if ("end".equals(op)) {
      SESSION.liveEnd(sid);
      rested();
      return PhoneControlSession.NONE;
    }
    if (!"start".equals(op)) return SESSION.liveBeat(sid, now);
    String result = SESSION.liveStart(host, sid, now);
    if (PhoneControlSession.ACTIVE.equals(result) && SESSION.byLive()) hide();
    return result;
  }

  /** The assistant's session that is on now, or empty. Main thread only. */
  static String handOffHost() {
    return SESSION.host(SystemClock.elapsedRealtime());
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
  private void read(String sid, boolean looks) {
    if (!isOrderedBroadcast()) return;
    String status = SESSION.said(SESSION.status(sid, SystemClock.elapsedRealtime()), sid, looks);
    if (!PhoneControlSession.ACTIVE.equals(status)) {
      reply(status);
      return;
    }
    DictationAccessibilityService service = DictationAccessibilityService.INSTANCE;
    final List<Rect> over = spots(bannerSpot(), false);
    PendingResult pending = goAsync();
    final int calm = pauses;
    // Named classes, not lambdas: build_app.mjs compiles against android.jar alone.
    new Thread("phone-screen-read") {
      @Override
      public void run() {
        final String tree = PhoneScreenReader.read(service, over);
        MAIN.post(new Runnable() {
          @Override
          public void run() {
            String after = SESSION.status(sid, SystemClock.elapsedRealtime());
            // Paused and gone on during the read: the text is from before.
            if (PhoneControlSession.ACTIVE.equals(after) && calm != pauses) after = PhoneControlSession.LOOK_FIRST;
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

  /**
   * Where windows of ours lie over the app, the banner first, then live mode's floating notes (27 Dec 2026), for a job
   * off the main thread. forTouch: what a finger would hit, which a note that lets touches through is not.
   */
  static List<Rect> ourAreas(final boolean forTouch) {
    final List<Rect> areas = new ArrayList<Rect>();
    final java.util.concurrent.CountDownLatch done = new java.util.concurrent.CountDownLatch(1);
    MAIN.post(new Runnable() {
      @Override
      public void run() {
        areas.addAll(spots(bannerSpot(), forTouch));
        done.countDown();
      }
    });
    try {
      // Nothing only means that nothing under our windows counts as visible.
      if (!done.await(2, java.util.concurrent.TimeUnit.SECONDS)) return new ArrayList<Rect>();
    } catch (InterruptedException e) {
      return new ArrayList<Rect>();
    }
    return areas;
  }

  /** Main thread. */
  private static List<Rect> spots(Rect banner, boolean forTouch) {
    List<Rect> out = new ArrayList<Rect>();
    out.add(banner);
    Rect live = LiveControls.spot();
    if (!live.isEmpty()) out.add(live);
    LivePanelDeck deck = LivePanelDeck.peek();
    if (deck != null) out.addAll(deck.areas(forTouch));
    return out;
  }

  /** What this app has lying over other apps goes out of the way for one touch under it, and comes back. Any thread. */
  static void aside(final boolean on) {
    MAIN.post(new Runnable() {
      @Override
      public void run() {
        int how = on ? View.INVISIBLE : View.VISIBLE;
        if (top != null) top.view.setVisibility(how);
        if (base != null) base.view.setVisibility(how);
        LiveControls.aside(on);
        DictationAccessibilityService service = DictationAccessibilityService.INSTANCE;
        if (service != null) service.bubbleAside(on);
        LivePanelDeck deck = LivePanelDeck.peek();
        if (deck != null) deck.aside(on);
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
    // A window of the other look, left by a pause that ran out, is not kept.
    if (base != null && base.paused != paused()) {
      dropTop();
      base.remove();
      base = null;
    }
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
    tellNotes();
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
    if (SESSION.bannerShown(SystemClock.elapsedRealtime())) showTop();
    LivePanelDeck deck = LivePanelDeck.peek();
    if (deck != null) deck.hostChanged();
  }

  /** The dictation service is going away and takes its windows with it. */
  static void onServiceGone() {
    dropTop();
    LivePanelDeck deck = LivePanelDeck.peek();
    if (deck != null) deck.hostGone();
  }

  private static void hide() {
    rested();
    MAIN.removeCallbacks(LEASE_CHECK);
    MAIN.removeCallbacks(WAIT_CHECK);
    waitingShown = false;
    remember("");
    dropTop();
    Layer gone = base;
    base = null;
    purposeText = "";
    if (gone != null) gone.remove();
    tellNotes();
  }

  /**
   * A floating note was just put up, over everything that was there: the banner goes back above it, so that a note
   * never lies over its Stop (27 Dec 2026). Only the top layer can be under a note. Main thread.
   */
  static void bannerOnTop() {
    if (top == null) return;
    // Standing aside for a touch, it comes back standing aside.
    int how = top.view.getVisibility();
    dropTop();
    showTop();
    if (top != null) top.view.setVisibility(how);
  }

  /**
   * Every move of the computer's asks about the session right before it touches (phone_control.py, banner_guard),
   * so this is where live mode's floating notes learn to step out of its way (27 Dec 2026). Main thread.
   */
  private static void touchMayCome() {
    LivePanelDeck deck = LivePanelDeck.peek();
    if (deck != null) deck.touchComing();
  }

  /** The assistant has the phone. Main thread. */
  static boolean bannerUp() {
    return base != null && !paused();
  }

  private static void tellNotes() {
    LivePanelDeck deck = LivePanelDeck.peek();
    if (deck != null) deck.bannerChanged();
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
    row.setPadding(pad, pad / 2, pad / 2, pad / 2); // 6 dp on the right of the signs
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

    row.addView(PhoneControlIcons.button(app, R.drawable.phone_pause, R.string.phone_control_pause,
        new View.OnClickListener() {
          @Override
          public void onClick(View v) {
            pauseByPerson(v.getContext());
          }
        }));
    row.addView(stopButton(app));
    return row;
  }

  private static View goOnButton(Context host) {
    return PhoneControlIcons.button(host, R.drawable.phone_play, R.string.phone_control_go_on,
        new View.OnClickListener() {
          @Override
          public void onClick(View v) {
            goOnByPerson(v.getContext());
          }
        });
  }

  private static View stopButton(Context host) {
    return PhoneControlIcons.button(host, R.drawable.phone_stop, R.string.phone_control_stop,
        new View.OnClickListener() {
          @Override
          public void onClick(View v) {
            SESSION.stopByPerson();
            hide();
            LiveModeService.stoppedByPerson(); // live mode working under this session goes off at once
          }
        });
  }
}
