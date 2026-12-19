package com.personalagentos.voiceinbox;

import android.content.Context;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.PixelFormat;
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

  final DictationAccessibilityService host;
  private final FrameLayout box;
  /** The same words twice: dark outlines below, light letters above, so they read on any app. */
  private final TextView outline;
  private final TextView letters;
  private String shown = "";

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
    box = new FrameLayout(service);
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
    WindowManager.LayoutParams params = new WindowManager.LayoutParams(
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
  }

  private static TextView line(Context host, int color) {
    TextView view = new TextView(host);
    view.setTextColor(color);
    view.setTextSize(14);
    view.setTypeface(null, android.graphics.Typeface.BOLD);
    view.setGravity(Gravity.CENTER_HORIZONTAL);
    view.setMaxLines(LINES);
    view.setEllipsize(TextUtils.TruncateAt.END);
    return view;
  }

  /** "" lets the words fade. */
  void show(String text) {
    if (text.equals(shown)) return;
    shown = text;
    box.animate().cancel();
    if (text.isEmpty()) {
      box.animate().alpha(0f).setDuration(250);
      return;
    }
    outline.setText(text);
    letters.setText(text);
    box.animate().alpha(SEE_THROUGH).setDuration(120);
  }

  void remove() {
    try {
      host.getSystemService(WindowManager.class).removeViewImmediate(box);
    } catch (RuntimeException e) {
      Log.w(TAG, "live mode words removal: " + e.getClass().getSimpleName());
    }
  }
}
