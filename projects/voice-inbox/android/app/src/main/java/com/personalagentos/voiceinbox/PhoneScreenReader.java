package com.personalagentos.voiceinbox;

import android.graphics.Rect;
import android.os.Build;
import android.os.SystemClock;
import android.util.Base64;
import android.util.Log;
import android.view.accessibility.AccessibilityNodeInfo;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.zip.GZIPOutputStream;

/**
 * Reads the screen in front as text for a running phone-control session, through
 * the dictation service. It replaces uiautomator, which took about four seconds
 * a look and switched this service (and the banner's top layer) off meanwhile.
 *
 * Only PhoneControlReceiver calls it, and only while the banner is up: nothing
 * is read at any other time, kept, or logged. Every app is read; a password
 * field still gives no text.
 *
 * The reply is "tree:<pieces of text>:<gzip, base64>", the XML shape uiautomator
 * wrote with false and empty attributes left out, or "tree-none:<why>".
 */
final class PhoneScreenReader {

  private static final String TAG = "VoiceInbox";
  /** Two equal looks this far apart mean the screen has stopped moving. */
  private static final long SETTLE_GAP_MS = 120;
  /** A screen that never rests (video, counters) is taken as it is after this. */
  static final long SETTLE_LIMIT_MS = 1500;
  private static final int MAX_NODES = 1500;
  private static final int MAX_DEPTH = 60;
  private static final int MAX_TEXT = 300;

  /** A settled read older than this is read afresh. */
  private static final long KNOWN_MS = 20_000;

  /** The last screen that was seen to rest, and when. One object, so the two always belong together. */
  static final class Settled {
    final String xml;
    final long at = SystemClock.elapsedRealtime();
    /** After a pause the person had the phone: the screen from before is then worth nothing. */
    private final int pauses = PhoneControlReceiver.pauses();

    private Settled(String xml) {
      this.xml = xml;
    }
  }

  static volatile Settled settled;
  /** Counts up before whatever changes the screen, so that a read begun before it is not kept after it. */
  private static volatile int changes;

  static void unsettle() {
    changes++;
    settled = null;
  }
  /** How long the last single read of a window took. */
  static volatile long readMs = PhoneSteps.READ_MS_FIRST;

  private int nodes = 0;
  private int texts = 0;
  private final StringBuilder out = new StringBuilder(16_384);

  /** The windows of ours that lie over the app: the banner and live mode's floating notes. */
  private final int[][] ours;
  /** The keyboard's own area while it is up (empty otherwise), and the window read. */
  private final Rect keyboard;
  private final Rect screen = new Rect();
  /** For a job on the phone (PhoneJobRunner): every node read, by its i="..." number. */
  private final java.util.List<AccessibilityNodeInfo> keep;

  private PhoneScreenReader(java.util.List<Rect> over, Rect keyboard, java.util.List<AccessibilityNodeInfo> keep) {
    ours = new int[over.size()][];
    for (int i = 0; i < ours.length; i++) {
      Rect a = over.get(i);
      ours[i] = new int[]{a.left, a.top, a.right, a.bottom};
    }
    this.keyboard = keyboard;
    this.keep = keep;
  }

  /**
   * Where the keyboard really is, from the window list (empty when it is down). Its
   * window spans the whole screen; only this area holds keys.
   */
  static Rect keyboardArea(DictationAccessibilityService service) {
    Rect area = new Rect();
    try {
      for (android.view.accessibility.AccessibilityWindowInfo w : service.getWindows()) {
        if (w.getType() == android.view.accessibility.AccessibilityWindowInfo.TYPE_INPUT_METHOD) {
          w.getBoundsInScreen(area);
          break;
        }
      }
    } catch (RuntimeException e) {
      area.setEmpty();
    }
    return area;
  }

  /**
   * The settled screen as plain XML for PhoneSteps, each node numbered (i="n")
   * and kept in nodes so the job can act on it; front gets the app's package.
   * null when there is no window to read.
   */
  static String readForJob(DictationAccessibilityService service, java.util.List<Rect> over,
      java.util.List<AccessibilityNodeInfo> nodes, String[] front) {
    return readForJob(service, over, nodes, front, SETTLE_LIMIT_MS);
  }

  /** most: how long a screen that keeps moving may take to rest. 0 takes it as it is. */
  static String readForJob(DictationAccessibilityService service, java.util.List<Rect> over,
      java.util.List<AccessibilityNodeInfo> nodes, String[] front, long most) {
    return readForJob(service, over, nodes, front, most, false);
  }

  /**
   * known: a first read equal to the screen that rested a moment ago needs no second one; the held text itself
   * is returned then, so the caller can tell.
   */
  static String readForJob(DictationAccessibilityService service, java.util.List<Rect> over,
      java.util.List<AccessibilityNodeInfo> nodes, String[] front, long most, boolean known) {
    if (service == null) return null;
    Settled held = known ? settled : null;
    if (held != null && held.pauses != PhoneControlReceiver.pauses()) held = null;
    int seen = changes;
    // An empty first read leaves last empty too, so "first" is its own flag.
    boolean first = true;
    long limit = SystemClock.elapsedRealtime() + most;
    String last = "";
    try {
      while (true) {
        long began = SystemClock.elapsedRealtime();
        if (Build.VERSION.SDK_INT >= 33) service.clearCache();
        AccessibilityNodeInfo root = service.getRootInActiveWindow();
        String now = "";
        java.util.List<AccessibilityNodeInfo> kept = new java.util.ArrayList<AccessibilityNodeInfo>();
        if (root != null) {
          if (Build.VERSION.SDK_INT < 33) root.refresh();
          front[0] = root.getPackageName() == null ? "" : root.getPackageName().toString();
          PhoneScreenReader one = new PhoneScreenReader(over, keyboardArea(service), kept);
          root.getBoundsInScreen(one.screen);
          one.out.append("<hierarchy>");
          one.node(root, 0);
          now = one.out.append("</hierarchy>").toString();
          readMs = SystemClock.elapsedRealtime() - began;
        }
        boolean late = SystemClock.elapsedRealtime() >= limit;
        if (held != null && first && now.equals(held.xml)) {
          long age = SystemClock.elapsedRealtime() - held.at;
          if (age >= SETTLE_GAP_MS && age <= KNOWN_MS) {
            nodes.addAll(kept);
            return held.xml;
          }
        }
        // The numbers differ between looks only through the nodes themselves.
        if (!now.isEmpty() && (now.equals(last) || late)) {
          if (now.equals(last) && seen == changes) settled = new Settled(now);
          nodes.addAll(kept);
          return now;
        }
        if (late) return null;
        last = now;
        first = false;
        SystemClock.sleep(SETTLE_GAP_MS);
      }
    } catch (Exception e) {
      Log.w(TAG, "phone screen read for a job failed: " + e.getClass().getSimpleName());
      return null;
    }
  }

  /** Blocks for up to two seconds or so: never call it on the main thread. */
  static String read(DictationAccessibilityService service, java.util.List<Rect> over) {
    if (service == null) return "tree-none:no-service";
    long limit = SystemClock.elapsedRealtime() + SETTLE_LIMIT_MS;
    String last = "";
    int texts = 0;
    try {
      while (true) {
        // Changes inside an app do not reach this service as events, so look afresh.
        if (Build.VERSION.SDK_INT >= 33) service.clearCache();
        AccessibilityNodeInfo root = service.getRootInActiveWindow();
        String now = "";
        if (root != null) {
          if (Build.VERSION.SDK_INT < 33) root.refresh();
          PhoneScreenReader one = new PhoneScreenReader(over, keyboardArea(service), null);
          root.getBoundsInScreen(one.screen);
          one.out.append("<hierarchy>");
          one.node(root, 0);
          root.recycle();
          now = one.out.append("</hierarchy>").toString();
          texts = one.texts;
        }
        boolean late = SystemClock.elapsedRealtime() >= limit;
        if (!now.isEmpty() && (now.equals(last) || late)) return "tree:" + texts + ":" + pack(now);
        if (late) return "tree-none:no-window";
        last = now;
        SystemClock.sleep(SETTLE_GAP_MS);
      }
    } catch (Exception e) {
      Log.w(TAG, "phone screen read failed: " + e.getClass().getSimpleName());
      return "tree-none:failed";
    }
  }

  private void node(AccessibilityNodeInfo n, int depth) {
    if (nodes >= MAX_NODES || depth > MAX_DEPTH) return;
    Rect r = new Rect();
    n.getBoundsInScreen(r);
    // Android calls whatever lies under our own banner invisible, which hid the search
    // boxes of Maps and the Play Store (2026-12-17). A tap there moves the banner first.
    // Results that appear while the keyboard slides up are all called invisible, even
    // above the keys, until the keyboard closes or opens again (Settings search,
    // 18 Dec 2026): with the keyboard up, a node outside its keys still counts.
    // A bar only partly under the banner still holds buttons that are wholly under it: YouTube's
    // Search sat in a top bar whose middle was above the banner, and went unread (18 Dec 2026).
    // The floating notes of live mode are ours too (27 Dec 2026): what lies under any of them is still there.
    if (!n.isVisibleToUser() && (r.isEmpty() || !(PhoneSteps.underBanner(
            new int[]{r.left, r.top, r.right, r.bottom}, ours, n.getChildCount() > 0)
        || (!keyboard.isEmpty() && screen.contains(r.centerX(), r.centerY())
            && !keyboard.contains(r.centerX(), r.centerY()))))) return;
    nodes++;
    if (keep != null) {
      out.append("<node i=\"").append(keep.size()).append('"');
      keep.add(n);
    } else {
      out.append("<node");
    }
    boolean password = n.isPassword();
    boolean hintShown = n.isShowingHintText();
    text("class", n.getClassName());
    text("package", n.getPackageName());
    text("resource-id", n.getViewIdResourceName());
    boolean said = text("text", password || hintShown ? null : n.getText());
    said |= text("content-desc", n.getContentDescription());
    said |= text("hint", n.getHintText());
    if (said) texts++;
    flag("clickable", n.isClickable());
    flag("checkable", n.isCheckable());
    flag("checked", n.isCheckable() && n.isChecked());
    flag("editable", n.isEditable());
    flag("focused", n.isFocused());
    flag("selected", n.isSelected());
    flag("scrollable", n.isScrollable());
    flag("password", password);
    if (!n.isEnabled()) out.append(" enabled=\"false\"");
    out.append(" bounds=\"[").append(r.left).append(',').append(r.top).append("][")
        .append(r.right).append(',').append(r.bottom).append("]\">");
    for (int i = 0; i < n.getChildCount(); i++) {
      AccessibilityNodeInfo child = n.getChild(i);
      if (child == null) continue;
      node(child, depth + 1);
      if (keep == null) child.recycle();
    }
    out.append("</node>");
  }

  private void flag(String name, boolean on) {
    if (on) out.append(' ').append(name).append("=\"true\"");
  }

  private boolean text(String name, CharSequence value) {
    if (value == null || value.length() == 0) return false;
    out.append(' ').append(name).append("=\"");
    int end = Math.min(value.length(), MAX_TEXT);
    for (int i = 0; i < end; i++) {
      char c = value.charAt(i);
      if (c == '&') out.append("&amp;");
      else if (c == '<') out.append("&lt;");
      else if (c == '>') out.append("&gt;");
      else if (c == '"') out.append("&quot;");
      else if (c < ' ' || c >= '\uFFFE') out.append(' ');
      else if (Character.isHighSurrogate(c) && i + 1 < end
          && Character.isLowSurrogate(value.charAt(i + 1))) out.append(c).append(value.charAt(++i));
      else if (!Character.isSurrogate(c)) out.append(c);
    }
    out.append('"');
    return true;
  }

  private static String pack(String xml) throws java.io.IOException {
    ByteArrayOutputStream bytes = new ByteArrayOutputStream();
    try (GZIPOutputStream zip = new GZIPOutputStream(bytes)) {
      zip.write(xml.getBytes(StandardCharsets.UTF_8));
    }
    return Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP);
  }
}
