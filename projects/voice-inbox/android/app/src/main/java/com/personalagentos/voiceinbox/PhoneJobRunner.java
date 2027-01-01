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
 *
 * Every move a hand can make (operator, 18 Dec 2026). What a node can do itself
 * is done on the node: press and hold, a sideways scroll of a pager or carousel,
 * a slider's step; home, recent apps, notifications and quick settings are the
 * service's own global actions. A real finger gesture (a swipe across a panel
 * or a map, a pull to refresh, a drag) is NOT made here: that needs
 * canPerformGestures, part of the screen-reader signature banks reacted to
 * (A11yManifestPinTest). The job asks for it in its progress ("pointer"), the
 * computer watching over adb makes it with the phone's own input command and
 * answers "do-pointer". Without that watcher (a job over the app's own link) the
 * list or page under the swipe scrolls itself instead (listSwipe), and only a move
 * nothing on screen can make by itself is handed back.
 *
 * The running summary (operator, 18 Dec 2026): every five actions the action
 * lines go to the assistant's server (PhoneRemote.summary), which asks a small
 * model; the job never waits for it, and uses the newest one that has come.
 */
final class PhoneJobRunner {

  private static final String TAG = "VoiceInbox";
  private static final String JEV_URL = "https://api.typesafe.ai/v1/systemone";
  private static final String PREFS = "phone-steps";
  private static final String KEY_ALIAS = "pa-jev-key";

  private static final Object LOCK = new Object();

  /** Until when a running live-mode job waits before its next move, while words said meanwhile are judged. */
  static volatile long heldUntil = 0;

  static void holdFor(long ms) {
    heldUntil = SystemClock.elapsedRealtime() + ms;
  }

  static void release() {
    heldUntil = 0;
  }
  private static Job current;

  /** How long the computer has to make a finger gesture the job asked for. */
  private static final long POINTER_WAIT_MS = 8000;
  private static final long FIELD_READY_MS = 300;
  /** After a press made as a move of its own, before the screen is looked at. */
  private static final long PRESS_REST_MS = 400;

  private static final class Job {
    final String sid;
    final Map<String, Object> progress = new LinkedHashMap<String, Object>();
    volatile Map<String, Object> result;
    final long began = SystemClock.elapsedRealtime();
    /** Where the time went (27 Dec 2026). Only the thread that works the job adds to it. */
    final PhoneSteps.Spent spent = new PhoneSteps.Spent(new PhoneSteps.Spent.Clock() {
      @Override
      public long now() {
        return SystemClock.elapsedRealtime();
      }
    });
    /** The computer watching this job makes finger gestures for it (adb only). */
    volatile boolean pointer;
    /** For live mode only: see PhoneSteps.Phone. */
    boolean stopsAtPin, fullAccess, keepsOut;
    /** The server lets this job cut a wait short where the screen is clearly another one (1 Jan 2027). */
    boolean brisk;
    /** How often it did, how much time that left out, and whether the first look needed no second read. */
    int waitsCut;
    long waitsCutMs;
    int looksShort;
    boolean looked;
    /** The assistant that sent the job over the app's link; null over adb and in live mode. */
    PhoneRemote.Server from;
    /** Live mode with full access: makes a real touch, over the computer's link to this phone. */
    Finger finger;
    /** The count of pauses when it began: one more, and it is over for good. */
    final int born = PhoneControlReceiver.pauses();
    volatile int pointerAsked = 0;
    volatile int pointerDone = 0;
    /** A picture for words just said is no move: it does not wait for those very words to be judged. */
    boolean unheld;

    Job(String sid) {
      this.sid = sid;
    }
  }

  /** A real finger, made by the computer for live mode: "done", "unsure" when it was sent and no answer came, or "no-link". */
  interface Finger {
    String make(String kind, int x1, int y1, int x2, int y2, int ms, String text);
  }

  /** The computer made finger gesture number id for the job of this session. "ok", or "job-none". */
  static String pointerDone(String sid, String id) {
    Job job;
    synchronized (LOCK) {
      job = current;
    }
    if (job == null || !job.sid.equals(sid) || job.result != null) return "job-none";
    try {
      job.pointerDone = Math.max(job.pointerDone, Integer.parseInt(String.valueOf(id).trim()));
    } catch (NumberFormatException e) {
      return "job-none";
    }
    return "ok";
  }

  private PhoneJobRunner() {}

  // --- One move over the app's own link (PhoneRemote) -------------------------------

  /** The single moves the app can make without a computer: the same nodes and global actions as a job's. */
  static final Set<String> SINGLE = new HashSet<String>(
      java.util.Arrays.asList("tap", "type", "key", "swipe", "picture"));

  /**
   * One move the assistant makes itself to finish a step Jev handed back, when adb is
   * down. "done", "jpeg:<base64>" for a picture, or why not. A tap presses the item at
   * x, y, and with a label only when that item still reads so: the screen may have
   * moved since it was read.
   */
  static String single(String sid, String kind, Map<String, Object> op) {
    DictationAccessibilityService service = DictationAccessibilityService.INSTANCE;
    if (service == null) return "no-service";
    if (busy()) return "busy";
    OnPhone phone = new OnPhone(service, sid, new Job(sid));
    try {
      if ("picture".equals(kind)) {
        byte[] jpeg = phone.picture();
        return jpeg == null ? "no-picture" : "jpeg:" + Base64.encodeToString(jpeg, Base64.NO_WRAP);
      }
      if ("key".equals(kind)) {
        String name = String.valueOf(op.get("name"));
        if (!("back".equals(name) || "home".equals(name) || "recents".equals(name) || "enter".equals(name))) {
          return "needs-adb";
        }
        phone.act("recents".equals(name) ? "recent_apps" : name, null, null);
        return "done";
      }
      phone.look();
      if ("type".equals(kind)) return phone.typeHere(String.valueOf(op.get("text")));
      int x = number(op, "x"), y = number(op, "y");
      if ("tap".equals(kind)) {
        Object label = op.get("label");
        return phone.pressAt(x, y, label == null ? "" : String.valueOf(label), PRESS_REST_MS);
      }
      phone.still();
      return phone.listSwipe(x, y, number(op, "x2"), number(op, "y2")) ? "done" : "needs-adb";
    } catch (PhoneSteps.Stopped e) {
      return "stopped";
    } catch (PhoneSteps.Unable e) {
      return "not-done";
    } catch (NumberFormatException e) {
      return "bad-op";
    }
  }

  /**
   * The last press of a request, which the person said yes to: a real touch when the phone's link is up, so that an
   * app that ignores other presses takes it, else the app's own. One of the two, never both. "done", or why not.
   */
  static String press(String sid, Finger finger, int x, int y) {
    DictationAccessibilityService service = DictationAccessibilityService.INSTANCE;
    if (service == null) return "no-service";
    if (busy()) return "busy";
    Job job = new Job(sid);
    job.finger = finger;
    OnPhone phone = new OnPhone(service, sid, job);
    try {
      phone.look();
      phone.touch(null, x, y);
      return "done";
    } catch (PhoneSteps.Stopped e) {
      return "stopped";
    } catch (PhoneSteps.Unable e) {
      return e.getMessage();
    }
  }

  /** The whole screen as the person sees it, for the model that decides in live mode; null when Android refuses. */
  static Shot see(String sid, boolean forWords) {
    DictationAccessibilityService service = DictationAccessibilityService.INSTANCE;
    if (service == null) return null;
    try {
      Job job = new Job(sid);
      job.unheld = forWords;
      OnPhone phone = new OnPhone(service, sid, job);
      // A floating note stays out of the picture by taking the app's window alone (27 Dec 2026). Where that window is
      // not the whole screen its places would be shifted, so the whole screen is taken with the notes hidden.
      LivePanelDeck deck = LivePanelDeck.peek();
      byte[] jpeg = phone.picture(deck == null || !deck.up() || !appFillsScreen(service));
      return jpeg == null ? null : new Shot(jpeg, phone.shotSize);
    } catch (PhoneSteps.Stopped e) {
      return null;
    }
  }

  /** Android 14+, no keyboard, and the app's window is the screen: its own picture then has the screen's places. */
  private static boolean appFillsScreen(DictationAccessibilityService service) {
    if (Build.VERSION.SDK_INT < 34 || !PhoneScreenReader.keyboardArea(service).isEmpty()) return false;
    AccessibilityNodeInfo root = service.getRootInActiveWindow();
    if (root == null) return false;
    Rect r = new Rect();
    root.getBoundsInScreen(r);
    android.util.DisplayMetrics size = screenSize(service);
    return r.left <= 0 && r.top <= 0 && r.right >= size.widthPixels && r.bottom >= size.heightPixels;
  }

  /** A picture of the whole screen, its size, and how many pixels of the screen one of its own stands for. */
  static final class Shot {
    final byte[] jpeg;
    final String size;
    final float perX, perY;

    Shot(byte[] jpeg, int[] size) {
      this.jpeg = jpeg;
      this.size = size[0] + "x" + size[1];
      this.perX = size[2] / (float) size[0];
      this.perY = size[3] / (float) size[1];
    }
  }

  /** A page that takes the PIN by itself is gone within this; else its button is pressed. */
  private static final long PIN_BUTTON_MS = 700;
  private static final long PIN_TAKEN_MS = 4000;
  private static final long PIN_PAID_MS = 12_000;

  /**
   * Types a PIN or password the person just said into the page that asks for that kind (live mode with full access,
   * operator, 18 Dec 2026). Once only: a payment PIN tried three times is blocked. "done" when the page is
   * gone, "wrong" when it was refused or the page still asks, else why nothing was typed. The value goes
   * nowhere else.
   */
  static String pin(String sid, String value, String kind) {
    DictationAccessibilityService service = DictationAccessibilityService.INSTANCE;
    if (service == null) return "no-service";
    synchronized (LOCK) {
      if (current != null && current.result == null) return "busy";
    }
    OnPhone phone = new OnPhone(service, sid, new Job(sid));
    try {
      PhoneSteps.Screen seen = phone.read();
      LivePin gate = LivePin.on(seen, phone.app());
      if (gate != null && gate.instead != null) {
        phone.act("tap", gate.instead, null);
        for (int i = 0; i < 10 && (gate == null || gate.instead != null); i++) {
          phone.pause(150);
          seen = phone.read();
          gate = LivePin.on(seen, phone.app());
        }
      }
      if (gate == null || !gate.kind.equals(kind) || !gate.takes(value)) return "no-box";
      boolean refusedBefore = LivePin.refused(seen);
      if (!(gate.keys != null ? phone.pressKeys(gate, value) : phone.fillBoxes(gate, value))) return "not-typed";
      long typed = SystemClock.elapsedRealtime(), limit = PIN_TAKEN_MS;
      boolean pressed = false;
      for (int gone = 0; SystemClock.elapsedRealtime() - typed < limit; ) {
        phone.pause(200);
        seen = phone.read();
        LivePin now = LivePin.on(seen, phone.app());
        if (!gate.like(now)) {
          if (++gone == 2) return "done";
          continue;
        }
        gone = 0;
        if (!refusedBefore && LivePin.refused(seen)) return "wrong";
        if (pressed || SystemClock.elapsedRealtime() - typed < PIN_BUTTON_MS) continue;
        pressed = true;
        PhoneSteps.Item button = now.button(seen);
        if (button == null) continue;
        phone.act("tap", button, null);
        if ("upi".equals(kind)) limit = PIN_PAID_MS;
      }
      return "wrong";
    } catch (PhoneSteps.Stopped e) {
      return "stopped";
    } catch (PhoneSteps.Unable e) {
      return "not-typed";
    }
  }

  private static boolean busy() {
    synchronized (LOCK) {
      return current != null && current.result == null;
    }
  }

  // --- Quick hands: a program's moves, one at a time, no waiting for the page to rest ----

  /**
   * The phone for HandsChannel. It holds the runner as busy until end(). null without the service or while a job runs.
   * A bank, payment or password app is kept out of, with full access too.
   */
  static Quick quick(String sid, Finger finger, boolean full) {
    DictationAccessibilityService service = DictationAccessibilityService.INSTANCE;
    if (service == null) return null;
    Job job = new Job(sid);
    job.fullAccess = full;
    job.keepsOut = true;
    job.finger = full ? finger : null;
    synchronized (LOCK) {
      if (current != null && current.result == null) return null;
      current = job;
    }
    return new Quick(new OnPhone(service, sid, job));
  }

  /** How long the cursor may take to arrive in another box than the tapped one. */
  private static final long FIELD_MOVED_MS = 1_200;

  /**
   * The box that takes the text once `node` was tapped: the one with the cursor where that one lies, since a tap may rebuild it.
   * A start page may show only a stand-in, whose tap puts the cursor into the real box elsewhere (Chrome, 28 and 30 Dec 2026):
   * then that one, when it is of the same app, no password box, and did not have the cursor before. Else `node` itself.
   */
  private static AccessibilityNodeInfo tapped(DictationAccessibilityService service, AccessibilityNodeInfo node) {
    AccessibilityNodeInfo before = service.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
    Rect was = new Rect(), is = new Rect();
    node.performAction(AccessibilityNodeInfo.ACTION_CLICK);
    node.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
    SystemClock.sleep(FIELD_READY_MS);
    // Read after the wait: a keyboard that opens moves the page up.
    node.getBoundsInScreen(was);
    for (long end = SystemClock.elapsedRealtime() + FIELD_MOVED_MS - FIELD_READY_MS; ; SystemClock.sleep(100)) {
      AccessibilityNodeInfo field = service.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
      if (field != null && field.isEditable()) {
        field.getBoundsInScreen(is);
        if (Rect.intersects(was, is)) return field;
        if (!field.isPassword() && !field.equals(before) && String.valueOf(node.getPackageName()).contentEquals(String.valueOf(field.getPackageName()))) {
          Log.i(TAG, "phone job: the cursor went to another box, typing there");
          return field;
        }
      }
      if (SystemClock.elapsedRealtime() >= end) return node;
    }
  }

  static final class Quick implements HandsChannel.Phone {
    private final OnPhone phone;

    private Quick(OnPhone phone) {
      this.phone = phone;
    }

    @Override
    public PhoneSteps.Screen read() throws PhoneSteps.Stopped {
      String xml = phone.look(0);
      if (xml == null) return null;
      PhoneSteps.Screen screen = PhoneSteps.readScreen(xml, true);
      // Enter goes to what the phone says has the keys, so that is what is judged, also where the read does not show it.
      AccessibilityNodeInfo has = phone.service.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
      if (has != null) {
        String text = has.isShowingHintText() ? "" : said(has.getText()), desc = said(has.getContentDescription());
        // A button's words are often on the parts inside it.
        if (has.isClickable() && !has.isEditable() && text.isEmpty() && desc.isEmpty()) text = wordsIn(has, 0);
        PhoneSteps.keysOn(screen, String.valueOf(has.getClassName()), text, desc, said(has.getHintText()), has.isEditable(),
            has.isPassword());
        if (has.isEditable() && !has.isPassword()) enterPresses(screen);
      }
      return screen;
    }

    /**
     * Android tells a field's action only to its keyboard. The service is one from a job's first typing on; it is not
     * made one for a look.
     */
    private void enterPresses(PhoneSteps.Screen screen) {
      if (Build.VERSION.SDK_INT < 33) return;
      android.accessibilityservice.InputMethod keys = phone.service.getInputMethod();
      if (keys == null || !keys.getCurrentInputStarted()) return;
      android.view.inputmethod.EditorInfo box = keys.getCurrentInputEditorInfo();
      android.accessibilityservice.InputMethod.AccessibilityInputConnection line = keys.getCurrentInputConnection();
      if (box == null || line == null || !phone.app().equals(box.packageName)) return;
      android.view.inputmethod.SurroundingText near = line.getSurroundingText(2000, 2000, 0);
      for (PhoneSteps.Item item : screen.items) {
        if (item.focused && item.field && !item.password
            && PhoneSteps.sameBox(item.holds, near == null ? null : near.getText(), item.said[2], box.hintText)) {
          item.sends = PhoneSteps.sends(box.imeOptions, box.actionLabel);
        }
      }
    }

    private static String said(CharSequence words) {
      return words == null ? "" : words.toString();
    }

    private static String wordsIn(AccessibilityNodeInfo at, int depth) {
      for (int i = 0; depth < 4 && i < at.getChildCount(); i++) {
        AccessibilityNodeInfo child = at.getChild(i);
        if (child == null) continue;
        String words = said(child.getText());
        if (words.isEmpty()) words = said(child.getContentDescription());
        if (words.isEmpty()) words = wordsIn(child, depth + 1);
        if (!words.isEmpty()) return words;
      }
      return "";
    }

    @Override
    public String app() {
      return phone.app();
    }

    @Override
    public int[] size() {
      android.util.DisplayMetrics size = screenSize(phone.service);
      return new int[]{size.widthPixels, size.heightPixels};
    }

    @Override
    public boolean offLimits() {
      return phone.offLimits();
    }

    @Override
    public LivePin gate(PhoneSteps.Screen screen) {
      LivePin gate = LivePin.on(screen, phone.app());
      return gate == null && phone.job.fullAccess ? LivePin.unseen(screen, phone.app(), phone.service.getPackageName()) : gate;
    }

    @Override
    public String tap(int x, int y, String label) throws PhoneSteps.Stopped {
      // A nameless press is a real finger first: pressAt() clicks any clickable view under the spot and says "done",
      // so a keyboard, game or map got nothing. "unsure" counts as landed: never press twice.
      // Not over the keyboard: the wall read the app's window, and a finger would type a key.
      if ((label == null || label.isEmpty()) && !PhoneScreenReader.keyboardArea(phone.service).contains(x, y)) {
        phone.alive();
        phone.still();
        if (landed(phone.byFinger("tap", x, y, x, y, 0))) return "done";
      }
      String made = phone.pressAt(x, y, label == null ? "" : label, 0);
      if ("done".equals(made)) return made;
      if (!"nothing-there".equals(made)) return "the press did not go through";
      // A drawing, a game or a map has nothing to press there.
      return landed(phone.byFinger("tap", x, y, x, y, 0)) ? "done" : "nothing there takes a press";
    }

    @Override
    public String longPress(int x, int y, int ms) throws PhoneSteps.Stopped {
      phone.alive();
      phone.still();
      if (landed(phone.byFinger("hold", x, y, x, y, ms > 0 ? ms : OnPhone.HOLD_MS))) return "done";
      for (AccessibilityNodeInfo n : phone.under(x, y)) {
        AccessibilityNodeInfo at = n;
        while (at != null && !at.isLongClickable()) at = at.getParent();
        phone.still();
        if (at != null && at.performAction(AccessibilityNodeInfo.ACTION_LONG_CLICK)) return "done";
      }
      return "nothing there can be pressed and held";
    }

    @Override
    public String doubleTap(int x, int y) throws PhoneSteps.Stopped {
      phone.alive();
      return landed(phone.byFinger("double", x, y, x, y, 0)) ? "done" : PhoneSteps.NO_LINK;
    }

    @Override
    public String type(int x, int y, String text, boolean replace) throws PhoneSteps.Stopped, PhoneSteps.Unable {
      phone.alive();
      AccessibilityNodeInfo node = null;
      if (x >= 0) {
        for (AccessibilityNodeInfo n : phone.under(x, y)) {
          if (!n.isEditable()) continue;
          node = n;
          break;
        }
        if (node == null) throw new PhoneSteps.Unable("that is no text field");
      }
      // With no box named, the one that has the cursor.
      phone.still();
      AccessibilityNodeInfo field = node != null ? tapped(phone.service, node) : phone.service.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
      if (field == null || !field.isEditable()) throw new PhoneSteps.Unable("that is no text field");
      if (field.isPassword()) throw new PhoneSteps.Unable("a password box is on the screen");
      String old = holding(field);
      if (!replace) {
        Bundle end = new Bundle();
        end.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, old.length());
        end.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, old.length());
        phone.still();
        field.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, end);
        SystemClock.sleep(50);
      }
      phone.still();
      if (!PhoneKeyboard.type(phone.service, phone.app, field, text, replace, phone.job.born)) {
        Bundle args = new Bundle();
        args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, replace ? text : old + text);
        phone.still();
        if (!field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) {
          throw new PhoneSteps.Unable("the box refused the text");
        }
        SystemClock.sleep(50);
      }
      return field.refresh() ? holding(field) : null;
    }

    private static String holding(AccessibilityNodeInfo field) {
      return DictationTextCleaner.fieldText(field.getText() == null ? null : field.getText().toString(),
          field.getHintText() == null ? null : field.getHintText().toString(), field.isShowingHintText());
    }

    @Override
    public String key(String name) throws PhoneSteps.Stopped {
      phone.alive();
      if ("back".equals(name) || "home".equals(name)) {
        phone.still();
        boolean went = phone.service.performGlobalAction("back".equals(name)
            ? android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_BACK
            : android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_HOME);
        return went ? "done" : "the phone did not take " + name;
      }
      if (!"enter".equals(name)) return HandsRules.NO_KEY;
      AccessibilityNodeInfo focus = phone.service.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
      phone.still();
      if (focus != null && Build.VERSION.SDK_INT >= 30
          && focus.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.getId())) return "done";
      Finger finger = phone.job.finger;
      phone.still();
      return finger != null && landed(finger.make("enter", 0, 0, 0, 0, 0, null)) ? "done" : "Enter could not be pressed";
    }

    @Override
    public String swipe(int x1, int y1, int x2, int y2) throws PhoneSteps.Stopped {
      phone.alive();
      if (landed(phone.byFinger("swipe", x1, y1, x2, y2, 300))) return "done";
      phone.still();
      return phone.listSwipe(x1, y1, x2, y2) ? "done" : "nothing there scrolls";
    }

    @Override
    public String drag(int x1, int y1, int x2, int y2) throws PhoneSteps.Stopped {
      phone.alive();
      return landed(phone.byFinger("swipe", x1, y1, x2, y2, OnPhone.SLIDE_MS)) ? "done" : PhoneSteps.NO_LINK;
    }

    @Override
    public HandsChannel.Picture picture(int longest, boolean png, int[] part) throws PhoneSteps.Stopped {
      phone.longest = longest;
      phone.png = png;
      phone.part = part;
      byte[] shot = phone.picture(true);
      int[] size = phone.shotSize, from = phone.shotFrom;
      return shot == null ? null : new HandsChannel.Picture(shot, size[0], size[1], from[0], from[1], size[2], size[3], size[4], size[5]);
    }

    private static boolean landed(String made) {
      return OnPhone.landed(made);
    }

    @Override
    public void end() {
      PhoneKeyboard.end(phone.service);
      phone.job.result = new LinkedHashMap<String, Object>();
    }
  }

  private static int number(Map<String, Object> op, String name) {
    return (int) Double.parseDouble(String.valueOf(op.get(name)));
  }

  static String start(Context context, String sid, String jobBase64) {
    return start(context, sid, jobBase64, null);
  }

  /** "started", or why not: "busy", "no-key", "no-service", "bad-job". finger: for live mode, else null. */
  static String start(Context context, String sid, String jobBase64, Finger finger) {
    return start(context, sid, jobBase64, finger, null);
  }

  @SuppressWarnings("unchecked")
  static String start(final Context context, final String sid, String jobBase64, Finger finger,
      PhoneRemote.Server from) {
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
    run.pointer = Boolean.TRUE.equals(job.get("pointer"));
    run.brisk = Boolean.TRUE.equals(job.get("brisk"));
    run.stopsAtPin = Boolean.TRUE.equals(job.get("stops_at_pin"));
    run.fullAccess = Boolean.TRUE.equals(job.get("full")) && LiveModeService.fullAccess(context);
    run.keepsOut = job.get("full") != null && !run.fullAccess || from != null && !LiveModeService.fullAccess(context);
    run.from = from;
    run.finger = run.fullAccess ? finger : null;
    final Object jobId = job.get("id");
    new Thread("phone-steps") {
      @Override
      public void run() {
        Map<String, Object> result;
        try {
          result = PhoneSteps.run((String) job.get("goal"), strings(job.get("steps")), strings(job.get("expect")),
              texts(job.get("values")), texts(job.get("notes")), new HashSet<String>(strings(job.get("plain"))),
              new OnPhone(service, sid, run), new Ask(key, run.spent), run.progress,
              jobId instanceof String ? new Summary(context.getApplicationContext(), (String) jobId, run.progress, run.from) : null);
        } catch (RuntimeException e) {
          Log.w(TAG, "phone steps failed: " + e.getClass().getSimpleName());
          result = new LinkedHashMap<String, Object>();
          result.put("status", "handed_back");
          result.put("why", "the phone app failed: " + e.getClass().getSimpleName());
        }
        // A pause is no Stop: the request goes on after it.
        if ("stopped".equals(result.get("status")) && PhoneControlSession.PAUSED_WHY.equals(result.get("why"))) {
          result.put("status", "handed_back");
        }
        result.put("phone_ms", SystemClock.elapsedRealtime() - run.began);
        if (run.brisk) {
          result.put("waits_cut", run.waitsCut);
          result.put("waits_cut_ms", run.waitsCutMs);
          result.put("looks_short", run.looksShort);
        }
        result.put("spent", run.spent.all());
        PhoneKeyboard.end(service);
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

  /**
   * The small window that floats over other apps, whichever app it is of (operator, 19 Dec 2026: "this floating video will be
   * a problem with other floating apps as well"): Android's own small video, or a window an app draws over the others. null
   * when there is none.
   */
  static android.view.accessibility.AccessibilityWindowInfo floating(DictationAccessibilityService service) {
    if (service == null || Build.VERSION.SDK_INT < 26) return null;
    android.util.DisplayMetrics size = screenSize(service);
    Rect r = new Rect();
    android.view.accessibility.AccessibilityWindowInfo drawn = null;
    for (android.view.accessibility.AccessibilityWindowInfo w : service.getWindows()) {
      if (w.isInPictureInPictureMode()) return w;
      if (w.getType() != android.view.accessibility.AccessibilityWindowInfo.TYPE_SYSTEM || drawn != null) continue;
      w.getBoundsInScreen(r);
      if (!PhoneSteps.floatsAt(r.left, r.top, r.right, r.bottom, size.widthPixels, size.heightPixels)) continue;
      String of = appOf(w);
      if (PhoneSteps.floatingApp(of, service.getPackageName())) drawn = w;
    }
    return drawn;
  }

  static String appOf(android.view.accessibility.AccessibilityWindowInfo w) {
    AccessibilityNodeInfo root = w.getRoot();
    return root == null || root.getPackageName() == null ? "" : root.getPackageName().toString();
  }

  static android.util.DisplayMetrics screenSize(DictationAccessibilityService service) {
    android.util.DisplayMetrics size = new android.util.DisplayMetrics();
    service.getSystemService(android.view.WindowManager.class).getDefaultDisplay().getRealMetrics(size);
    return size;
  }

  // --- The phone, through the dictation service ---------------------------------

  private static final class OnPhone implements PhoneSteps.Phone {
    final DictationAccessibilityService service;
    final String sid;
    /** The last picture's size, named in a refusal so a bad one can be told apart. */
    static volatile String lastPicture = "";
    /** The last picture's width and height, the screen's or its part's, and the whole picture's with the frame round a part. */
    int[] shotSize = {1, 1, 1, 1, 1, 1};
    /** For quick hands: the picture's longest side and its kind; 0 is the small JPEG of the model and Jev. */
    int longest;
    boolean png;
    /** For quick hands: the {left, top, w, h} of the screen to take, or null for all of it; and where the last one began. */
    int[] part;
    int[] shotFrom = {0, 0};
    List<AccessibilityNodeInfo> nodes = new ArrayList<AccessibilityNodeInfo>();
    String app = "";
    /** The XML the last look returned: what a wait is measured against. */
    private String shown;
    /** What a cut rest left out: the look after it may take that much longer for a page that still moves. */
    private long owed;

    final Job job;

    OnPhone(DictationAccessibilityService service, String sid, Job job) {
      this.service = service;
      this.sid = sid;
      this.job = job;
    }

    /**
     * A finger gesture, made by the computer watching the job: asked for in the
     * progress, done when "do-pointer" names its number. kind: swipe, hold or drag.
     */
    private void pointer(String kind, int x1, int y1, int x2, int y2, int ms) throws PhoneSteps.Stopped, PhoneSteps.Unable {
      job.spent.enter("finger");
      try {
        pointerNow(kind, x1, y1, x2, y2, ms);
      } finally {
        job.spent.exit();
      }
    }

    private void pointerNow(String kind, int x1, int y1, int x2, int y2, int ms) throws PhoneSteps.Stopped, PhoneSteps.Unable {
      if (!"no-link".equals(byFinger(kind, x1, y1, x2, y2, ms))) return;
      if (job.finger != null) throw new PhoneSteps.Unable(NO_LINK);
      if (!job.pointer) {
        throw new PhoneSteps.Unable("this move needs a finger gesture, which the phone app leaves to the computer "
            + "over adb; make it yourself with swipe");
      }
      still();
      int id = ++job.pointerAsked;
      Map<String, Object> ask = new LinkedHashMap<String, Object>();
      ask.put("id", id);
      ask.put("kind", kind);
      ask.put("x1", x1);
      ask.put("y1", y1);
      ask.put("x2", x2);
      ask.put("y2", y2);
      ask.put("ms", ms);
      job.progress.put("pointer", ask);
      long until = SystemClock.elapsedRealtime() + POINTER_WAIT_MS;
      try {
        while (job.pointerDone < id) {
          still();
          if (SystemClock.elapsedRealtime() > until) {
            throw new PhoneSteps.Unable("the computer did not make the finger gesture in time");
          }
          SystemClock.sleep(40);
        }
      } finally {
        job.progress.remove("pointer");
      }
      alive();
    }

    private static boolean can(AccessibilityNodeInfo n, AccessibilityNodeInfo.AccessibilityAction action) {
      List<AccessibilityNodeInfo.AccessibilityAction> offered = n.getActionList();
      return offered != null && offered.contains(action);
    }

    /**
     * A sideways swipe the node can do itself: a slider's step, or the nearest pager,
     * carousel or tab strip that scrolls sideways. False when nothing here can.
     */
    private boolean nodeSwipe(String kind, AccessibilityNodeInfo node) {
      if (Build.VERSION.SDK_INT < 23 || !("swipe_left".equals(kind) || "swipe_right".equals(kind))) return false;
      boolean next = "swipe_left".equals(kind); // the finger moves left, the next page comes in
      if (node != null && node.getRangeInfo() != null) {
        // A slider: right is more.
        return node.performAction(next ? AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD
            : AccessibilityNodeInfo.ACTION_SCROLL_FORWARD);
      }
      AccessibilityNodeInfo.AccessibilityAction sideways = next
          ? AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT
          : AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT;
      List<AccessibilityNodeInfo> tries = new ArrayList<AccessibilityNodeInfo>();
      if (node != null) {
        AccessibilityNodeInfo at = node;
        for (int up = 0; at != null && up < 8; up++, at = at.getParent()) tries.add(at);
      } else {
        // No element chosen: the biggest thing on screen that scrolls sideways.
        AccessibilityNodeInfo best = null;
        long biggest = 0;
        Rect r = new Rect();
        for (AccessibilityNodeInfo n : nodes) {
          if (!n.isScrollable() || !(can(n, sideways) || pager(n))) continue;
          n.getBoundsInScreen(r);
          long area = (long) r.width() * r.height();
          if (area > biggest) {
            biggest = area;
            best = n;
          }
        }
        if (best != null) tries.add(best);
      }
      for (AccessibilityNodeInfo n : tries) {
        if (!n.isScrollable()) continue;
        if (can(n, sideways)) return n.performAction(sideways.getId());
        if (pager(n)) {
          return n.performAction(next ? AccessibilityNodeInfo.ACTION_SCROLL_FORWARD
              : AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD);
        }
      }
      return false;
    }

    /**
     * A swipe without a finger: the smallest list or page under its start scrolls the way
     * the finger would have moved it. False when nothing there scrolls that way, or it is
     * at its end. Tries outwards, so a carousel inside a page does not stop the page.
     */
    boolean listSwipe(int x1, int y1, int x2, int y2) {
      boolean across = Math.abs(x2 - x1) > Math.abs(y2 - y1);
      boolean next = across ? x2 < x1 : y2 < y1; // toward the smaller number: what comes after moves in
      AccessibilityNodeInfo.AccessibilityAction exact = across
          ? (next ? AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT
              : AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT)
          : (next ? AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_DOWN
              : AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_UP);
      AccessibilityNodeInfo.AccessibilityAction plain = next
          ? AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_FORWARD
          : AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_BACKWARD;
      for (AccessibilityNodeInfo n : under(x1, y1)) {
        if (!n.isScrollable()) continue;
        if (can(n, exact)) {
          if (n.performAction(exact.getId())) return true;
        } else if (sideways(n) == across && can(n, plain) && n.performAction(plain.getId())) {
          return true;
        }
      }
      return false;
    }

    /** Whether a list that only knows "forward" goes sideways: it says so, or has one row of several columns. */
    private static boolean sideways(AccessibilityNodeInfo n) {
      if (Build.VERSION.SDK_INT >= 29 && (can(n, AccessibilityNodeInfo.AccessibilityAction.ACTION_PAGE_RIGHT)
          || can(n, AccessibilityNodeInfo.AccessibilityAction.ACTION_PAGE_LEFT))) return true;
      if (pager(n) || can(n, AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT)
          || can(n, AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT)) return true;
      AccessibilityNodeInfo.CollectionInfo shape = n.getCollectionInfo();
      return shape != null && shape.getRowCount() == 1 && shape.getColumnCount() > 1;
    }

    /** Everything on screen that holds this spot, the smallest first. */
    private List<AccessibilityNodeInfo> under(int x, int y) {
      List<AccessibilityNodeInfo> found = new ArrayList<AccessibilityNodeInfo>();
      final Rect r = new Rect();
      for (AccessibilityNodeInfo n : nodes) {
        n.getBoundsInScreen(r);
        if (r.contains(x, y)) found.add(n);
      }
      java.util.Collections.reverse(found); // read parents first, so among equals the inner one leads
      java.util.Collections.sort(found, new java.util.Comparator<AccessibilityNodeInfo>() {
        @Override
        public int compare(AccessibilityNodeInfo a, AccessibilityNodeInfo b) {
          a.getBoundsInScreen(r);
          long first = (long) r.width() * r.height();
          b.getBoundsInScreen(r);
          return Long.compare(first, (long) r.width() * r.height());
        }
      });
      return found;
    }

    private static boolean reads(AccessibilityNodeInfo n, String label) {
      for (CharSequence said : new CharSequence[]{n.isPassword() ? null : n.getText(), n.getContentDescription(),
          n.getHintText()}) {
        // A reading names a control without the technical id a page tacked on.
        if (said != null && (said.toString().trim().equalsIgnoreCase(label.trim())
            || PhoneSteps.withoutId(said.toString()).trim().equalsIgnoreCase(label.trim()))) return true;
      }
      return false;
    }

    /** Presses the item at this spot: the smallest one that can be pressed, or the one that reads label. */
    String pressAt(int x, int y, String label, long rest) throws PhoneSteps.Stopped {
      alive();
      for (AccessibilityNodeInfo n : under(x, y)) {
        if (label.isEmpty() ? !n.isClickable() : !reads(n, label)) continue;
        AccessibilityNodeInfo at = n;
        while (at != null && !at.isClickable()) at = at.getParent();
        if (at == null) continue;
        if (!at.isEnabled()) return "not-done";
        still();
        if (!at.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return "not-done";
        if (rest > 0) SystemClock.sleep(rest);
        return "done";
      }
      return "nothing-there";
    }

    /** Types into the focused field, at its cursor, as a keyboard would. */
    String typeHere(String text) throws PhoneSteps.Stopped {
      alive();
      AccessibilityNodeInfo field = service.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
      if (field == null || !field.isEditable()) return "no-field";
      if (field.isPassword()) return "password";
      try {
        still();
        if (PhoneKeyboard.type(service, String.valueOf(field.getPackageName()), field, text, false, job.born)) return "done";
      } finally {
        PhoneKeyboard.end(service);
      }
      String old = DictationTextCleaner.fieldText(field.getText() == null ? null : field.getText().toString(),
          field.getHintText() == null ? null : field.getHintText().toString(), field.isShowingHintText());
      int from = field.getTextSelectionStart(), to = field.getTextSelectionEnd();
      if (from < 0 || to < 0 || from > old.length() || to > old.length()) from = to = old.length();
      if (from > to) {
        int swap = from;
        from = to;
        to = swap;
      }
      Bundle args = new Bundle();
      args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,
          old.substring(0, from) + text + old.substring(to));
      still();
      if (!field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) return "not-done";
      Bundle cursor = new Bundle();
      cursor.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, from + text.length());
      cursor.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, from + text.length());
      still();
      field.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, cursor);
      SystemClock.sleep(250);
      return "done";
    }

    private static boolean pager(AccessibilityNodeInfo n) {
      CharSequence cls = n.getClassName();
      String name = cls == null ? "" : cls.toString();
      return name.contains("ViewPager") || name.contains("HorizontalScrollView");
    }

    private static int[] box(AccessibilityNodeInfo node) {
      if (node == null) return null;
      Rect r = new Rect();
      node.getBoundsInScreen(r);
      return new int[]{r.left, r.top, r.right, r.bottom};
    }

    /** The person paused since this job began. A pause that is over again counts too. */
    private boolean gone() {
      return job.born != PhoneControlReceiver.pauses();
    }

    /** Directly before every press, gesture and typing: nothing of an old job after a pause. */
    private void still() throws PhoneSteps.Stopped {
      // Whatever comes next may change the screen, so the one that rested is no longer known.
      PhoneScreenReader.unsettle();
      unpaused();
    }

    /** The same check where nothing is about to be pressed. */
    private void unpaused() throws PhoneSteps.Stopped {
      if (gone()) throw new PhoneSteps.Stopped(PhoneControlSession.PAUSED_WHY);
    }

    private void alive() throws PhoneSteps.Stopped {
      unpaused();
      // New words are being judged: the next move waits for them, so a correction lands before the old line of work
      // presses again (20 Dec 2026: the old name was typed into X 4 s after "no, not that one").
      while (!job.unheld && SystemClock.elapsedRealtime() < heldUntil) {
        SystemClock.sleep(50);
        unpaused();
        if (!PhoneControlSession.ACTIVE.equals(PhoneControlReceiver.renewForJob(sid))) break;
      }
      String status = PhoneControlReceiver.renewForJob(sid);
      if (!PhoneControlSession.ACTIVE.equals(status)) {
        throw new PhoneSteps.Stopped(PhoneControlSession.PAUSED.equals(status) ? PhoneControlSession.PAUSED_WHY
            : PhoneControlSession.STOPPED.equals(status) ? "stopped: the person pressed Stop" : "the phone session ended");
      }
    }

    @Override
    public String look() throws PhoneSteps.Stopped {
      return look(PhoneScreenReader.SETTLE_LIMIT_MS);
    }

    /** After a touch at a place: the bar of a video is gone again after 3 s, and its clock keeps the page moving. */
    private static final long TOUCHED_MS = 600;

    /** most: how long a page that keeps moving may take to rest. */
    private String look(long most) throws PhoneSteps.Stopped {
      job.spent.enter("screen");
      try {
        return lookNow(most);
      } finally {
        job.spent.exit();
      }
    }

    private String lookNow(long most) throws PhoneSteps.Stopped {
      alive();
      List<AccessibilityNodeInfo> kept = new ArrayList<AccessibilityNodeInfo>();
      String[] front = {""};
      PhoneScreenReader.Settled held = job.brisk && !job.looked ? PhoneScreenReader.settled : null;
      job.looked = true;
      // The limit of a moving page ends when it did before: a shorter rest must not bring it forward.
      if (most > 0) most += owed;
      owed = 0;
      String xml = PhoneScreenReader.readForJob(service, PhoneControlReceiver.ourAreas(false), kept, front, most, held != null);
      if (held != null && xml == held.xml) job.looksShort++;
      nodes = kept;
      app = front[0];
      shown = xml;
      return xml;
    }

    @Override
    public String app() {
      return app;
    }

    @Override
    public boolean guided() {
      return job.fullAccess;
    }

    private static final String NO_LINK = PhoneSteps.NO_LINK;
    /** Apps that ignored this app's own press and took a real touch: a real touch at once from then on. */
    private static final java.util.Set<String> FINGER_APPS =
        java.util.Collections.synchronizedSet(new java.util.HashSet<String>());
    /** The last press was a real touch already. */
    private boolean touched;

    @Override
    public void needsFinger(String app) {
      FINGER_APPS.add(app);
      Log.i(TAG, "live mode touch: " + app + " takes only a finger");
    }

    @Override
    public String touch(PhoneSteps.Item item, int x, int y) throws PhoneSteps.Stopped, PhoneSteps.Unable {
      job.spent.enter("press");
      try {
        return touchNow(item, x, y);
      } finally {
        job.spent.exit();
      }
    }

    private String touchNow(PhoneSteps.Item item, int x, int y) throws PhoneSteps.Stopped, PhoneSteps.Unable {
      alive();
      if (item != null) {
        // This app's own press changed nothing here. "": a finger would not help either.
        still();
        String made = touched ? "covered" : finger(nodeOf(item));
        if (!landed(made)) throw new PhoneSteps.Unable("no-link".equals(made) ? NO_LINK : "");
        rest(300);
        return look();
      }
      return touch(x, y, false);
    }

    @Override
    public String touch(int x, int y, boolean quick) throws PhoneSteps.Stopped, PhoneSteps.Unable {
      job.spent.enter("press");
      try {
        return touchNow(x, y, quick);
      } finally {
        job.spent.exit();
      }
    }

    private String touchNow(int x, int y, boolean quick) throws PhoneSteps.Stopped, PhoneSteps.Unable {
      alive();
      String made = byFinger("tap", x, y, x, y, 0);
      Log.i(TAG, "live mode touch at a place: " + made);
      if (landed(made)) {
        // quick: the page is read once, unrested, for the next touch at a place, so the wait stays whole.
        if (quick) SystemClock.sleep(300);
        else rest(300);
        return look(quick ? 0 : TOUCHED_MS);
      }
      // Without the link: whatever can be pressed under that spot, as far as Android lets this app press it.
      String before = look();
      if (!"done".equals(pressAt(x, y, "", PRESS_REST_MS))) throw new PhoneSteps.Unable(NO_LINK);
      String after = look();
      if (after != null && after.equals(before)) throw new PhoneSteps.Unable(NO_LINK);
      return after;
    }

    /** Long enough for a message's menu or reactions to come up. */
    private static final int HOLD_MS = 800;

    @Override
    public String hold(int x, int y) throws PhoneSteps.Stopped, PhoneSteps.Unable {
      job.spent.enter("press");
      try {
        return holdNow(x, y);
      } finally {
        job.spent.exit();
      }
    }

    private String holdNow(int x, int y) throws PhoneSteps.Stopped, PhoneSteps.Unable {
      alive();
      String made = byFinger("hold", x, y, x, y, HOLD_MS);
      Log.i(TAG, "live mode hold at a place: " + made);
      if (!landed(made)) throw new PhoneSteps.Unable(NO_LINK);
      rest(300);
      return look(TOUCHED_MS);
    }

    @Override
    public String doubleTouch(int x, int y) throws PhoneSteps.Stopped, PhoneSteps.Unable {
      job.spent.enter("press");
      try {
        return doubleTouchNow(x, y);
      } finally {
        job.spent.exit();
      }
    }

    private String doubleTouchNow(int x, int y) throws PhoneSteps.Stopped, PhoneSteps.Unable {
      alive();
      String made = byFinger("double", x, y, x, y, 0);
      Log.i(TAG, "live mode double tap at a place: " + made);
      if (!landed(made)) throw new PhoneSteps.Unable(NO_LINK);
      rest(300);
      return look(TOUCHED_MS);
    }

    /** Slow enough for the bar of a video: at 380 ms it jumped half an hour too far, both ways (18 Dec 2026). */
    private static final int SLIDE_MS = 1_200;

    @Override
    public String slide(int x1, int y1, int x2, int y2, boolean quick) throws PhoneSteps.Stopped, PhoneSteps.Unable {
      job.spent.enter("press");
      try {
        return slideNow(x1, y1, x2, y2, quick);
      } finally {
        job.spent.exit();
      }
    }

    private String slideNow(int x1, int y1, int x2, int y2, boolean quick) throws PhoneSteps.Stopped, PhoneSteps.Unable {
      alive();
      String made = byFinger("swipe", x1, y1, x2, y2, SLIDE_MS);
      Log.i(TAG, "live mode drag: " + made);
      if (!landed(made)) throw new PhoneSteps.Unable(NO_LINK);
      SystemClock.sleep(300);
      return look(quick ? 0 : TOUCHED_MS);
    }

    @Override
    public String closeFloating() throws PhoneSteps.Stopped, PhoneSteps.Unable {
      job.spent.enter("press");
      try {
        return closeFloatingNow();
      } finally {
        job.spent.exit();
      }
    }

    private String closeFloatingNow() throws PhoneSteps.Stopped, PhoneSteps.Unable {
      alive();
      android.view.accessibility.AccessibilityWindowInfo small = floating(service);
      if (small == null) {
        // A small player that the app in front draws itself.
        AccessibilityNodeInfo button = closer(nodes, PhoneSteps.CLOSES_PLAYER);
        still();
        if (button == null || !button.performAction(AccessibilityNodeInfo.ACTION_CLICK)) throw new PhoneSteps.Unable(PhoneSteps.NO_FLOATING);
        SystemClock.sleep(400);
        return look();
      }
      String of = appOf(small), how = "asked";
      AccessibilityNodeInfo root = small.getRoot();
      still();
      boolean takes = root != null && root.performAction(AccessibilityNodeInfo.ACTION_DISMISS);
      if (stays(takes ? 1_000 : 0)) {
        how = "its own button";
        still();
        pressCloser(of);
      }
      // A card, such as a caller app's with a code in it, opens its app when it is touched: the sign-in page behind it was lost (19 Dec 2026).
      boolean card = !small.isInPictureInPictureMode() && PhoneSteps.isCard(boundsOf(small).width(), screenSize(service).widthPixels);
      if (card && stays(700)) throw new PhoneSteps.Unable(PhoneSteps.NO_CROSS);
      if (stays(700) && job.finger != null) {
        // Dropped on the cross that comes up at the bottom, as a person does it.
        how = "dragged to the cross";
        Rect r = boundsOf(floating(service));
        android.util.DisplayMetrics size = screenSize(service);
        still();
        if (r != null) byFinger("swipe", r.centerX(), r.centerY(), size.widthPixels / 2, size.heightPixels * 93 / 100, SLIDE_MS);
        if (stays(1_500)) {
          // Many show their cross only after a touch.
          how = "its button after a touch";
          r = boundsOf(floating(service));
          still();
          if (r != null) byFinger("tap", r.centerX(), r.centerY(), r.centerX(), r.centerY(), 0);
          SystemClock.sleep(500);
          still();
          pressCloser(of);
        }
      }
      boolean there = stays(1_500);
      Log.i(TAG, "live mode floating window of " + of + ": " + (there ? "still there" : "closed, " + how));
      if (there) throw new PhoneSteps.Unable("the floating window did not close");
      return look();
    }

    private static Rect boundsOf(android.view.accessibility.AccessibilityWindowInfo w) {
      if (w == null) return null;
      Rect r = new Rect();
      w.getBoundsInScreen(r);
      return r;
    }

    /** Whether a floating window is still there after so long. */
    private boolean stays(long most) {
      for (long until = SystemClock.elapsedRealtime() + most; SystemClock.elapsedRealtime() < until; SystemClock.sleep(100)) {
        if (floating(service) == null) return false;
      }
      return floating(service) != null;
    }

    /** The close button in the floating window itself, or in the menu Android puts over its small video. */
    private void pressCloser(String of) throws PhoneSteps.Stopped {
      for (android.view.accessibility.AccessibilityWindowInfo w : service.getWindows()) {
        android.view.accessibility.AccessibilityWindowInfo small = floating(service);
        if (small == null) return;
        Rect over = boundsOf(w), at = boundsOf(small);
        String app = appOf(w);
        if (!(app.equals(of) && w.getId() == small.getId()) && !(app.startsWith("com.android.systemui") && at.contains(over.centerX(), over.centerY()))) continue;
        List<AccessibilityNodeInfo> all = new ArrayList<AccessibilityNodeInfo>();
        all(w.getRoot(), all);
        AccessibilityNodeInfo button = closer(all, PhoneSteps.CLOSES);
        if (button == null && app.equals(of)) button = corner(all, over);
        still();
        if (button != null && button.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return;
      }
    }

    /** A cross without a name: the one small thing to press in the top right corner. */
    private static AccessibilityNodeInfo corner(List<AccessibilityNodeInfo> all, Rect card) {
      AccessibilityNodeInfo found = null;
      Rect r = new Rect();
      for (AccessibilityNodeInfo n : all) {
        n.getBoundsInScreen(r);
        boolean named = n.getText() != null || n.getContentDescription() != null;
        if (named || !n.isClickable() || !PhoneSteps.inCorner(r.left, r.top, r.right, r.bottom, card.left, card.top, card.right, card.bottom)) continue;
        if (found != null) return null;
        found = n;
      }
      return found;
    }

    private static void all(AccessibilityNodeInfo n, List<AccessibilityNodeInfo> into) {
      if (n == null || into.size() > 200) return;
      into.add(n);
      for (int i = 0; i < n.getChildCount(); i++) all(n.getChild(i), into);
    }

    private static AccessibilityNodeInfo closer(List<AccessibilityNodeInfo> among, java.util.regex.Pattern named) {
      for (AccessibilityNodeInfo n : among) {
        for (CharSequence said : new CharSequence[]{n.getContentDescription(), n.getText(), named == PhoneSteps.CLOSES ? n.getViewIdResourceName() : null}) {
          if (said == null || said.length() > 60 || !named.matcher(said.toString().trim()).find()) continue;
          AccessibilityNodeInfo at = n;
          while (at != null && !at.isClickable()) at = at.getParent();
          if (at != null && at.isVisibleToUser()) return at;
        }
      }
      return null;
    }

    /** Looks of one page this far apart show whether it moved. */
    private static final long MOVED_MS = 350;

    /**
     * Scrolls whatever app is in front. First the list under the finger, as a hand would, from the inside out, then the
     * biggest one anywhere, then a real swipe. Each counts only when the page has moved: some lists take the order and
     * stay where they are, and a page behind a panel may be the biggest (19 Dec 2026).
     */
    private void scroll(boolean down) throws PhoneSteps.Stopped {
      android.util.DisplayMetrics size = screenSize(service);
      Rect keys = PhoneScreenReader.keyboardArea(service), small = boundsOf(floating(service));
      int bottom = keys.isEmpty() ? size.heightPixels : Math.min(size.heightPixels, keys.top);
      int low = bottom * 65 / 100, high = bottom * 30 / 100, middle = (low + high) / 2, x = size.widthPixels / 2;
      for (int at : new int[]{50, 25, 75}) {
        x = size.widthPixels * at / 100;
        if (small == null || !Rect.intersects(small, new Rect(x - 1, high, x + 1, low))) break;
      }
      AccessibilityNodeInfo.AccessibilityAction upright = down ? AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_DOWN
          : AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_UP;
      List<AccessibilityNodeInfo> lists = new ArrayList<AccessibilityNodeInfo>(), rest = new ArrayList<AccessibilityNodeInfo>();
      for (AccessibilityNodeInfo n : under(x, middle)) if (upright(n, upright)) lists.add(n);
      for (AccessibilityNodeInfo n : nodes) if (upright(n, upright) && !lists.contains(n)) rest.add(n);
      java.util.Collections.sort(rest, new java.util.Comparator<AccessibilityNodeInfo>() {
        @Override
        public int compare(AccessibilityNodeInfo a, AccessibilityNodeInfo b) {
          return Long.compare(area(b), area(a));
        }
      });
      lists.addAll(rest);
      String was = marks();
      int tried = 0;
      for (AccessibilityNodeInfo n : lists) {
        if (tried == 4) break;
        still();
        if (!n.performAction(can(n, upright) ? upright.getId() : down ? AccessibilityNodeInfo.ACTION_SCROLL_FORWARD : AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD)) continue;
        tried++;
        if (moved(was)) return;
      }
      if (job.finger == null) return;
      still();
      String made = byFinger("swipe", x, down ? low : high, x, down ? high : low, 300);
      Log.i(TAG, "live mode scroll by a finger: " + made + ", " + tried + " of " + lists.size() + " lists took the order and stayed");
    }

    /** Something that goes up and down. In Gmail the biggest thing that scrolls goes from mail to mail (18 Dec 2026). */
    private static boolean upright(AccessibilityNodeInfo n, AccessibilityNodeInfo.AccessibilityAction action) {
      return n.isScrollable() && n.getRangeInfo() == null && (can(n, action) || !sideways(n));
    }

    private static long area(AccessibilityNodeInfo n) {
      Rect r = new Rect();
      n.getBoundsInScreen(r);
      return (long) r.width() * r.height();
    }

    private boolean moved(String was) {
      for (long until = SystemClock.elapsedRealtime() + MOVED_MS; ; SystemClock.sleep(80)) {
        List<AccessibilityNodeInfo> kept = new ArrayList<AccessibilityNodeInfo>();
        PhoneScreenReader.readForJob(service, PhoneControlReceiver.ourAreas(false), kept, new String[]{""}, 0);
        if (!kept.isEmpty() && !marks(kept).equals(was)) return true;
        if (SystemClock.elapsedRealtime() >= until) return false;
      }
    }

    private String marks() {
      return marks(nodes);
    }

    /** Where everything on the page is. The time of a playing video is left out: it goes on by itself. */
    private static String marks(List<AccessibilityNodeInfo> of) {
      StringBuilder out = new StringBuilder();
      Rect r = new Rect();
      for (AccessibilityNodeInfo n : of) {
        CharSequence said = n.isPassword() ? null : n.getText() != null ? n.getText() : n.getContentDescription();
        if (n.getRangeInfo() != null || (said != null && PhoneSteps.TICKS.matcher(said).matches())) continue;
        n.getBoundsInScreen(r);
        out.append(n.getClassName()).append(r.left).append(',').append(r.top).append(',').append(r.bottom).append(said).append('\n');
      }
      return out.toString();
    }

    private static boolean landed(String made) {
      return "done".equals(made) || "unsure".equals(made);
    }

    /** A real touch in the middle of this: "done", "unsure", "no-link", or "covered" when something else would take it. */
    private String finger(AccessibilityNodeInfo node) {
      if (job.finger == null || node == null) return "no-link";
      int[] b = box(node);
      int x = (b[0] + b[2]) / 2, y = (b[1] + b[3]) / 2;
      if (PhoneScreenReader.keyboardArea(service).contains(x, y)) return "covered";
      for (AccessibilityNodeInfo n : under(x, y)) {
        if (!n.isClickable()) continue;
        if (!holds(n, node) && !holds(node, n)) return "covered";
        break;
      }
      String made = byFinger("tap", x, y, x, y, 0);
      Log.i(TAG, "live mode touch: " + made);
      return made;
    }

    private static boolean holds(AccessibilityNodeInfo outer, AccessibilityNodeInfo inner) {
      for (AccessibilityNodeInfo n = inner; n != null; n = n.getParent()) if (n.equals(outer)) return true;
      return false;
    }

    /** What the computer types in one go: a pause lets no more than this through. */
    private static final int PART = 40;

    private String byComputer(String text) {
      job.spent.enter("finger");
      try {
        // Text the computer refuses (live-finger.ts) goes whole, so that it is refused before any of it is typed.
        int part = text.matches("[\\x20-\\x7e]{1,500}") && !text.contains("%s") ? PART : Math.max(1, text.length());
        String made = "unsure";
        for (int from = 0; from == 0 || from < text.length(); from += part) {
          if (gone()) return "unsure";
          made = job.finger.make("type", 0, 0, 0, 0, 0, text.substring(from, Math.min(text.length(), from + part)));
          if (!landed(made)) return from == 0 ? made : "unsure";
        }
        return made;
      } finally {
        job.spent.exit();
      }
    }

    private void enterByComputer() {
      if (gone()) return;
      job.spent.enter("finger");
      try {
        job.finger.make("enter", 0, 0, 0, 0, 0, null);
      } finally {
        job.spent.exit();
      }
    }

    /**
     * One move of a finger. What this app itself has lying over the spot steps aside for it: the round button did lie
     * there on 18 Dec 2026, and the person was told that the link to the computer is down.
     */
    private String byFinger(String kind, int x1, int y1, int x2, int y2, int ms) {
      job.spent.enter("finger");
      try {
        return byFingerNow(kind, x1, y1, x2, y2, ms);
      } finally {
        job.spent.exit();
      }
    }

    private String byFingerNow(String kind, int x1, int y1, int x2, int y2, int ms) {
      if (job.finger == null) return "no-link";
      PhoneScreenReader.unsettle();
      // Both ends of a swipe or a drag.
      if (!mine(x1, y1) && !mine(x2, y2)) {
        if (gone()) return "unsure";
        return job.finger.make(kind, x1, y1, x2, y2, ms, null);
      }
      PhoneControlReceiver.aside(true);
      try {
        for (int i = 0; i < 20 && (mine(x1, y1) || mine(x2, y2)); i++) SystemClock.sleep(25);
        // A note counts itself gone before the system takes touches off its window, as before a picture of the screen.
        SystemClock.sleep(150);
        if (gone()) return "unsure";
        return job.finger.make(kind, x1, y1, x2, y2, ms, null);
      } finally {
        PhoneControlReceiver.aside(false);
      }
    }

    /** One of this app's own floating buttons covers the spot: a touch would press that one. */
    private boolean mine(int x, int y) {
      for (Rect ours : PhoneControlReceiver.ourAreas(true)) if (ours.contains(x, y)) return true;
      Rect r = new Rect();
      for (android.view.accessibility.AccessibilityWindowInfo w : service.getWindows()) {
        w.getBoundsInScreen(r);
        if (w.getType() != android.view.accessibility.AccessibilityWindowInfo.TYPE_SYSTEM || !r.contains(x, y)) continue;
        AccessibilityNodeInfo root = w.getRoot();
        if (root != null && service.getPackageName().contentEquals(String.valueOf(root.getPackageName()))) return true;
      }
      return false;
    }

    @Override
    public boolean typeAtCursor(String text) throws PhoneSteps.Stopped {
      job.spent.enter("press");
      try {
        return typeAtCursorNow(text);
      } finally {
        job.spent.exit();
      }
    }

    private boolean typeAtCursorNow(String text) throws PhoneSteps.Stopped {
      alive();
      AccessibilityNodeInfo field = service.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
      if (field != null && field.isEditable()) {
        if (field.isPassword()) return false;
        still();
        if (PhoneKeyboard.type(service, app, field, text, true, job.born)) return true;
        Bundle args = new Bundle();
        args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
        still();
        if (field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) return true;
      }
      // A keyboard is up, so something takes text, even if this app is not shown what.
      boolean keyboard = false;
      for (android.view.accessibility.AccessibilityWindowInfo w : service.getWindows()) {
        if (w.getType() == android.view.accessibility.AccessibilityWindowInfo.TYPE_INPUT_METHOD) keyboard = true;
      }
      still();
      return keyboard && (PhoneKeyboard.type(service, app, null, text, true, job.born)
          || job.finger != null && !"no-link".equals(byComputer(text)));
    }

    @Override
    public boolean stopsAtPin() {
      return job.stopsAtPin;
    }

    @Override
    public boolean fullAccess() {
      return job.fullAccess;
    }

    @Override
    public boolean offLimits() {
      return job.keepsOut && LiveModeService.isPrivate(service, app);
    }

    PhoneSteps.Screen read() throws PhoneSteps.Stopped {
      String xml = look();
      return xml == null ? null : PhoneSteps.readScreen(xml);
    }

    /** A PIN on the page's own keys. Read again when a key is no longer what it was: some pages shuffle them. */
    boolean pressKeys(LivePin gate, String value) throws PhoneSteps.Stopped {
      LivePin now = gate;
      for (int i = 0; i < value.length(); i++) {
        alive();
        AccessibilityNodeInfo key = nodeOf(now.keys[value.charAt(i) - '0']);
        String was = says(key);
        if (key == null || !key.refresh() || !was.equals(says(key))) {
          now = LivePin.on(read(), app);
          // Gone before the last digit: the page took a shorter one.
          if (now == null || now.keys == null) return i > 0;
          key = nodeOf(now.keys[value.charAt(i) - '0']);
        }
        while (key != null && !key.isClickable()) key = key.getParent();
        still();
        if (key == null || !key.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return false;
        SystemClock.sleep(90);
      }
      return true;
    }

    private static String says(AccessibilityNodeInfo n) {
      return n == null ? "" : n.getText() + "|" + n.getContentDescription();
    }

    /** A PIN or password into its box, or a digit into each, and Enter. False when the box did not keep it. */
    boolean fillBoxes(LivePin gate, String value) throws PhoneSteps.Stopped {
      AccessibilityNodeInfo box = null;
      for (int i = 0; i < gate.boxes.size(); i++) {
        alive();
        String part = gate.boxes.size() == 1 ? value : value.substring(i, i + 1);
        box = nodeOf(gate.boxes.get(i));
        if (box == null) return false;
        still();
        box.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
        Bundle args = new Bundle();
        args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, part);
        still();
        if (!box.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) return false;
        SystemClock.sleep(80);
        // It shows dots, one for each character; a page that has gone on by itself shows nothing.
        if (box.refresh() && box.getText() != null && !box.isShowingHintText() && box.getText().length() != part.length()) return false;
      }
      if (box != null && Build.VERSION.SDK_INT >= 30) {
        still();
        box.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.getId());
      }
      return box != null;
    }

    private AccessibilityNodeInfo nodeOf(PhoneSteps.Item item) {
      return item != null && item.index >= 0 && item.index < nodes.size() ? nodes.get(item.index) : null;
    }

    @Override
    public String act(String kind, PhoneSteps.Item item, String text) throws PhoneSteps.Stopped, PhoneSteps.Unable {
      return act(kind, item, text, null);
    }

    @Override
    public String act(String kind, PhoneSteps.Item item, String text, PhoneSteps.Item to)
        throws PhoneSteps.Stopped, PhoneSteps.Unable {
      job.spent.enter("press");
      try {
        return actNow(kind, item, text, to);
      } finally {
        job.spent.exit();
      }
    }

    private String actNow(String kind, PhoneSteps.Item item, String text, PhoneSteps.Item to)
        throws PhoneSteps.Stopped, PhoneSteps.Unable {
      alive();
      AccessibilityNodeInfo node = nodeOf(item);
      if ("back".equals(kind)) {
        still();
        service.performGlobalAction(android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_BACK);
      } else if ("home".equals(kind) || "recent_apps".equals(kind) || "notifications".equals(kind)
          || "quick_settings".equals(kind)) {
        still();
        service.performGlobalAction("home".equals(kind)
            ? android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_HOME
            : "recent_apps".equals(kind) ? android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_RECENTS
            : "notifications".equals(kind) ? android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS
            : android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_QUICK_SETTINGS);
        SystemClock.sleep(500); // the panel or the home screen slides in
      } else if ("long_press".equals(kind)) {
        if (node == null) throw new PhoneSteps.Unable("the element to press and hold is gone");
        AccessibilityNodeInfo at = node;
        while (at != null && !at.isLongClickable()) at = at.getParent();
        still();
        if (at == null || !at.performAction(AccessibilityNodeInfo.ACTION_LONG_CLICK)) {
          int[] b = box(node);
          pointer("hold", (b[0] + b[2]) / 2, (b[1] + b[3]) / 2, (b[0] + b[2]) / 2, (b[1] + b[3]) / 2, 800);
        }
      } else if (PhoneSteps.SWIPES.contains(kind)) {
        still();
        if (!nodeSwipe(kind, node)) {
          android.util.DisplayMetrics screen = new android.util.DisplayMetrics();
          service.getSystemService(android.view.WindowManager.class).getDefaultDisplay().getRealMetrics(screen);
          int[] p = PhoneSteps.swipePoints(kind, box(node), screen.widthPixels, screen.heightPixels);
          // No computer watching: what lies under the swipe scrolls itself, as far as it can.
          still();
          if (job.pointer || !listSwipe(p[0], p[1], p[2], p[3])) pointer("swipe", p[0], p[1], p[2], p[3], 300);
        }
      } else if ("drag".equals(kind)) {
        if (node == null || nodeOf(to) == null) throw new PhoneSteps.Unable("the element to drag, or its place, is gone");
        int[] from = box(node), onto = box(nodeOf(to));
        pointer("drag", (from[0] + from[2]) / 2, (from[1] + from[3]) / 2,
            (onto[0] + onto[2]) / 2, (onto[1] + onto[3]) / 2, 1500);
      } else if ("enter".equals(kind)) {
        AccessibilityNodeInfo focus = service.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
        still();
        boolean went = focus != null && Build.VERSION.SDK_INT >= 30
            && focus.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.getId());
        still();
        if (!went && job.finger != null) enterByComputer();
      } else if ("scroll_down".equals(kind) || "scroll_up".equals(kind)) {
        still();
        scroll("scroll_down".equals(kind));
      } else if ("type".equals(kind) && node != null) {
        // Read before the click, which drops the selection: text selected as a whole is typed over.
        boolean over = false;
        if (!node.isPassword()) {
          node.refresh();
          String held = DictationTextCleaner.fieldText(node.getText() == null ? null : node.getText().toString(),
              node.getHintText() == null ? null : node.getHintText().toString(), node.isShowingHintText());
          over = PhoneSteps.allSelected(held, node.getTextSelectionStart(), node.getTextSelectionEnd());
        }
        // The click opens the keyboard, and may rebuild the box or move the cursor to another one.
        still();
        AccessibilityNodeInfo field = tapped(service, node);
        if (field.isPassword()) field = node;
        // A note, a mail or a message body keeps what it holds: the text goes after it, never over it (19 Dec 2026:
        // typing into Keep replaced a list that was there). A one-line box, such as a search, is replaced.
        String old = DictationTextCleaner.fieldText(field.getText() == null ? null : field.getText().toString(),
            field.getHintText() == null ? null : field.getHintText().toString(), field.isShowingHintText());
        boolean adds = !over && field.isMultiLine() && !old.trim().isEmpty() && !PhoneSteps.holds(old, text);
        if (over) Log.i(TAG, "phone job: typed over the selected text");
        String put = adds && !old.endsWith("\n") ? "\n" + text : text;
        if (adds) {
          Bundle end = new Bundle();
          end.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, old.length());
          end.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, old.length());
          still();
          field.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, end);
          SystemClock.sleep(100);
        }
        still();
        boolean keyed = PhoneKeyboard.type(service, app, field, put, !adds, job.born);
        Log.i(TAG, "phone job: typed " + (keyed ? "as a keyboard" : "from outside") + (adds ? ", after what was there" : ""));
        if (!keyed) {
          Bundle args = new Bundle();
          args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, adds ? old + put : text);
          still();
          if (!field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) Log.w(TAG, "phone job: the box refused the text");
        }
        // Read back: what was there must still be there, and the new text with it.
        if (adds && field.refresh()) {
          String now = field.getText() == null ? "" : field.getText().toString();
          if (!PhoneSteps.holds(now, old.trim()) || !PhoneSteps.holds(now, text)) {
            Log.w(TAG, "phone job: the box lost what it held or the new text");
            throw new PhoneSteps.Unable("typing did not keep what the box held; it now reads: " + (now.length() > 200 ? now.substring(0, 200) : now));
          }
        }
      } else if (node != null) {
        // tap, turn_on, turn_off: the item itself, or the nearest clickable one holding it.
        still();
        touched = "tap".equals(kind) && FINGER_APPS.contains(app) && landed(finger(node));
        AccessibilityNodeInfo at = touched ? null : node;
        while (at != null && !at.isClickable()) at = at.getParent();
        still();
        if (at != null) at.performAction(AccessibilityNodeInfo.ACTION_CLICK);
      }
      // Typing, Enter and a list or finger that moves keep their full rest: half of the change is no new page.
      if ("type".equals(kind) || "enter".equals(kind) || "scroll_down".equals(kind) || "scroll_up".equals(kind)
          || PhoneSteps.SWIPES.contains(kind) || "drag".equals(kind)) {
        SystemClock.sleep(250);
      } else {
        rest(250);
      }
      return look();
    }

    @Override
    public void pause(long ms) throws PhoneSteps.Stopped {
      job.spent.enter("pause");
      try {
        pauseNow(ms);
      } finally {
        job.spent.exit();
      }
    }

    /** The rest after a press: all of it, or less once the screen is clearly another one. */
    // Known limit: a page that changed by itself since the last look ends the rest although the press did nothing.
    private void rest(long most) throws PhoneSteps.Stopped {
      if (!job.brisk || shown == null) SystemClock.sleep(most);
      else untilAnother(most, shown);
    }

    /** Reads beside the job's own looks, so nodes, app and shown stay as they were. */
    private void untilAnother(long most, String was) throws PhoneSteps.Stopped {
      long until = SystemClock.elapsedRealtime() + most;
      SystemClock.sleep(Math.min(PhoneSteps.REST_FIRST_MS, most));
      while (true) {
        still();
        long left = until - SystemClock.elapsedRealtime();
        // A read takes time of its own: one that could outlast the wait would add to it.
        if (!PhoneSteps.canRead(left, PhoneScreenReader.readMs)) {
          if (left > 0) SystemClock.sleep(left);
          return;
        }
        String now = PhoneScreenReader.readForJob(service, PhoneControlReceiver.ourAreas(false),
            new ArrayList<AccessibilityNodeInfo>(), new String[]{""}, 0);
        if (PhoneSteps.another(was, now)) {
          long saved = until - SystemClock.elapsedRealtime();
          if (saved > 0) {
            owed = saved;
            job.waitsCut++;
            job.waitsCutMs += saved;
          }
          return;
        }
        left = until - SystemClock.elapsedRealtime();
        if (left > 0) SystemClock.sleep(Math.min(PhoneSteps.REST_STEP_MS, left));
      }
    }

    @Override
    public void pauseUntilAnother(long ms, String was) throws PhoneSteps.Stopped {
      if (!job.brisk || was == null) {
        pause(ms);
        return;
      }
      job.spent.enter("pause");
      try {
        untilAnother(ms, was);
        alive();
      } finally {
        job.spent.exit();
      }
    }

    private void pauseNow(long ms) throws PhoneSteps.Stopped {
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
      return picture(false);
    }

    /** whole: everything on the screen, so a place in the picture is a place on the screen. */
    byte[] picture(boolean whole) throws PhoneSteps.Stopped {
      job.spent.enter("picture");
      try {
        return pictureNow(whole);
      } finally {
        job.spent.exit();
      }
    }

    private byte[] pictureNow(boolean whole) throws PhoneSteps.Stopped {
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
        if (attempt == 0 && !whole && Build.VERSION.SDK_INT >= 34) {
          android.view.accessibility.AccessibilityNodeInfo root = service.getRootInActiveWindow();
          if (root != null) window = root.getWindowId();
        }
        final boolean ownWindow = window >= 0;
        // Floating notes are in a picture of the whole screen: they step out of it and come back.
        LivePanelDeck notes = ownWindow ? null : LivePanelDeck.peek();
        if (notes != null && !notes.up()) notes = null;
        if (notes != null) {
          notes.aside(true);
          SystemClock.sleep(150);
        }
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
        } finally {
          if (notes != null) notes.aside(false);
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
          // Only a part was asked for: clipped once more to what the picture really has.
          Rect from = null;
          if (part != null) {
            from = new Rect(part[0], part[1], part[0] + part[2], part[1] + part[3]);
            if (!from.intersect(0, 0, w, h)) {
              wrapped.recycle();
              return null;
            }
            w = from.width();
            h = from.height();
          }
          float scale = Math.min(0.5f, 800f / Math.max(w, h));
          scale = Math.max(scale, 280f / Math.max(1, Math.min(w, h)));
          if (longest > 0) scale = HandsRules.scale(longest, w, h);
          int sw = Math.max(1, Math.round(w * scale)), sh = Math.max(1, Math.round(h * scale));
          int wide = sw, high = sh;
          // A part is enlarged, and framed in grey where it stays too narrow to be judged.
          if (from != null) {
            int[] framed = HandsRules.framed(w, h, longest);
            sw = framed[0];
            sh = framed[1];
            wide = framed[2];
            high = framed[3];
          }
          Bitmap small = Bitmap.createBitmap(wide, high, Bitmap.Config.ARGB_8888,
              false, ColorSpace.get(ColorSpace.Named.SRGB));
          android.graphics.Canvas canvas = new android.graphics.Canvas(small);
          canvas.drawColor(from == null ? android.graphics.Color.BLACK : android.graphics.Color.rgb(128, 128, 128));
          int left = (wide - sw) / 2, top = (high - sh) / 2;
          canvas.drawBitmap(wrapped, from, new Rect(left, top, left + sw, top + sh),
              new android.graphics.Paint(android.graphics.Paint.FILTER_BITMAP_FLAG));
          wrapped.recycle();
          ByteArrayOutputStream jpeg = new ByteArrayOutputStream();
          small.compress(png ? Bitmap.CompressFormat.PNG : Bitmap.CompressFormat.JPEG, 75, jpeg);
          small.recycle();
          lastPicture = wide + "x" + high + ", " + (jpeg.size() / 1024) + " KB";
          shotSize = new int[]{sw, sh, w, h, wide, high};
          shotFrom = from == null ? new int[]{0, 0} : new int[]{from.left, from.top};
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

  // --- The running summary, from the assistant's server ----------------------------

  private static final class Summary implements PhoneSteps.Notes {
    final String jobId;
    final Map<String, Object> progress;
    private final java.util.concurrent.atomic.AtomicBoolean busy = new java.util.concurrent.atomic.AtomicBoolean(false);
    private volatile Map<String, Object> newest;
    private final Context context;
    private final PhoneRemote.Server from;

    Summary(Context context, String jobId, Map<String, Object> progress, PhoneRemote.Server from) {
      this.context = context;
      this.jobId = jobId;
      this.progress = progress;
      this.from = from;
    }

    @Override
    public void offer(final String goal, final List<Map<String, Object>> history) {
      // One at a time: a summary still on its way is caught up by the next offer.
      if (!busy.compareAndSet(false, true)) return;
      final Map<String, Object> before = newest;
      new Thread("phone-summary") {
        @Override
        public void run() {
          try {
            int covered = before == null ? 0 : ((Number) before.get("actions")).intValue();
            List<Object> lines = new ArrayList<Object>();
            for (Map<String, Object> entry : history.subList(Math.min(covered, history.size()), history.size())) {
              lines.add(PhoneSteps.actionLine(entry));
            }
            Map<String, Object> sent = new LinkedHashMap<String, Object>();
            sent.put("job", jobId);
            sent.put("goal", goal);
            sent.put("summary", before == null ? "" : before.get("text"));
            sent.put("covered", covered);
            sent.put("actions", lines);
            String text = PhoneRemote.summary(context, from, MiniJson.write(sent));
            if (text == null) return;
            Map<String, Object> made = new LinkedHashMap<String, Object>();
            made.put("text", text);
            made.put("actions", history.size());
            newest = made;
          } catch (RuntimeException e) {
            Log.w(TAG, "phone summary failed: " + e.getClass().getSimpleName());
          } finally {
            busy.set(false);
          }
        }
      }.start();
    }

    @Override
    public Map<String, Object> latest() {
      Map<String, Object> now = newest;
      if (now != null) progress.put("summaries", now.get("actions"));
      return now;
    }
  }

  // --- Jev ----------------------------------------------------------------------

  private static final class Ask implements PhoneSteps.Asker {
    final String key;
    private final PhoneSteps.Spent spent;

    Ask(String key, PhoneSteps.Spent spent) {
      this.key = key;
      this.spent = spent;
    }

    @Override
    public Map<String, Object> ask(Map<String, Object> state, Map<String, Object> questions)
        throws PhoneSteps.Unavailable {
      return ask(state, questions, null);
    }

    @Override
    public Map<String, Object> ask(Map<String, Object> state, Map<String, Object> questions, byte[] picture)
        throws PhoneSteps.Unavailable {
      spent.enter("jev");
      try {
        return send(state, questions, picture);
      } finally {
        spent.exit();
      }
    }

    private Map<String, Object> send(Map<String, Object> state, Map<String, Object> questions, byte[] picture)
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
