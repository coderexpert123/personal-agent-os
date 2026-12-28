package com.personalagentos.voiceinbox;

import android.animation.Animator;
import android.animation.AnimatorListenerAdapter;
import android.animation.ValueAnimator;
import android.app.KeyguardManager;
import android.content.BroadcastReceiver;
import android.content.ComponentCallbacks;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.res.Configuration;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.Typeface;
import android.hardware.display.DisplayManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.text.Layout;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.TextUtils;
import android.text.style.StyleSpan;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.Choreographer;
import android.view.Display;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.VelocityTracker;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.view.animation.DecelerateInterpolator;
import android.view.animation.OvershootInterpolator;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The windows of live mode's floating notes (operator, 27 Dec 2026: "put it on the screen in terms of a floating note,
 * which I can then decide to save ... minimize that note and fetch that note to see it again"). One window a note, one
 * for the orb that holds the small ones and one for the orb's titles. What there is lives in LivePanels.
 *
 * It outlives live mode: the notes stay up after it ends, so it has its own handler, its own thread for saving and its
 * own eye on the screen. A screen that goes off takes every window at once, since an accessibility overlay would show
 * on the lock screen. No note's text goes to the log or to disk. Windows are touched on the main thread only.
 */
final class LivePanelDeck {

  private static final String TAG = "VoiceInbox";
  static final String WINDOW_TITLE = "PaLivePanel";
  private static final int GLASS = 0xF00B1230, CYAN = 0xFF5CE1FF, VIOLET = 0xFFA78BFA, WHITE = 0xFFEAF6FF;
  private static final float GHOST = 0.35f;
  private static final String RETRY = "Could not save. Tap to try again.";

  private static volatile LivePanelDeck only;

  static synchronized LivePanelDeck get(Context context) {
    if (only == null) only = new LivePanelDeck(context.getApplicationContext());
    return only;
  }

  /** null while live mode was never on. */
  static LivePanelDeck peek() {
    return only;
  }

  final LivePanels notes = new LivePanels();
  private final Context app;
  private final Handler main = new Handler(Looper.getMainLooper());
  private final ExecutorService saver = Executors.newSingleThreadExecutor();
  private final DictationApiClient client;

  private DictationAccessibilityService host;
  /** In the order they lie, the last one in front. */
  private final Map<String, Note> windows = new LinkedHashMap<String, Note>();
  private Orb orb;
  private Titles titles;
  private final Set<String> saving = new HashSet<String>();
  private final Set<String> failed = new HashSet<String>();
  /** Closed or on the way into the orb: no longer in windows, but on the screen until the animation ends. */
  private final Set<Note> going = new HashSet<Note>();
  /** Until then (uptime) one of the computer's touches may come. */
  private long touchUntil;
  private static final long TOUCH_MS = 2_500;
  /** Ghosts: touches go through the notes. */
  private boolean ghost;
  private int aside;
  private boolean asleep;
  private int[] screen = {0, 0};
  private volatile long usedAt;
  /** Some window of ours is on the screen. */
  private volatile boolean up;

  private LivePanelDeck(Context app) {
    this.app = app;
    client = new DictationApiClient(app);
    app.registerReceiver(new BroadcastReceiver() {
      @Override
      public void onReceive(Context context, Intent intent) {
        asleep = true;
        notes.allSmall();
        drop();
      }
    }, new IntentFilter(Intent.ACTION_SCREEN_OFF));
    app.registerComponentCallbacks(new ComponentCallbacks() {
      @Override
      public void onConfigurationChanged(Configuration configuration) {
        later();
      }

      @Override
      public void onLowMemory() {
      }
    });
  }

  private final Runnable RENDER = new Runnable() {
    @Override
    public void run() {
      render();
    }
  };

  private void later() {
    main.removeCallbacks(RENDER);
    main.post(RENDER);
  }

  // --- From live mode. Any thread. -----------------------------------------------------

  /** A reply's "panel" and "panel_do". session and profile: where a note of this reply is kept. */
  void apply(Object panel, Object panelDo, String session, String profile) {
    if (panel == null && panelDo == null) return;
    final List<LivePanels.Panel> save = notes.apply(panel, panelDo, session, profile);
    final List<Object> front = new ArrayList<Object>();
    for (Map<?, ?> one : LivePanels.each(panelDo)) if ("show".equals(one.get("do"))) front.addAll((List<?>) one.get("ids"));
    main.post(new Runnable() {
      @Override
      public void run() {
        render();
        for (Object id : front) raise(String.valueOf(id));
        for (LivePanels.Panel one : save) save(one);
      }
    });
  }

  /** Live mode starts: what a dark screen took comes back, small, behind the orb. */
  void wake() {
    main.post(new Runnable() {
      @Override
      public void run() {
        asleep = false;
        haunt();
        render();
      }
    });
  }

  /** Live mode went off: ghost or solid is looked at again. */
  void liveChanged() {
    main.post(HAUNT);
  }

  /** The assistant's banner came or went. */
  void bannerChanged() {
    main.post(HAUNT);
  }

  private final Runnable HAUNT = new Runnable() {
    @Override
    public void run() {
      haunt();
    }
  };

  /**
   * A command of the computer's just asked about the session: a touch over adb may follow, also while live mode works
   * under the assistant's session with the notes solid. It does not say where, so all of them step out of its way for
   * a moment. Main thread, at once: the answer to the command is what lets the touch go.
   */
  void touchComing() {
    touchUntil = SystemClock.uptimeMillis() + TOUCH_MS;
    haunt();
    main.removeCallbacks(HAUNT);
    main.postDelayed(HAUNT, TOUCH_MS);
  }

  /**
   * Ghost or solid. With its banner up and live mode off the assistant has the phone, and its script touches over adb
   * without saying where, so nothing of the notes may be in its way then either. Main thread.
   */
  private void haunt() {
    boolean on = LivePanels.ghost(PhoneControlReceiver.bannerUp(), LiveModeService.isOn(),
        SystemClock.uptimeMillis(), touchUntil);
    if (ghost == on) return;
    ghost = on;
    if (on) {
      for (Note note : windows.values()) note.letGo();
      if (orb != null) {
        orb.letGo();
        orb.fit();
      }
      fold();
    }
    for (Note note : windows.values()) pane(note, note.params);
    if (orb != null) pane(orb, orb.params);
  }

  boolean anyOpen() {
    return !notes.open().isEmpty();
  }

  /** When a note was last touched: that counts as use of live mode. */
  long usedAt() {
    return usedAt;
  }

  boolean up() {
    return up;
  }

  // --- For the phone's own reading, touching and pictures. ------------------------------

  /** Where our windows lie now. forTouch: ghosts let touches through, so they are not in a touch's way. Main thread. */
  List<Rect> areas(boolean forTouch) {
    List<Rect> out = new ArrayList<Rect>();
    if (aside > 0 || forTouch && ghost) return out;
    for (Note note : windows.values()) area(note, out);
    if (orb != null) area(orb, out);
    if (titles != null) area(titles, out);
    return out;
  }

  private static void area(View view, List<Rect> out) {
    if (view.getWidth() == 0) return;
    int[] at = new int[2];
    view.getLocationOnScreen(at);
    out.add(new Rect(at[0], at[1], at[0] + view.getWidth(), at[1] + view.getHeight()));
  }

  /** Out of the way for one touch or one picture, and back. Any thread; each true is followed by one false. */
  void aside(final boolean on) {
    main.post(new Runnable() {
      @Override
      public void run() {
        aside = Math.max(0, aside + (on ? 1 : -1));
        // A window that goes invisible under a finger may never hear the finger leave: what it holds is dropped.
        if (on && aside == 1) {
          for (Note note : windows.values()) if (note.held) note.letGo();
          if (orb != null && orb.touched) orb.letGo();
          clearOrb();
        }
        int how = aside > 0 ? View.INVISIBLE : View.VISIBLE;
        for (Note note : windows.values()) note.setVisibility(how);
        for (Note note : going) note.setVisibility(how);
        if (orb != null) orb.setVisibility(how);
        if (titles != null) titles.setVisibility(how);
      }
    });
  }

  /** The accessibility service came or went: the windows are its own. Main thread. */
  void hostChanged() {
    render();
  }

  void hostGone() {
    drop();
    host = null;
  }

  // --- Windows ---------------------------------------------------------------------------

  private float dp() {
    return app.getResources().getDisplayMetrics().density;
  }

  private int px(float dp) {
    return Math.round(dp * dp());
  }

  private int top() {
    int id = app.getResources().getIdentifier("status_bar_height", "dimen", "android");
    return id > 0 ? app.getResources().getDimensionPixelSize(id) : px(24);
  }

  private static boolean moving() {
    return ValueAnimator.areAnimatorsEnabled();
  }

  private WindowManager manager() {
    return host.getSystemService(WindowManager.class);
  }

  private WindowManager.LayoutParams params() {
    WindowManager.LayoutParams p = new WindowManager.LayoutParams(1, 1,
        WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
            | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
            | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS
            | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
            | WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
        PixelFormat.TRANSLUCENT);
    p.setTitle(WINDOW_TITLE);
    p.gravity = Gravity.TOP | Gravity.LEFT;
    if (Build.VERSION.SDK_INT >= 28) {
      p.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
    }
    return p;
  }

  /** Ghost or solid, and the window told of it. */
  private void pane(View view, WindowManager.LayoutParams p) {
    if (ghost) p.flags |= WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE;
    else p.flags &= ~WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE;
    p.alpha = ghost ? GHOST : 1f;
    update(view, p);
  }

  private void update(View view, WindowManager.LayoutParams p) {
    // A parent, not isAttachedToWindow(): a window just added is not attached until its first layout, and a change
    // meant for it (ghost, away) would be lost.
    if (host == null || view.getParent() == null) return;
    try {
      manager().updateViewLayout(view, p);
    } catch (RuntimeException e) {
      Log.w(TAG, "live note move: " + e.getClass().getSimpleName());
    }
  }

  private boolean add(View view, WindowManager.LayoutParams p) {
    if (ghost) p.flags |= WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE;
    p.alpha = ghost ? GHOST : 1f;
    if (aside > 0) view.setVisibility(View.INVISIBLE);
    try {
      manager().addView(view, p);
      return true;
    } catch (RuntimeException e) {
      Log.w(TAG, "live note window: " + e.getClass().getSimpleName());
      return false;
    }
  }

  private void take(View view) {
    if (host == null) return;
    try {
      manager().removeViewImmediate(view);
    } catch (RuntimeException e) {
      Log.w(TAG, "live note removal: " + e.getClass().getSimpleName());
    }
  }

  /** Every window goes at once; the notes themselves stay. */
  private void drop() {
    for (Note note : windows.values()) {
      note.letGo();
      take(note);
      note.dispose();
    }
    windows.clear();
    // Those still closing or flying too: a dark screen stops their animation and they would lie on the lock screen.
    for (Note note : new ArrayList<Note>(going)) note.gone();
    fold();
    if (orb != null) {
      orb.letGo();
      take(orb);
      orb = null;
    }
    up = false;
  }

  /** Makes the windows what the notes are. Main thread. */
  private void render() {
    DictationAccessibilityService service = DictationAccessibilityService.INSTANCE;
    if (service != host) {
      drop();
      host = service;
    }
    if (host == null) return;
    KeyguardManager keyguard = app.getSystemService(KeyguardManager.class);
    PowerManager power = app.getSystemService(PowerManager.class);
    if (asleep || keyguard != null && keyguard.isKeyguardLocked() || power != null && !power.isInteractive()) {
      drop();
      return;
    }
    DisplayMetrics size = PhoneJobRunner.screenSize(host);
    boolean turned = size.widthPixels != screen[0] || size.heightPixels != screen[1];
    screen = new int[]{size.widthPixels, size.heightPixels};

    // Where the orb is now: a note brought back flies out of it, also when it was the last one behind it.
    int[] from = orb == null ? null : new int[]{orb.params.x + orb.params.width / 2, orb.params.y + orb.params.height / 2};
    boolean added = false;
    for (Note note : new ArrayList<Note>(windows.values())) {
      LivePanels.Panel now = notes.get(note.panel.id);
      if (now != null && !now.small) continue;
      windows.remove(note.panel.id);
      if (now == null) note.collapse();
      else {
        ensureOrb();
        note.flyToOrb();
      }
    }
    if (notes.smalls().isEmpty()) {
      fold();
      if (orb != null) {
        take(orb);
        orb = null;
      }
    } else {
      ensureOrb();
    }
    for (LivePanels.Panel panel : notes.open()) {
      Note note = windows.get(panel.id);
      if (note == null) {
        boolean back = panel.w > 0;
        note = new Note(panel);
        if (!add(note, note.params)) {
          note.dispose();
          continue;
        }
        windows.put(panel.id, note);
        added = true;
        note.appear(back ? from : null);
      } else {
        if (turned) note.fit();
        note.marks();
      }
    }
    // A new orb is over the banner too, and can be dragged onto its Stop.
    if (added || from == null && orb != null) onTop();
    if (orb != null) {
      orb.fit();
      orb.invalidate();
    }
    if (titles != null) {
      fold();
      unfold();
    }
    up = !windows.isEmpty() || orb != null;
    LiveCaption.redraw();
  }

  private void raise(String id) {
    Note note = windows.get(id);
    if (note == null || host == null) return;
    // Only when a note above covers it: taking a window off and on again shows as a blink, a picture's for longer.
    boolean above = false, covered = false;
    for (Map.Entry<String, Note> one : windows.entrySet()) {
      LivePanels.Panel o = one.getValue().panel, p = note.panel;
      if (above && LivePanels.overlaps(new int[]{o.x, o.y, o.w, o.h}, new int[]{p.x, p.y, p.w, p.h})) covered = true;
      if (one.getKey().equals(id)) above = true;
    }
    if (!covered) return;
    take(note);
    windows.remove(id);
    if (add(note, note.params)) windows.put(id, note);
    else note.dispose();
    onTop();
    if (titles != null) {
      fold();
      unfold();
    }
  }

  /** A note went up: what must stay reachable or readable goes above it again: the orb, the banner's Stop, the caption. */
  private void onTop() {
    orbOnTop();
    PhoneControlReceiver.bannerOnTop();
    LiveCaption.raise();
  }

  /** Whether a note lies under this {x, y, width, height} of the screen. Main thread. */
  boolean under(int[] words) {
    if (aside > 0) return false;
    for (Note note : windows.values()) {
      if (LivePanels.overlaps(words, new int[]{note.panel.x, note.panel.y, note.panel.w, note.panel.h})) return true;
    }
    return false;
  }

  /** A note came to rest somewhere else: the orb steps off its buttons. */
  private void clearOrb() {
    if (orb != null && !orb.touched) orb.fit();
  }

  /** The orb stays above the notes, or a wide one lies over it and the small ones cannot be had back. */
  private void orbOnTop() {
    if (orb == null || orb.touched) return;
    take(orb);
    if (!add(orb, orb.params)) orb = null;
  }

  // --- Saving ----------------------------------------------------------------------------

  private void save(final LivePanels.Panel panel) {
    if (panel == null) return;
    final String id = panel.id;
    if (!panel.conversation.isEmpty() || !saving.add(id)) return;
    failed.remove(id);
    mark(id);
    final Map<String, Object> body = notes.keepBody(panel);
    saver.execute(new Runnable() {
      @Override
      public void run() {
        String conversation = "";
        try {
          String answer = client.postJson(panel.profile, "api/v1/voice-live/keep", MiniJson.write(body), 30_000);
          Object parsed = answer == null ? null : MiniJson.parse(answer);
          if (parsed instanceof Map && Boolean.TRUE.equals(((Map<?, ?>) parsed).get("ok"))) {
            Object made = ((Map<?, ?>) parsed).get("conversation");
            if (made instanceof String) conversation = (String) made;
          }
        } catch (Exception e) {
          Log.w(TAG, "live note keep: " + e.getClass().getSimpleName());
        }
        final String made = conversation;
        main.post(new Runnable() {
          @Override
          public void run() {
            saving.remove(id);
            if (made.isEmpty()) {
              failed.add(id);
              // Closed in the same breath it was to be saved: it comes back rather than be lost.
              if (notes.get(id) == null) {
                notes.restore(panel);
                render();
              }
            } else {
              notes.saved(id, made);
            }
            mark(id);
            Note note = windows.get(id);
            if (note != null && !made.isEmpty()) note.savedNow();
          }
        });
      }
    });
  }

  private void mark(String id) {
    Note note = windows.get(id);
    if (note != null) note.marks();
  }

  /** The kept note's conversation in this app, as LiveModeService.openWork does it. */
  private void openSaved(LivePanels.Panel panel) {
    Intent there = new Intent(app, MainActivity.class)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP)
        .putExtra(MainActivity.EXTRA_CONVERSATION_ID, panel.conversation);
    if (!panel.profile.isEmpty()) there.putExtra(ProfileStore.EXTRA_PROFILE_ID, panel.profile);
    try {
      (host != null ? host : app).startActivity(there);
    } catch (RuntimeException e) {
      Log.w(TAG, "live note open: " + e.getClass().getSimpleName());
      android.widget.Toast.makeText(app, "I could not open it. It is in your inbox.", android.widget.Toast.LENGTH_LONG).show();
    }
  }

  private TextView words(Context context, String text, int color, float sp) {
    TextView view = new TextView(context);
    view.setText(text);
    view.setTextColor(color);
    view.setTextSize(sp);
    view.setLineSpacing(0, 1.2f);
    return view;
  }

  /** Words with the dark edge a bare drawing's labels have (Picture.of): the outline first, the letters over it. */
  private static final class Edged extends TextView {
    Edged(Context context) {
      super(context);
    }

    @Override
    protected void onDraw(Canvas canvas) {
      Layout layout = getLayout();
      if (layout != null) {
        Paint paint = getPaint();
        int color = paint.getColor();
        paint.setStyle(Paint.Style.STROKE);
        paint.setStrokeJoin(Paint.Join.ROUND);
        paint.setStrokeWidth(3.5f * getResources().getDisplayMetrics().density);
        paint.setColor(0xFF0B1230);
        canvas.save();
        canvas.translate(getCompoundPaddingLeft(), getExtendedPaddingTop());
        layout.draw(canvas);
        canvas.restore();
        paint.setStyle(Paint.Style.FILL);
        paint.setColor(color);
      }
      super.onDraw(canvas);
    }
  }

  /** How far apart two fingers are. */
  private static float span(MotionEvent e) {
    return (float) Math.hypot(e.getX(0) - e.getX(1), e.getY(0) - e.getY(1));
  }

  // --- One note --------------------------------------------------------------------------

  private static final int NONE = 0, DRAG = 1, RESIZE = 2, PINCH = 3;

  private final class Note extends FrameLayout {
    final LivePanels.Panel panel;
    final WindowManager.LayoutParams params = params();
    // The room for the glow and the corner ticks. It is part of the window, so it is kept small: it takes touches.
    private final int pad = px(6);
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final RectF glass = new RectF();
    private final LinearLayout column;
    private final LinearLayout bar;
    private final Mark saveMark;
    private final ScrollView scroll;
    private final LinearLayout body;
    private final TextView status;
    private final List<View> fading = new ArrayList<View>();
    private Picture picture;
    private boolean lifted, leaving;
    private float sweep = -1, pulse = 0;
    private int[] before;

    private int mode = NONE;
    /** The gesture in hand was let go: what is left of it moves nothing. */
    private boolean dropped;
    /** A finger is on it. */
    private boolean held;
    private float downX, downY, startSpan;
    private int[] start = new int[4];
    private boolean inBar, inPicture, onCorner;
    private long tappedAt;
    private VelocityTracker velocity;
    private Glide glide;
    /** The opening animation, while it may still move the window. */
    private ValueAnimator coming;

    Note(LivePanels.Panel panel) {
      super(host);
      this.panel = panel;
      setWillNotDraw(false);
      setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
      setPadding(pad + px(10), pad, pad + px(4), pad + px(10));

      column = new LinearLayout(host);
      column.setOrientation(LinearLayout.VERTICAL);
      addView(column, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

      bar = new LinearLayout(host);
      bar.setGravity(Gravity.CENTER_VERTICAL);
      if (panel.bare) {
        // No glass behind the drawing, but the white title and buttons need a ground of their own over a white app.
        android.graphics.drawable.GradientDrawable ground = new android.graphics.drawable.GradientDrawable();
        ground.setColor(0xC00B1230);
        ground.setCornerRadius(px(12));
        bar.setBackground(ground);
        bar.setPadding(px(10), 0, 0, 0);
      }
      TextView title = panel.bare ? new Edged(host) : new TextView(host);
      title.setText(panel.title);
      title.setTextColor(CYAN);
      title.setTextSize(15);
      title.setLineSpacing(0, 1.2f);
      title.setTypeface(null, Typeface.BOLD);
      title.setSingleLine(true);
      title.setEllipsize(TextUtils.TruncateAt.END);
      bar.addView(title, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
      Mark small = new Mark(host, Mark.SMALL, "Make this note small");
      small.setOnClickListener(new View.OnClickListener() {
        @Override
        public void onClick(View v) {
          notes.small(Note.this.panel.id);
          render();
        }
      });
      saveMark = new Mark(host, Mark.SAVE, "Save this note");
      saveMark.setOnClickListener(new View.OnClickListener() {
        @Override
        public void onClick(View v) {
          if (Note.this.panel.conversation.isEmpty()) save(Note.this.panel);
          else openSaved(Note.this.panel);
        }
      });
      Mark close = new Mark(host, Mark.CLOSE, "Close this note");
      close.setOnClickListener(new View.OnClickListener() {
        @Override
        public void onClick(View v) {
          notes.close(Note.this.panel.id);
          render();
        }
      });
      bar.addView(small, new LinearLayout.LayoutParams(px(40), px(40)));
      bar.addView(saveMark, new LinearLayout.LayoutParams(px(40), px(40)));
      bar.addView(close, new LinearLayout.LayoutParams(px(40), px(40)));
      column.addView(bar, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, px(44)));

      scroll = new ScrollView(host);
      body = new LinearLayout(host);
      body.setOrientation(LinearLayout.VERTICAL);
      body.setPadding(0, 0, px(6), 0);
      scroll.addView(body);
      column.addView(scroll, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT,
          LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

      if (!panel.svg.isEmpty()) {
        picture = Picture.of(LivePanelDeck.this, host, panel);
        if (picture != null) {
          body.addView(picture, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT,
              LinearLayout.LayoutParams.WRAP_CONTENT));
          fading.add(picture);
        } else if (panel.text.isEmpty()) {
          line(new LivePanels.Line(), "The picture cannot be shown on this phone.");
        }
      }
      if (!panel.text.isEmpty()) for (LivePanels.Line one : LivePanels.lines(panel.text)) line(one, one.words);

      status = words(host, RETRY, 0xFFFFB4A8, 13);
      status.setPadding(0, px(6), 0, 0);
      status.setMinHeight(px(40));
      status.setGravity(Gravity.CENTER_VERTICAL);
      status.setOnClickListener(new View.OnClickListener() {
        @Override
        public void onClick(View v) {
          save(Note.this.panel);
        }
      });
      column.addView(status);
      marks();
      fit();
    }

    private void line(LivePanels.Line one, String text) {
      LinearLayout row = new LinearLayout(host);
      if (text.isEmpty() && one.marker.isEmpty()) {
        body.addView(row, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, px(8)));
        return;
      }
      if (!one.marker.isEmpty()) {
        TextView marker = words(host, one.marker, CYAN, 15);
        marker.setMinWidth(px(18));
        marker.setPadding(0, 0, px(6), 0);
        row.addView(marker);
      }
      SpannableString styled = new SpannableString(text);
      for (int[] bold : one.bold) {
        styled.setSpan(new StyleSpan(Typeface.BOLD), bold[0], bold[1], Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
      }
      TextView words = words(host, "", WHITE, 15);
      words.setText(styled);
      if (panel.bare) words.setShadowLayer(px(3), 0, 0, Color.BLACK);
      row.addView(words, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
      body.addView(row);
      fading.add(row);
    }

    /** Its place and size: as it was left, else by what is in it. */
    void fit() {
      // Turned, a note the person has not sized takes the size that suits the screen as it is now.
      if (panel.w != 0 && !panel.sized && panel.on != screen[0]) panel.w = 0;
      if (panel.w == 0) {
        panel.on = screen[0];
        before = null;
        int width = panel.svg.isEmpty() ? LivePanels.textWidth(panel.text, screen[0], dp())
            : LivePanels.pictureWidth(panel.ratio, LivePanels.legibleDp(panel.svg), screen[0], screen[1], dp());
        column.measure(MeasureSpec.makeMeasureSpec(width - getPaddingLeft() - getPaddingRight() + 2 * pad, MeasureSpec.EXACTLY),
            MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED));
        int most = LivePanels.tallest(!panel.svg.isEmpty(), screen[0], screen[1], dp());
        int height = Math.min(most, column.getMeasuredHeight() + px(10));
        int[] at = LivePanels.arrange(others(), width, height, screen[0], screen[1], top(), px(46));
        keep(new int[]{at[0], at[1], width, height});
      } else {
        int y = panel.y;
        // Coming back (not merely turned): not on top of the title bar of one that opened there meanwhile.
        if (!windows.containsValue(this)) {
          int[] mine = {panel.x, panel.y, panel.w, panel.h};
          for (Note other : windows.values()) {
            if (LivePanels.hides(mine, new int[]{other.panel.x, other.panel.y, other.panel.w, other.panel.h}, px(46))) {
              y = LivePanels.place(tops(), panel.w, panel.h, screen[0], screen[1], px(46))[1];
              break;
            }
          }
        }
        keep(new int[]{panel.x, y, panel.w, panel.h});
      }
      update(this, params);
    }

    /** The other open notes laid out for the screen as it is now; not this one's own old place. */
    private List<int[]> others() {
      List<int[]> out = new ArrayList<int[]>();
      for (Note other : windows.values()) {
        LivePanels.Panel o = other.panel;
        if (other != this && o.w > 0 && o.on == screen[0]) out.add(new int[]{o.x, o.y, o.w, o.h});
      }
      return out;
    }

    private int[] tops() {
      int[] tops = new int[windows.size()];
      int i = 0;
      for (Note other : windows.values()) tops[i++] = other.panel.y;
      return tops;
    }

    /** The glass goes there; the window is that and the room for its glow. */
    private void keep(int[] wanted) {
      int[] r = LivePanels.reachable(wanted, screen[0], screen[1], top());
      LivePanels.laid(panel, r, screen[0]);
      params.x = r[0] - pad;
      params.y = r[1] - pad;
      params.width = r[2] + 2 * pad;
      params.height = r[3] + 2 * pad;
    }

    private void moveTo(int x, int y, int w, int h) {
      keep(new int[]{x, y, w, h});
      update(this, params);
      LiveCaption.redraw();
    }

    void marks() {
      boolean saved = !panel.conversation.isEmpty();
      saveMark.saved = saved;
      saveMark.label = saved ? "Open" : "";
      saveMark.setAlpha(saving.contains(panel.id) ? 0.45f : 1f);
      saveMark.setContentDescription(saved ? "Open the saved note in the inbox" : "Save this note");
      saveMark.invalidate();
      status.setVisibility(failed.contains(panel.id) ? View.VISIBLE : View.GONE);
    }

    void savedNow() {
      saveMark.label = "Saved";
      saveMark.invalidate();
      main.postDelayed(new Runnable() {
        @Override
        public void run() {
          marks();
        }
      }, 1500);
      if (!moving()) return;
      ValueAnimator once = ValueAnimator.ofFloat(0, 1, 0);
      once.addUpdateListener(new ValueAnimator.AnimatorUpdateListener() {
        @Override
        public void onAnimationUpdate(ValueAnimator a) {
          pulse = (Float) a.getAnimatedValue();
          invalidate();
        }
      });
      once.setDuration(500).start();
    }

    // --- Coming and going

    /** orbAt: the middle of the orb it comes out of; null: from the caption's place. */
    void appear(int[] orbAt) {
      if (panel.bare) dimLater();
      if (!moving()) return;
      final int toX = params.x, toY = params.y;
      final int fromX = orbAt != null ? orbAt[0] - params.width / 2 : toX;
      // From the caption's place, low on the screen.
      final int fromY = orbAt != null ? orbAt[1] - params.height / 2 : screen[1] - px(84) - params.height / 2;
      setAlpha(0f);
      ValueAnimator in = ValueAnimator.ofFloat(0, 1);
      in.setInterpolator(new OvershootInterpolator(1.1f));
      in.addUpdateListener(new ValueAnimator.AnimatorUpdateListener() {
        @Override
        public void onAnimationUpdate(ValueAnimator a) {
          float f = (Float) a.getAnimatedValue();
          params.x = Math.round(fromX + (toX - fromX) * f);
          params.y = Math.round(fromY + (toY - fromY) * f);
          setScaleX(0.3f + 0.7f * f);
          setScaleY(0.3f + 0.7f * f);
          setAlpha(Math.min(1f, Math.max(0f, f * 2)));
          update(Note.this, params);
        }
      });
      coming = in;
      in.setDuration(240).start();
      ValueAnimator light = ValueAnimator.ofFloat(0, 1);
      light.addUpdateListener(new ValueAnimator.AnimatorUpdateListener() {
        @Override
        public void onAnimationUpdate(ValueAnimator a) {
          float f = (Float) a.getAnimatedValue();
          sweep = f < 1 ? f : -1;
          invalidate();
        }
      });
      light.setStartDelay(120);
      light.setDuration(300).start();
      int i = 0;
      for (View line : fading) {
        line.setAlpha(0f);
        line.animate().alpha(1f).setStartDelay(100 + Math.min(200, 30 * i++)).setDuration(100);
      }
    }

    /** Closed: down to a line and gone. */
    void collapse() {
      leave();
      if (!moving()) {
        gone();
        return;
      }
      animate().scaleY(0.02f).setDuration(140).withEndAction(new Runnable() {
        @Override
        public void run() {
          animate().scaleX(0f).alpha(0f).setDuration(90).withEndAction(new Runnable() {
            @Override
            public void run() {
              gone();
            }
          });
        }
      });
    }

    void flyToOrb() {
      leave();
      if (!moving() || orb == null) {
        gone();
        return;
      }
      final int fromX = params.x, fromY = params.y;
      final int toX = orb.params.x + orb.params.width / 2 - params.width / 2;
      final int toY = orb.params.y + orb.params.height / 2 - params.height / 2;
      ValueAnimator out = ValueAnimator.ofFloat(0, 1);
      out.setInterpolator(new DecelerateInterpolator());
      out.addUpdateListener(new ValueAnimator.AnimatorUpdateListener() {
        @Override
        public void onAnimationUpdate(ValueAnimator a) {
          float f = (Float) a.getAnimatedValue();
          params.x = Math.round(fromX + (toX - fromX) * f);
          params.y = Math.round(fromY + (toY - fromY) * f);
          setScaleX(1 - 0.9f * f);
          setScaleY(1 - 0.9f * f);
          setAlpha(1 - 0.7f * f);
          update(Note.this, params);
        }
      });
      out.addListener(new AnimatorListenerAdapter() {
        @Override
        public void onAnimationEnd(Animator a) {
          gone();
        }
      });
      out.setDuration(220).start();
    }

    /** The opening jumps to its end, or it goes on moving what a finger or a closing now moves. */
    private void arrive() {
      if (coming != null && coming.isRunning()) coming.end();
      coming = null;
    }

    private void leave() {
      arrive();
      letGo();
      leaving = true;
      going.add(this);
      params.flags |= WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE;
      update(this, params);
    }

    private void gone() {
      going.remove(this);
      if (getParent() != null) take(this);
      dispose();
    }

    void dispose() {
      main.removeCallbacks(dim);
      if (picture != null) picture.destroy();
      picture = null;
    }

    private final Runnable dim = new Runnable() {
      @Override
      public void run() {
        if (moving()) bar.animate().alpha(0.25f).setDuration(300);
        else bar.setAlpha(0.25f);
      }
    };

    private void dimLater() {
      main.removeCallbacks(dim);
      bar.animate().cancel();
      bar.setAlpha(1f);
      main.postDelayed(dim, 2000);
    }

    // --- Glass

    @Override
    protected void onDraw(Canvas canvas) {
      if (panel.bare) return;
      float d = dp(), round = 14 * d;
      glass.set(pad, pad, getWidth() - pad, getHeight() - pad);
      Shader edge = new LinearGradient(glass.left, glass.top, glass.right, glass.bottom, CYAN, VIOLET, Shader.TileMode.CLAMP);
      paint.setStyle(Paint.Style.FILL);
      paint.setShader(null);
      paint.setColor(GLASS);
      canvas.drawRoundRect(glass, round, round, paint);
      paint.setStyle(Paint.Style.STROKE);
      paint.setShader(edge);
      // The glow: wider and fainter strokes, which costs no software layer.
      float strong = (lifted ? 1.8f : 1f) + 2 * pulse;
      for (int i = 3; i >= 1; i--) {
        paint.setStrokeWidth(3 * i * d);
        paint.setAlpha(Math.min(255, Math.round((48 >> (i - 1)) * strong)));
        canvas.drawRoundRect(glass, round, round, paint);
      }
      paint.setStrokeWidth((lifted ? 2f : 1.2f) * d);
      paint.setAlpha(255);
      canvas.drawRoundRect(glass, round, round, paint);
      // Corner ticks, as on a head-up display.
      paint.setStrokeWidth(2 * d);
      float o = 4 * d, l = 14 * d;
      corner(canvas, glass.left - o, glass.top - o, l, l);
      corner(canvas, glass.right + o, glass.top - o, -l, l);
      corner(canvas, glass.left - o, glass.bottom + o, l, -l);
      corner(canvas, glass.right + o, glass.bottom + o, -l, -l);
      // The one to drag for another size.
      canvas.drawLine(glass.right - 14 * d, glass.bottom - 5 * d, glass.right - 5 * d, glass.bottom - 14 * d, paint);
    }

    private void corner(Canvas canvas, float x, float y, float across, float down) {
      canvas.drawLine(x, y, x + across, y, paint);
      canvas.drawLine(x, y, x, y + down, paint);
    }

    @Override
    protected void dispatchDraw(Canvas canvas) {
      super.dispatchDraw(canvas);
      if (sweep < 0) return;
      float y = pad + (getHeight() - 2 * pad) * sweep;
      paint.setShader(new LinearGradient(pad, y, getWidth() - pad, y, new int[]{0, CYAN, 0}, null, Shader.TileMode.CLAMP));
      paint.setStyle(Paint.Style.STROKE);
      paint.setAlpha(255);
      paint.setStrokeWidth(2 * dp());
      canvas.drawLine(pad, y, getWidth() - pad, y, paint);
    }

    // --- Hands

    private boolean scrolls() {
      return scroll.canScrollVertically(1) || scroll.canScrollVertically(-1);
    }

    private boolean over(View view, float x, float y) {
      int[] mine = new int[2], its = new int[2];
      getLocationOnScreen(mine);
      view.getLocationOnScreen(its);
      float left = its[0] - mine[0], upper = its[1] - mine[1];
      return x >= left && x < left + view.getWidth() && y >= upper && y < upper + view.getHeight();
    }

    /** A gesture in hand is dropped: the note turned into a ghost, goes away, or steps aside for a touch or a picture. */
    void letGo() {
      held = false;
      mode = NONE;
      dropped = true;
      lift(false);
      if (glide != null) glide.stop();
      glide = null;
      if (velocity != null) velocity.recycle();
      velocity = null;
    }

    private void lift(boolean on) {
      if (lifted == on) return;
      lifted = on;
      setScaleX(on ? 1.03f : 1f);
      setScaleY(on ? 1.03f : 1f);
      invalidate();
    }

    private void track(MotionEvent e) {
      if (velocity == null) return;
      MotionEvent raw = MotionEvent.obtain(e);
      // Speeds are on the screen: the window itself moves under the finger.
      raw.setLocation(e.getRawX(), e.getRawY());
      velocity.addMovement(raw);
      raw.recycle();
    }

    private void begin(int how, MotionEvent e) {
      arrive();
      mode = how;
      MotionEvent cancel = MotionEvent.obtain(e);
      cancel.setAction(MotionEvent.ACTION_CANCEL);
      super.dispatchTouchEvent(cancel);
      cancel.recycle();
      downX = e.getRawX();
      downY = e.getRawY();
      start = new int[]{panel.x, panel.y, panel.w, panel.h};
      lift(how == DRAG);
    }

    @Override
    public boolean dispatchTouchEvent(MotionEvent e) {
      if (leaving) return false;
      usedAt = SystemClock.elapsedRealtime();
      switch (e.getActionMasked()) {
        case MotionEvent.ACTION_DOWN:
          held = true;
          if (glide != null) glide.stop();
          glide = null;
          if (panel.bare) dimLater();
          mode = NONE;
          dropped = false;
          downX = e.getRawX();
          downY = e.getRawY();
          start = new int[]{panel.x, panel.y, panel.w, panel.h};
          inBar = over(bar, e.getX(), e.getY());
          inPicture = picture != null && over(picture, e.getX(), e.getY());
          onCorner = e.getX() > getWidth() - pad - px(40) && e.getY() > getHeight() - pad - px(40);
          if (velocity != null) velocity.recycle();
          velocity = VelocityTracker.obtain();
          track(e);
          if (onCorner) {
            arrive();
            start = new int[]{panel.x, panel.y, panel.w, panel.h};
            mode = RESIZE;
            return true;
          }
          super.dispatchTouchEvent(e);
          return true;
        case MotionEvent.ACTION_POINTER_DOWN:
          // Two fingers on a picture zoom it; anywhere else they resize the note.
          // Also when a finger is put back during a pinch: it starts again from here, or the size jumps.
          // Not after the gesture was let go: a note that turned ghost under a finger is not resized by a second one.
          if (!dropped && !inPicture && e.getPointerCount() == 2) {
            begin(PINCH, e);
            startSpan = span(e);
            return true;
          }
          break;
        case MotionEvent.ACTION_MOVE:
          track(e);
          // A picture note is moved by its title: a finger on the picture is for the picture.
          if (mode == NONE && !dropped && Math.hypot(e.getRawX() - downX, e.getRawY() - downY) > ViewConfiguration.get(host).getScaledTouchSlop()
              && (inBar || !inPicture && !scrolls() && e.getPointerCount() == 1)) {
            begin(DRAG, e);
          }
          if (mode == DRAG) {
            moveTo(start[0] + Math.round(e.getRawX() - downX), start[1] + Math.round(e.getRawY() - downY), start[2], start[3]);
            return true;
          }
          if (mode == RESIZE) {
            size(start[2] + Math.round(e.getRawX() - downX), start[3] + Math.round(e.getRawY() - downY), start[0], start[1]);
            return true;
          }
          if (mode == PINCH) {
            if (e.getPointerCount() > 1 && startSpan > 0) {
              int[] r = LivePanels.pinched(start, span(e) / startSpan, px(160), px(120), screen[0], screen[1] - top());
              size(r[2], r[3], r[0], r[1]);
            }
            return true;
          }
          break;
        case MotionEvent.ACTION_UP:
          held = false;
          track(e);
          if (mode == NONE) {
            if (!dropped && inBar && e.getX() < saveMark.getLeft() - px(40)) doubleTap();
            super.dispatchTouchEvent(e);
            // A touched note comes to the front. Later than the click the touch may make: a window taken off drops it.
            if (!dropped) main.post(new Runnable() {
              @Override
              public void run() {
                raise(Note.this.panel.id);
              }
            });
          } else {
            release();
          }
          clearOrb();
          return true;
        case MotionEvent.ACTION_CANCEL:
          if (mode == NONE) super.dispatchTouchEvent(e);
          letGo();
          clearOrb();
          return true;
        default:
          break;
      }
      if (mode != NONE) return true;
      super.dispatchTouchEvent(e);
      return true;
    }

    private void size(int w, int h, int x, int y) {
      int width = Math.max(px(160), Math.min(w, screen[0])), height = Math.max(px(120), Math.min(h, screen[1] - top()));
      before = null;
      panel.sized = true;
      moveTo(x, y, width, height);
    }

    private void release() {
      int was = mode;
      mode = NONE;
      lift(false);
      float vx = 0, vy = 0;
      if (velocity != null) {
        velocity.computeCurrentVelocity(1000);
        vx = velocity.getXVelocity();
        vy = velocity.getYVelocity();
        velocity.recycle();
        velocity = null;
      }
      // Later: a window must not be taken off while it is still handing out this touch.
      main.post(new Runnable() {
        @Override
        public void run() {
          raise(Note.this.panel.id);
        }
      });
      if (was != DRAG) return;
      if (LivePanels.thrownAway(vx, vy, dp())) {
        notes.small(panel.id);
        later();
      } else if (moving() && Math.hypot(vx, vy) > px(150)) {
        glide = new Glide(this, vx, vy);
        glide.go();
      }
    }

    /** On the title: the whole readable screen, and again back. */
    private void doubleTap() {
      long now = SystemClock.elapsedRealtime();
      if (now - tappedAt > ViewConfiguration.getDoubleTapTimeout()) {
        tappedAt = now;
        return;
      }
      tappedAt = 0;
      if (before == null) {
        before = new int[]{panel.x, panel.y, panel.w, panel.h};
        moveTo(px(8), top() + px(8), screen[0] - px(16), screen[1] - top() - px(56));
      } else {
        moveTo(before[0], before[1], before[2], before[3]);
        before = null;
      }
    }
  }

  /** A thrown note goes on by itself, slows and bounces off the edges. */
  private final class Glide implements Choreographer.FrameCallback {
    private final Note note;
    private float x, y, vx, vy;
    private long last;
    private boolean over;

    Glide(Note note, float vx, float vy) {
      this.note = note;
      this.x = note.panel.x;
      this.y = note.panel.y;
      this.vx = vx;
      this.vy = vy;
    }

    void go() {
      Choreographer.getInstance().postFrameCallback(this);
    }

    void stop() {
      over = true;
      Choreographer.getInstance().removeFrameCallback(this);
    }

    @Override
    public void doFrame(long nanos) {
      // Not isAttachedToWindow(): the throw brings the note to the front, and the frame comes before it is laid out again.
      if (over || note.getParent() == null) return;
      float seconds = last == 0 ? 0.016f : Math.min(0.05f, (nanos - last) / 1e9f);
      last = nanos;
      float[] across = LivePanels.glide(x, vx, seconds, 0, screen[0] - note.panel.w);
      float[] down = LivePanels.glide(y, vy, seconds, top(), screen[1] - note.panel.h);
      x = across[0];
      vx = across[1];
      y = down[0];
      vy = down[1];
      note.moveTo(Math.round(x), Math.round(y), note.panel.w, note.panel.h);
      if (vx != 0 || vy != 0) go();
      else clearOrb();
    }
  }

  /** A button of the title bar, drawn: small, save (a bookmark, then "Open") or close. */
  private final class Mark extends View {
    static final int SMALL = 0, SAVE = 1, CLOSE = 2;
    private final int kind;
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path path = new Path();
    boolean saved;
    String label = "";

    Mark(Context context, int kind, String says) {
      super(context);
      this.kind = kind;
      setContentDescription(says);
      setClickable(true);
    }

    @Override
    protected void onDraw(Canvas canvas) {
      float d = dp(), x = getWidth() / 2f, y = getHeight() / 2f;
      paint.setColor(isPressed() ? CYAN : WHITE);
      paint.setStrokeWidth(2 * d);
      paint.setStrokeCap(Paint.Cap.ROUND);
      paint.setStyle(Paint.Style.STROKE);
      if (!label.isEmpty()) {
        paint.setStyle(Paint.Style.FILL);
        paint.setColor(CYAN);
        paint.setTextSize(12 * d);
        paint.setTextAlign(Paint.Align.CENTER);
        canvas.drawText(label, x, y + 4 * d, paint);
      } else if (kind == SMALL) {
        canvas.drawLine(x - 7 * d, y, x + 7 * d, y, paint);
      } else if (kind == CLOSE) {
        canvas.drawLine(x - 6 * d, y - 6 * d, x + 6 * d, y + 6 * d, paint);
        canvas.drawLine(x - 6 * d, y + 6 * d, x + 6 * d, y - 6 * d, paint);
      } else {
        path.reset();
        path.moveTo(x - 5 * d, y - 8 * d);
        path.lineTo(x + 5 * d, y - 8 * d);
        path.lineTo(x + 5 * d, y + 8 * d);
        path.lineTo(x, y + 3 * d);
        path.lineTo(x - 5 * d, y + 8 * d);
        path.close();
        if (saved) paint.setStyle(Paint.Style.FILL_AND_STROKE);
        canvas.drawPath(path, paint);
      }
    }

    @Override
    protected void drawableStateChanged() {
      super.drawableStateChanged();
      invalidate();
    }
  }

  // --- The picture -----------------------------------------------------------------------

  /**
   * The server's drawing in a WebView that can do nothing but show it: no script, no network, no files, no links.
   * Two fingers zoom it, one then pans.
   */
  private static final class Picture extends FrameLayout {
    private final double ratio;
    private final LivePanelDeck deck;
    private WebView web;
    float zoom = 1;
    private float movedX, movedY, lastX, lastY, lastSpan;

    /** null when this phone gives no WebView: the note then has its words. */
    static Picture of(LivePanelDeck deck, DictationAccessibilityService host, LivePanels.Panel panel) {
      WebView web = null;
      try {
        Context context = host;
        if (Build.VERSION.SDK_INT >= 30) {
          try {
            Display display = host.getSystemService(DisplayManager.class).getDisplay(Display.DEFAULT_DISPLAY);
            context = host.createDisplayContext(display)
                .createWindowContext(WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY, null);
          } catch (RuntimeException e) {
            // The WebView only needs a context to be made with; its window is the note's.
            Log.w(TAG, "live note picture context: " + e.getClass().getSimpleName());
          }
        }
        web = new WebView(context);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(false);
        settings.setBlockNetworkLoads(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setGeolocationEnabled(false);
        web.setBackgroundColor(Color.TRANSPARENT);
        web.setVerticalScrollBarEnabled(false);
        web.setHorizontalScrollBarEnabled(false);
        // Bare, the lines and white letters lie straight over the app: without a dark edge a white screen swallows them.
        String halo = panel.bare ? "svg{filter:drop-shadow(0 0 1px #000) drop-shadow(0 0 2px rgba(0,0,0,.8))}"
            + "svg text{paint-order:stroke;stroke:#0b1230;stroke-width:3.5px;stroke-linejoin:round}" : "";
        Picture picture = new Picture(deck, host, panel.ratio);
        web.setWebViewClient(picture.new Stays());
        web.loadDataWithBaseURL(null, "<!doctype html><html><head><meta charset='utf-8'>"
            + "<meta http-equiv='Content-Security-Policy' content=\"default-src 'none'; style-src 'unsafe-inline'\">"
            + "<meta name='viewport' content='width=device-width,initial-scale=1'>"
            + "<style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}svg{display:block;width:100%;height:auto}" + halo + "</style>"
            + "</head><body>" + panel.svg + "</body></html>", "text/html", "utf-8", null);
        picture.web = web;
        picture.addView(web, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        return picture;
      } catch (Throwable e) {
        // A missing or broken WebView package must never take the service down.
        Log.w(TAG, "live note picture: " + e.getClass().getSimpleName());
        if (web != null) web.destroy();
        return null;
      }
    }

    private Picture(LivePanelDeck deck, Context context, double ratio) {
      super(context);
      this.deck = deck;
      this.ratio = ratio;
    }

    /** It goes nowhere, and a renderer that dies takes only the picture with it. */
    private final class Stays extends WebViewClient {
      @Override
      public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        return true;
      }

      @Override
      @SuppressWarnings("deprecation")
      public boolean shouldOverrideUrlLoading(WebView view, String url) {
        return true;
      }

      @Override
      public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
        destroy();
        return true;
      }
    }

    void destroy() {
      WebView gone = web;
      web = null;
      if (gone == null) return;
      removeView(gone);
      gone.destroy();
    }

    @Override
    protected void onMeasure(int widthSpec, int heightSpec) {
      int width = MeasureSpec.getSize(widthSpec);
      super.onMeasure(widthSpec, MeasureSpec.makeMeasureSpec((int) Math.round(width / ratio), MeasureSpec.EXACTLY));
    }

    /** A zoomed picture stays inside its own place, not over the words under it. */
    @Override
    protected void dispatchDraw(Canvas canvas) {
      canvas.save();
      canvas.clipRect(0, 0, getWidth(), getHeight());
      super.dispatchDraw(canvas);
      canvas.restore();
    }

    @Override
    public boolean onInterceptTouchEvent(MotionEvent e) {
      return true;
    }

    @Override
    public boolean onTouchEvent(MotionEvent e) {
      int action = e.getActionMasked();
      deck.usedAt = SystemClock.elapsedRealtime();
      // Zoomed, one finger pans: the note must not take it to scroll.
      if (action == MotionEvent.ACTION_DOWN && zoom > 1) getParent().requestDisallowInterceptTouchEvent(true);
      if (e.getPointerCount() > 1) {
        getParent().requestDisallowInterceptTouchEvent(true);
        float span = span(e);
        if (action == MotionEvent.ACTION_MOVE && lastSpan > 0) zoom = LivePanels.zoom(zoom, span / lastSpan);
        lastSpan = span;
      } else {
        lastSpan = 0;
        if (action == MotionEvent.ACTION_MOVE && zoom > 1) {
          getParent().requestDisallowInterceptTouchEvent(true);
          movedX += e.getX() - lastX;
          movedY += e.getY() - lastY;
        }
      }
      // After one of two fingers lifts, the other starts from where it is now.
      int still = action == MotionEvent.ACTION_POINTER_UP && e.getActionIndex() == 0 ? 1 : 0;
      lastX = e.getX(still);
      lastY = e.getY(still);
      movedX = LivePanels.pan(movedX, zoom, getWidth());
      movedY = LivePanels.pan(movedY, zoom, getHeight());
      if (web != null) {
        web.setScaleX(zoom);
        web.setScaleY(zoom);
        web.setTranslationX(movedX);
        web.setTranslationY(movedY);
      }
      return true;
    }
  }

  // --- The orb and its titles ----------------------------------------------------------

  private void ensureOrb() {
    if (orb != null || host == null) return;
    Orb made = new Orb(host);
    made.fit();
    if (add(made, made.params)) orb = made;
  }

  private final class Orb extends View {
    final WindowManager.LayoutParams params = params();
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private float downX, downY;
    private int startX, startY;
    private boolean dragging, dropped;
    /** A finger is on it: its window stays as it is. */
    boolean touched;
    private boolean onRight = true;
    private int centreY = 0;

    Orb(Context context) {
      super(context);
      setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
      setContentDescription("Small notes");
      params.width = params.height = px(64);
    }

    /** At its edge, on the screen as it is now. */
    void fit() {
      if (dragging) return;
      int centreX = BubblePositionMath.snapTargetX(onRight ? screen[0] : 0, screen[0], params.width);
      if (centreY == 0) centreY = screen[1] / 2;
      centreY = BubblePositionMath.clampX(centreY, screen[1], params.height);
      params.x = centreX - params.width / 2;
      // Never at rest over the buttons of an open note. centreY stays where they put it, and it goes back when it can.
      List<int[]> buttons = new ArrayList<int[]>();
      for (Note note : windows.values()) {
        LivePanels.Panel p = note.panel;
        if (p.w > 0 && p.on == screen[0]) buttons.add(LivePanels.buttons(new int[]{p.x, p.y, p.w, p.h}, dp()));
      }
      params.y = LivePanels.orbY(buttons, params.x, params.height, centreY - params.height / 2, top(), screen[1] - params.height);
      update(this, params);
    }

    void letGo() {
      dragging = false;
      dropped = true;
      touched = false;
    }

    @Override
    protected void onDraw(Canvas canvas) {
      float d = dp(), x = getWidth() / 2f, y = getHeight() / 2f;
      paint.setShader(new LinearGradient(0, 0, getWidth(), getHeight(), CYAN, VIOLET, Shader.TileMode.CLAMP));
      paint.setStyle(Paint.Style.STROKE);
      for (int i = 3; i >= 1; i--) {
        paint.setStrokeWidth(3 * i * d);
        paint.setAlpha(64 >> (i - 1));
        canvas.drawCircle(x, y, 24 * d, paint);
      }
      paint.setShader(null);
      paint.setStyle(Paint.Style.FILL);
      paint.setColor(GLASS);
      canvas.drawCircle(x, y, 24 * d, paint);
      paint.setStyle(Paint.Style.STROKE);
      paint.setColor(CYAN);
      paint.setStrokeWidth(1.5f * d);
      canvas.drawCircle(x, y, 24 * d, paint);
      paint.setStyle(Paint.Style.FILL);
      paint.setColor(WHITE);
      paint.setTextSize(17 * d);
      paint.setTextAlign(Paint.Align.CENTER);
      paint.setFakeBoldText(true);
      canvas.drawText(String.valueOf(notes.smalls().size()), x, y + 6 * d, paint);
    }

    @Override
    public boolean onTouchEvent(MotionEvent e) {
      usedAt = SystemClock.elapsedRealtime();
      int what = e.getActionMasked();
      touched = what != MotionEvent.ACTION_UP && what != MotionEvent.ACTION_CANCEL;
      switch (what) {
        case MotionEvent.ACTION_DOWN:
          downX = e.getRawX();
          downY = e.getRawY();
          startX = params.x;
          startY = params.y;
          dragging = dropped = false;
          return true;
        case MotionEvent.ACTION_MOVE:
          if (!dragging && !dropped && Math.hypot(e.getRawX() - downX, e.getRawY() - downY) > ViewConfiguration.get(getContext()).getScaledTouchSlop()) {
            dragging = true;
            fold();
          }
          if (dragging) {
            params.x = startX + Math.round(e.getRawX() - downX);
            params.y = startY + Math.round(e.getRawY() - downY);
            update(this, params);
          }
          return true;
        case MotionEvent.ACTION_UP:
          if (dragging) {
            dragging = false;
            onRight = params.x + params.width / 2 > screen[0] / 2;
            centreY = params.y + params.height / 2;
            fit();
          } else if (dropped) {
            return true;
          } else if (titles == null) {
            unfold();
          } else {
            fold();
          }
          return true;
        case MotionEvent.ACTION_CANCEL:
          dragging = false;
          fit();
          return true;
        default:
          return true;
      }
    }
  }

  private void fold() {
    if (titles == null) return;
    take(titles);
    titles = null;
  }

  private void unfold() {
    if (orb == null || host == null || notes.smalls().isEmpty()) return;
    Titles made = new Titles(host);
    if (!add(made, made.params)) return;
    titles = made;
    // Also a window of ours over everything: the banner's Stop and the caption go above it again.
    PhoneControlReceiver.bannerOnTop();
    LiveCaption.raise();
  }

  /** The titles of the small notes, fanned out beside the orb; more than six scroll. */
  private final class Titles extends ScrollView {
    final WindowManager.LayoutParams params = params();

    Titles(Context context) {
      super(context);
      setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
      LinearLayout list = new LinearLayout(context);
      list.setOrientation(LinearLayout.VERTICAL);
      boolean right = orb.params.x > screen[0] / 2;
      List<LivePanels.Panel> small = notes.smalls();
      int i = 0;
      for (final LivePanels.Panel panel : small) {
        TextView chip = words(context, panel.title, WHITE, 14);
        chip.setSingleLine(true);
        chip.setEllipsize(TextUtils.TruncateAt.END);
        chip.setGravity(Gravity.CENTER_VERTICAL);
        chip.setPadding(px(14), 0, px(14), 0);
        android.graphics.drawable.GradientDrawable ground = new android.graphics.drawable.GradientDrawable();
        ground.setColor(GLASS);
        ground.setCornerRadius(px(20));
        ground.setStroke(px(1), CYAN);
        chip.setBackground(ground);
        chip.setContentDescription("Show " + panel.title);
        chip.setOnClickListener(new View.OnClickListener() {
          @Override
          public void onClick(View v) {
            usedAt = SystemClock.elapsedRealtime();
            fold();
            notes.show(panel.id);
            render();
          }
        });
        LinearLayout.LayoutParams at = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, px(40));
        at.topMargin = at.bottomMargin = px(3);
        at.gravity = right ? Gravity.RIGHT : Gravity.LEFT;
        list.addView(chip, at);
        if (moving()) {
          chip.setAlpha(0f);
          chip.setTranslationX(right ? px(40) : -px(40));
          chip.animate().alpha(1f).translationX(0).setStartDelay(Math.min(i, 6) * 45L).setDuration(160);
        }
        i++;
      }
      addView(list);
      int most = Math.min(px(240), screen[0] - orb.params.width), widest = 0;
      for (int c = 0; c < list.getChildCount(); c++) {
        View chip = list.getChildAt(c);
        chip.measure(MeasureSpec.makeMeasureSpec(most, MeasureSpec.AT_MOST), MeasureSpec.makeMeasureSpec(px(40), MeasureSpec.EXACTLY));
        widest = Math.max(widest, chip.getMeasuredWidth());
      }
      for (int c = 0; c < list.getChildCount(); c++) list.getChildAt(c).getLayoutParams().width = widest;
      params.width = widest;
      params.height = Math.min(small.size(), 6) * px(46);
      params.x = right ? orb.params.x - params.width : orb.params.x + orb.params.width;
      params.y = Math.max(top(), Math.min(orb.params.y + orb.params.height / 2 - params.height / 2, screen[1] - params.height));
    }
  }
}
