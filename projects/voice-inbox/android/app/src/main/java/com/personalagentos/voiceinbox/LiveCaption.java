package com.personalagentos.voiceinbox;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.RectF;
import android.text.Layout;
import android.text.TextUtils;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.TextView;

/**
 * The words of live voice control on the screen: see-through letters with no bar and no
 * ground behind them, low on the screen like a film's subtitles, gone by themselves
 * (operator, 18 Dec 2026). Touches go through to the app below, and an app below a window
 * that takes no touches still reads as visible, so nothing on the screen is hidden by it.
 *
 * The window stays up, empty, while live mode is on: it also keeps the screen from
 * going dark in the middle of a job. Main thread only.
 */
final class LiveCaption {

  private static final String TAG = "VoiceInbox";
  static final String WINDOW_TITLE = "PaLiveCaption";
  private static final float SEE_THROUGH = 0.8f;
  private static final int LINES = 3;
  /** A question that waits for a yes is shown whole: so many lines, in smaller type where that is not enough. */
  private static final int ASKED_LINES = 8;
  private static final float SIZE = 14, SMALLEST = 8;

  final DictationAccessibilityService host;
  private final FrameLayout box;
  /** The same words twice: dark outlines below, light letters above, so they read on any app. */
  private final TextView outline;
  private final TextView letters;
  private String shown = "";
  private boolean whole;
  private float size = SIZE;
  private final WindowManager.LayoutParams params;
  private final float density;
  /** The one that is up, for the floating notes, which must not lie over its words. */
  private static LiveCaption up;

  /** null when the window could not be put up; live mode works on without words. */
  static LiveCaption over(DictationAccessibilityService service) {
    try {
      return new LiveCaption(service);
    } catch (RuntimeException e) {
      Log.w(TAG, "live mode words: " + e.getClass().getSimpleName());
      return null;
    }
  }

  private LiveCaption(DictationAccessibilityService service) {
    host = service;
    float d = service.getResources().getDisplayMetrics().density;
    density = d;
    box = new Box(service);
    box.setWillNotDraw(false);
    box.setPadding(Math.round(28 * d), 0, Math.round(28 * d), 0);
    box.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
    outline = line(service, Color.BLACK);
    outline.getPaint().setStyle(Paint.Style.STROKE);
    outline.getPaint().setStrokeJoin(Paint.Join.ROUND);
    outline.getPaint().setStrokeWidth(2.6f * d);
    letters = line(service, Color.WHITE);
    box.addView(outline);
    box.addView(letters);
    box.setAlpha(0f);
    params = new WindowManager.LayoutParams(
        WindowManager.LayoutParams.MATCH_PARENT,
        WindowManager.LayoutParams.WRAP_CONTENT,
        WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
            | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
            | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON,
        PixelFormat.TRANSLUCENT);
    params.setTitle(WINDOW_TITLE);
    params.gravity = Gravity.BOTTOM | Gravity.FILL_HORIZONTAL;
    params.y = Math.round(84 * d);
    service.getSystemService(WindowManager.class).addView(box, params);
    up = this;
  }

  /**
   * Above what was put up since: a question drawn behind a note could not be read (the phone, 27 Dec 2026). It takes no
   * touches, so nothing under it is lost. Main thread.
   */
  static void raise() {
    if (up != null) {
      try {
        WindowManager windows = up.host.getSystemService(WindowManager.class);
        windows.removeViewImmediate(up.box);
        windows.addView(up.box, up.params);
      } catch (RuntimeException e) {
        Log.w(TAG, "live mode words raise: " + e.getClass().getSimpleName());
      }
    }
    // Also while there are no words: paused, only the signs are up.
    LiveControls.raise();
  }

  /** Clear of live mode's Pause and Stop while they are up. Main thread. */
  void lift(boolean higher) {
    int y = Math.round((higher ? 112 : 84) * density);
    if (params.y == y) return;
    params.y = y;
    try {
      host.getSystemService(WindowManager.class).updateViewLayout(box, params);
    } catch (RuntimeException e) {
      Log.w(TAG, "live mode words lift: " + e.getClass().getSimpleName());
    }
  }

  /** A note moved: the words may now lie over it, or no longer. Main thread. */
  static void redraw() {
    if (up != null) up.box.invalidate();
  }

  /** Draws a faint dark ground behind the words while a note lies under them, so the two texts do not mix. */
  private final class Box extends FrameLayout {
    private final Paint ground = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final RectF behind = new RectF();
    private final int[] at = new int[2];

    Box(Context context) {
      super(context);
      ground.setColor(0xE6060B1A);
    }

    @Override
    protected void onDraw(Canvas canvas) {
      LivePanelDeck deck = LivePanelDeck.peek();
      Layout words = letters.getLayout();
      if (deck == null || words == null || shown.isEmpty()) return;
      float left = words.getWidth(), right = 0;
      int lines = Math.min(words.getLineCount(), letters.getMaxLines());
      for (int i = 0; i < lines; i++) {
        left = Math.min(left, words.getLineLeft(i));
        right = Math.max(right, words.getLineRight(i));
      }
      if (right <= left) return;
      float pad = 8 * density;
      behind.set(letters.getLeft() + left - pad, letters.getTop() - pad / 2, letters.getLeft() + right + pad,
          letters.getTop() + words.getLineBottom(lines - 1) + pad / 2);
      getLocationOnScreen(at);
      if (deck.under(new int[]{at[0] + Math.round(behind.left), at[1] + Math.round(behind.top),
          Math.round(behind.width()), Math.round(behind.height())})) {
        canvas.drawRoundRect(behind, 12 * density, 12 * density, ground);
      }
    }
  }

  private static TextView line(Context host, int color) {
    TextView view = new TextView(host);
    view.setTextColor(color);
    view.setTextSize(SIZE);
    view.setTypeface(null, android.graphics.Typeface.BOLD);
    view.setGravity(Gravity.CENTER_HORIZONTAL);
    view.setMaxLines(LINES);
    view.setEllipsize(TextUtils.TruncateAt.END);
    return view;
  }

  private void sized(float sp, int lines) {
    size = sp;
    for (TextView view : new TextView[]{outline, letters}) {
      view.setTextSize(sp);
      view.setMaxLines(lines);
    }
  }

  /** Once laid out: smaller type while a whole question does not fit. */
  private void fit() {
    Layout words = letters.getLayout();
    if (!whole || words == null || size <= SMALLEST) return;
    int last = Math.min(words.getLineCount(), ASKED_LINES) - 1;
    if (words.getLineCount() <= ASKED_LINES && (last < 0 || words.getEllipsisCount(last) == 0)) return;
    sized(size - 1, ASKED_LINES);
    box.post(new Runnable() {
      @Override
      public void run() {
        fit();
        box.invalidate();
      }
    });
  }

  /** "" lets the words fade. asked: these are a question that waits for a yes. */
  void show(String text, boolean asked) {
    if (text.equals(shown) && (asked == whole || text.isEmpty())) return;
    shown = text;
    box.animate().cancel();
    if (text.isEmpty()) {
      box.animate().alpha(0f).setDuration(250);
      return;
    }
    whole = asked;
    sized(SIZE, asked ? ASKED_LINES : LINES);
    outline.setText(text);
    letters.setText(text);
    box.invalidate();
    // The words are laid out only after this: drawn once more then, the ground has their size.
    box.post(new Runnable() {
      @Override
      public void run() {
        fit();
        box.invalidate();
      }
    });
    box.animate().alpha(SEE_THROUGH).setDuration(120);
  }

  void remove() {
    if (up == this) up = null;
    try {
      host.getSystemService(WindowManager.class).removeViewImmediate(box);
    } catch (RuntimeException e) {
      Log.w(TAG, "live mode words removal: " + e.getClass().getSimpleName());
    }
  }
}
