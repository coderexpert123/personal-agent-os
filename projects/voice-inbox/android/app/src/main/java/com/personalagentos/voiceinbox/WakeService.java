package com.personalagentos.voiceinbox;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioRecordingConfiguration;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.IBinder;
import android.os.SystemClock;
import android.util.Log;

import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

/**
 * "Hey buddy" (operator, 28 Dec 2026): while it is switched on, the phone listens for those two words by itself
 * (WakeWord; no sound leaves the phone before them) and then opens a hands-free session of live mode, handing it the
 * open microphone, so that what is said right after the words is not lost. It holds the microphone only when
 * WakeGate.whyNot is empty. After a session that left the assistant with something, it asks the server for a while
 * whether that is done, and says so.
 */
public class WakeService extends Service {

  private static final String TAG = "VoiceInbox";
  static final String ACTION_OFF = "com.personalagentos.voiceinbox.action.WAKE_OFF";
  private static final String CHANNEL_ID = "wake";
  private static final int NOTIFICATION_ID = 2003;
  /** In MainActivity.PREFS: "on" (also when nothing is stored) or "off". */
  private static final String MODE = "wake_mode";
  /** What is kept from before the phrase ended: 2 s of 20 ms frames. */
  private static final int RING = 100;
  private static final int BUFFER_BYTES = 4 * LiveVad.RATE * 2;
  private static final long LOOK_MS = 1_000;
  private static final long REOPEN_MS = 2_000;
  /** Whether others record is looked at this often while the microphone is open. */
  private static final long OTHERS_MS = 500;
  /** The server keeps a talk 30 minutes. */
  private static final long SAME_TALK_MS = 25 * 60_000;
  private static final long NEWS_EVERY_MS = 10_000;
  private static final long NEWS_FOR_MS = 45 * 60_000;
  /** Silence after a fed file: the recogniser finishes on it, and the session's last sentence ends on it. */
  private static final int FEED_AFTER_FRAMES = 100;

  private static volatile WakeService running;
  private static volatile String micState = "closed";
  private static volatile long heardAt;
  private static volatile boolean silenced;
  private static String lastTalk;
  private static long talkEndedAt;

  private volatile boolean alive;
  private Thread ears;
  private volatile List<short[]> feeding;
  private final ScheduledExecutorService news = Executors.newSingleThreadScheduledExecutor();
  private News asking;
  /** Another app records: nothing is said into that. */
  private volatile boolean othersNow;

  // --- The setting ----------------------------------------------------------------------

  static String mode(Context context) {
    if (!AppParts.wake(context)) return "off";
    return WakeGate.mode(context.getSharedPreferences(MainActivity.PREFS, MODE_PRIVATE).getString(MODE, null));
  }

  /** "off" or "on"; anything else changes nothing. */
  static void setMode(Context context, String mode) {
    if (!AppParts.wake(context) || !("off".equals(mode) || "on".equals(mode))) return;
    context.getSharedPreferences(MainActivity.PREFS, MODE_PRIVATE).edit().putString(MODE, mode).apply();
    if ("off".equals(mode)) context.stopService(new Intent(context, WakeService.class));
    else if (running == null && micAllowed(context)) WakeStartActivity.open(context, false);
  }

  /** From an app that is seen: starts it when it should run and does not. */
  static void ensure(Context context) {
    if (running == null && !"off".equals(mode(context)) && micAllowed(context)) start(context);
  }

  /** After a restart or an update: through WakeStartActivity, which is seen for a moment. */
  static void afterBoot(Context context) {
    if (!"off".equals(mode(context)) && micAllowed(context)) WakeStartActivity.open(context, false);
  }

  static void start(Context context) {
    if ("off".equals(mode(context))) return;
    try {
      context.startForegroundService(new Intent(context, WakeService.class));
    } catch (RuntimeException e) {
      Log.w(TAG, "wake: start refused: " + e.getClass().getSimpleName());
    }
  }

  private static boolean micAllowed(Context context) {
    return context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
  }

  /** One line, for a check over adb. */
  static String state(Context context) {
    if (!AppParts.wake(context)) return "unavailable";
    return "mode=" + mode(context) + " running=" + (running != null) + " mic=" + micState + " car=" + CarLink.connected(context)
        + " heard=" + (heardAt == 0 ? "never" : (SystemClock.elapsedRealtime() - heardAt) / 1000 + "s ago")
        + " silenced=" + silenced;
  }

  /** "live-wake": on or off sets the mode, any other text only reads. "live-wake-feed": the path of a WAV. */
  static String overAdb(Context context, String op, String text) {
    if ("live-wake-feed".equals(op)) return feed(context, text);
    if (!"live-wake".equals(op)) return "bad-op";
    setMode(context, text);
    return state(context);
  }

  /**
   * A test without a voice: the frames of a 16 kHz mono WAV go the way the microphone's go, and after the phrase into
   * the live session.
   */
  private static String feed(Context context, String path) {
    WakeService service = running;
    if (service == null) return "not-running";
    try {
      List<short[]> frames = frames(Files.readAllBytes(new File(path).toPath()));
      int said = frames.size();
      // A microphone goes on after the last word, and the recogniser needs that to finish: the file gets it too.
      for (int i = 0; i < FEED_AFTER_FRAMES; i++) frames.add(new short[LiveVad.FRAME]);
      service.feeding = frames;
      return "feeding " + said + " frames";
    } catch (IOException | RuntimeException e) {
      Log.w(TAG, "wake: feed: " + e.getClass().getSimpleName() + " " + e.getMessage());
      return "bad-file: " + e.getMessage();
    }
  }

  private static List<short[]> frames(byte[] wav) {
    ByteBuffer in = ByteBuffer.wrap(wav).order(ByteOrder.LITTLE_ENDIAN);
    if (wav.length < 12 || in.getInt(0) != 0x46464952 || in.getInt(8) != 0x45564157) throw new IllegalArgumentException("not a WAV");
    boolean right = false;
    int at = 12;
    while (at + 8 <= wav.length) {
      int name = in.getInt(at), size = in.getInt(at + 4);
      if (size < 0) break;
      if (name == 0x20746d66 && at + 24 <= wav.length) {
        right = in.getShort(at + 8) == 1 && in.getShort(at + 10) == 1 && in.getInt(at + 12) == LiveVad.RATE && in.getShort(at + 22) == 16;
      } else if (name == 0x61746164) {
        if (!right) throw new IllegalArgumentException("not 16 kHz mono 16-bit");
        int samples = Math.min(size, wav.length - at - 8) / 2;
        List<short[]> out = new ArrayList<short[]>();
        for (int from = 0; from < samples; from += LiveVad.FRAME) {
          short[] frame = new short[LiveVad.FRAME];
          for (int i = 0; i < frame.length && from + i < samples; i++) frame[i] = in.getShort(at + 8 + 2 * (from + i));
          out.add(frame);
        }
        return out;
      }
      at += 8 + size + (size & 1);
    }
    throw new IllegalArgumentException("no sound in it");
  }

  // --- The service ----------------------------------------------------------------------

  @Override
  public void onCreate() {
    super.onCreate();
    // Made by the app itself, so that a file for live-wake-feed pushed into it can be read.
    getExternalFilesDir(null);
    NotificationChannel channel = new NotificationChannel(CHANNEL_ID, getString(R.string.wake_label),
        NotificationManager.IMPORTANCE_LOW);
    NotificationManager nm = getSystemService(NotificationManager.class);
    if (nm != null) nm.createNotificationChannel(channel);
  }

  @Override
  public int onStartCommand(Intent intent, int flags, int startId) {
    boolean off = intent != null && ACTION_OFF.equals(intent.getAction());
    // Every start must reach startForeground, also one that ends at once.
    if (!foreground()) return START_NOT_STICKY;
    if (off) setMode(this, "off");
    if (off || "off".equals(mode(this)) || !micAllowed(this)) {
      stopForeground(true);
      stopSelf();
      return START_NOT_STICKY;
    }
    if (ears == null) {
      running = this;
      alive = true;
      LiveVoice.get(this);
      CarLink.connected(this);
      ears = new Thread("wake-mic") {
        @Override
        public void run() {
          listen();
        }
      };
      ears.start();
    }
    return START_STICKY;
  }

  /** False when Android does not give the microphone: the service then stops, it never runs without it. */
  private boolean foreground() {
    Intent off = new Intent(this, WakeService.class).setAction(ACTION_OFF);
    Notification note = new Notification.Builder(this, CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_notify)
        .setContentTitle(getString(R.string.wake_label))
        .setContentText(getString(R.string.wake_notification))
        .setOngoing(true)
        .addAction(new Notification.Action.Builder(null, getString(R.string.wake_off),
            PendingIntent.getService(this, 0, off, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE))
            .build())
        .build();
    try {
      if (Build.VERSION.SDK_INT >= 30) {
        startForeground(NOTIFICATION_ID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            | ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
      } else {
        startForeground(NOTIFICATION_ID, note);
      }
      return true;
    } catch (RuntimeException e) {
      Log.w(TAG, "wake: no microphone service: " + e.getClass().getSimpleName());
      micState = "closed (Android refused the microphone)";
      try {
        // A start that never reaches startForeground takes the app down: reach it, and stop at once.
        if (Build.VERSION.SDK_INT >= 34) startForeground(NOTIFICATION_ID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        stopForeground(true);
      } catch (RuntimeException again) {
        Log.w(TAG, "wake: " + again.getClass().getSimpleName());
      }
      stopSelf();
      return false;
    }
  }

  @Override
  public void onDestroy() {
    alive = false;
    if (running == this) running = null;
    news.shutdownNow();
    if (!LiveModeService.isOn()) LiveVoice.close();
    super.onDestroy();
  }

  @Override
  public IBinder onBind(Intent intent) {
    return null;
  }

  // --- Listening ------------------------------------------------------------------------

  private void listen() {
    WakeWord word = WakeWord.open(this);
    if (word == null) {
      micState = "closed (unavailable)";
      stopSelf();
      return;
    }
    Log.i(TAG, "wake: ready");
    WakeGate gate = new WakeGate();
    List<short[]> ring = new ArrayList<short[]>();
    AudioRecord mic = null;
    AudioManager audio = getSystemService(AudioManager.class);
    long othersAt = 0;
    boolean others = false;
    try {
      while (alive) {
        List<short[]> fed = feeding;
        if (fed != null) {
          feeding = null;
          mic = released(mic);
          gate.reset();
          word.reset();
          ring.clear();
          fed(word, gate, ring, fed);
          continue;
        }
        long now = SystemClock.elapsedRealtime();
        if (mic == null || now - othersAt >= OTHERS_MS) {
          othersAt = now;
          others = othersRecord(audio, mic);
        }
        othersNow = others;
        String why = WakeGate.whyNot(mode(this), LiveModeService.isOn() || LiveModeService.waking() || PhoneControlReceiver.resting(), inCall(audio), DictationService.captureInFlight, others);
        if (!why.isEmpty()) {
          mic = released(mic);
          now("closed (" + why + ")");
          gate.reset();
          word.reset();
          ring.clear();
          SystemClock.sleep(LOOK_MS);
          continue;
        }
        try {
          if (mic == null) {
            mic = open();
            now("open");
          }
          short[] frame = LiveMic.frame(mic);
          // Its own voice, reading an answer, is not somebody calling.
          LiveVoice voice = LiveVoice.peek();
          if (voice != null && voice.busy()) continue;
          if (heard(word, gate, ring, frame)) {
            if (called(ring, mic)) mic = null;
            ring.clear();
            gate.reset();
            word.reset();
          }
        } catch (RuntimeException e) {
          Log.w(TAG, "wake: microphone: " + e.getClass().getSimpleName() + " " + e.getMessage());
          mic = released(mic);
          now("closed (no microphone)");
          SystemClock.sleep(REOPEN_MS);
        }
      }
    } finally {
      released(mic);
      word.close();
      micState = "closed";
    }
  }

  /** The one way a frame is looked at, from the microphone or from a file. True when the phrase has just ended. */
  private static boolean heard(WakeWord word, WakeGate gate, List<short[]> ring, short[] frame) {
    ring.add(frame);
    if (ring.size() > RING) ring.remove(0);
    for (short[] one : gate.feed(frame)) {
      if (word.heard(one)) {
        heardAt = SystemClock.elapsedRealtime();
        Log.i(TAG, "wake: heard the phrase");
        return true;
      }
    }
    return false;
  }

  /** Opens the hands-free session. True when it took the microphone over. */
  private boolean called(List<short[]> before, AudioRecord mic) {
    return LiveModeService.wake(this, sameTalk(), mic, new ArrayList<short[]>(before));
  }

  /** The assistant gesture: the same talk without the phrase, also while "Hey buddy" is switched off. */
  static void assist(Context context) {
    LiveModeService.assist(context, sameTalk());
  }

  private void fed(WakeWord word, WakeGate gate, List<short[]> ring, List<short[]> frames) {
    for (int i = 0; i < frames.size() && alive; i++) {
      if (!heard(word, gate, ring, frames.get(i))) continue;
      // What follows the phrase in the file is what the session hears next.
      List<short[]> before = new ArrayList<short[]>(ring);
      before.addAll(frames.subList(i + 1, frames.size()));
      boolean went = called(before, null);
      Log.i(TAG, "wake: feed done, frames=" + frames.size() + " heard=true session=" + went);
      ring.clear();
      gate.reset();
      word.reset();
      return;
    }
    Log.i(TAG, "wake: feed done, frames=" + frames.size() + " heard=false");
    ring.clear();
    gate.reset();
    word.reset();
  }

  private static AudioRecord open() {
    AudioRecord.Builder builder = new AudioRecord.Builder().setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION)
        .setAudioFormat(new AudioFormat.Builder().setSampleRate(LiveVad.RATE)
            .setChannelMask(AudioFormat.CHANNEL_IN_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
        .setBufferSizeInBytes(BUFFER_BYTES);
    // Other apps keep their microphone.
    if (Build.VERSION.SDK_INT >= 30) builder.setPrivacySensitive(false);
    AudioRecord mic = builder.build();
    if (mic.getState() != AudioRecord.STATE_INITIALIZED) {
      mic.release();
      throw new IllegalStateException("no microphone");
    }
    mic.startRecording();
    return mic;
  }

  private static AudioRecord released(AudioRecord mic) {
    if (mic != null) mic.release();
    return null;
  }

  private static void now(String state) {
    if (state.equals(micState)) return;
    micState = state;
    Log.i(TAG, "wake: mic " + state);
  }

  private static boolean inCall(AudioManager audio) {
    int mode = audio == null ? AudioManager.MODE_NORMAL : audio.getMode();
    return mode == AudioManager.MODE_IN_CALL || mode == AudioManager.MODE_IN_COMMUNICATION;
  }

  /** Another app records. Also notes whether Android gives our own recording silence. */
  private static boolean othersRecord(AudioManager audio, AudioRecord mic) {
    boolean others = false;
    try {
      for (AudioRecordingConfiguration one : audio.getActiveRecordingConfigurations()) {
        if (mic == null || one.getClientAudioSessionId() != mic.getAudioSessionId()) others = true;
        else if (Build.VERSION.SDK_INT >= 29) silenced = one.isClientSilenced();
      }
    } catch (RuntimeException e) {
      return false;
    }
    return others;
  }

  // --- After a session ------------------------------------------------------------------

  private static synchronized String sameTalk() {
    return lastTalk != null && SystemClock.elapsedRealtime() - talkEndedAt < SAME_TALK_MS ? lastTalk : null;
  }

  /** A hands-free session is over. away, awayOther: the assistant, or the other profile's, still has something of it. */
  static void ended(String session, boolean away, boolean awayOther) {
    synchronized (WakeService.class) {
      lastTalk = session;
      talkEndedAt = SystemClock.elapsedRealtime();
    }
    WakeService service = running;
    if (service != null && (away || awayOther)) service.askNews(session, away, awayOther);
  }

  /** Says it, with the voice the session would use. */
  static void say(Context context, String words) {
    LiveVoice.get(context).say(words, CarLink.connected(context));
  }

  /** The other assistant's news: the phone's own voice, so its words go to no server. */
  static void sayOwn(Context context, String words) {
    LiveVoice.get(context).say(words, CarLink.connected(context), true);
  }

  /**
   * A talk that goes on keeps what an earlier session left with the other profile. The one before goes on until this
   * replaces it, so a false alarm or a short question in between loses nothing (28 Dec 2026).
   */
  private synchronized void askNews(String session, boolean away, boolean awayOther) {
    if (news.isShutdown()) return;
    News had = asking;
    News next = new News(session, away, awayOther || had != null && had.other && had.session.equals(session));
    if (had != null) had.running.cancel(false);
    next.running = news.scheduleWithFixedDelay(next, NEWS_EVERY_MS, NEWS_EVERY_MS, TimeUnit.MILLISECONDS);
    asking = next;
  }

  private synchronized void over(News which) {
    which.running.cancel(false);
    if (asking == which) asking = null;
  }

  private final class News implements Runnable {
    private final long until = SystemClock.elapsedRealtime() + NEWS_FOR_MS;
    private final String session;
    private volatile boolean mine;
    private volatile boolean other;
    private ScheduledFuture<?> running;

    News(String session, boolean mine, boolean other) {
      this.session = session;
      this.mine = mine;
      this.other = other;
    }

    @Override
    public void run() {
      if (SystemClock.elapsedRealtime() > until || !mine && !other) {
        over(this);
        return;
      }
      // A session that is on asks for itself, and nothing is said into a pause, a call or another recording.
      if (LiveModeService.isOn() || LiveModeService.waking() || PhoneControlReceiver.resting() || inCall(getSystemService(AudioManager.class))
          || othersNow || DictationService.captureInFlight) return;
      try {
        DictationApiClient client = new DictationApiClient(WakeService.this);
        client.keepOpen();
        if (mine) {
          Map<String, Object> reply = post(client, session, false);
          if (reply != null) {
            mine = left(reply);
            if (tell(client, session, reply, false)) return;
          }
        }
        if (other) {
          Map<String, Object> reply = post(client, session, true);
          other = reply != null && left(reply);
          if (reply != null) tell(client, session, reply, true);
        }
      } catch (Exception e) {
        Log.w(TAG, "wake: news: " + e.getClass().getSimpleName() + " " + e.getMessage());
      }
    }
  }

  private static boolean left(Map<?, ?> reply) {
    return reply.get("left") instanceof Number && ((Number) reply.get("left")).intValue() > 0;
  }

  /** The same body as live mode's own news. */
  @SuppressWarnings("unchecked")
  private Map<String, Object> post(DictationApiClient client, String session, boolean other) throws Exception {
    Map<String, Object> body = new LinkedHashMap<String, Object>();
    body.put("session", session);
    if (other) body.put("named", client.otherLabel());
    body.put("panels", true);
    body.put("panels_open", LivePanelDeck.get(this).notes.forServer());
    LiveModeService.handsFree(this, body);
    String json = MiniJson.write(body);
    String answer = other ? client.postOther("api/v1/voice-live/news", json, 30_000)
        : client.postJson("api/v1/voice-live/news", json, 30_000);
    Object parsed = answer == null ? null : MiniJson.parse(answer);
    return parsed instanceof Map ? (Map<String, Object>) parsed : null;
  }

  /** A question opens a session with it as the first one (true); words are said. What is left is asked for after it. */
  private boolean tell(DictationApiClient client, String session, Map<String, Object> reply, boolean other) {
    // Asked for just before a pause: said after it, and after a call that came in it. The server gives it only once.
    boolean waited = false;
    while (alive && (PhoneControlReceiver.resting() || waited && inCall(getSystemService(AudioManager.class)))) {
      waited = true;
      SystemClock.sleep(LOOK_MS);
    }
    if (waited && !alive) return true;
    LiveVoice.about(session);
    String words = LiveText.aloud(reply);
    if (other) {
      reply.put(LiveModeService.OTHERS_NEWS, true);
      Map<String, Object> open = LiveText.map(reply, "pending");
      if (open != null) open.put("other", true);
    }
    if (LiveText.asks(reply)) {
      if (!LiveModeService.ask(this, session, reply)) {
        if (other) sayOwn(this, words);
        else say(this, words);
      }
      return true;
    }
    Object panel = reply.remove("panel");
    Object what = LivePanels.actions(reply.remove("panel_dos"), reply.remove("panel_do"));
    if (panel != null || what != null) {
      LivePanelDeck.get(this).apply(panel, what, session, other ? client.otherKey() : client.openKey());
    }
    if (!words.isEmpty()) {
      if (other) sayOwn(this, words);
      else say(this, words);
    }
    return false;
  }
}
