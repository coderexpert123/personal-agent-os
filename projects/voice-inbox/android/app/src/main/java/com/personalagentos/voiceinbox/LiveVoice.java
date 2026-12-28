package com.personalagentos.voiceinbox;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.os.SystemClock;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.util.Log;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

/**
 * The voice of a hands-free session ("Hey buddy"): the phone reads replies, questions and what went wrong aloud.
 * One for the app, as the engine takes a moment to start: WakeService opens it so the first answer is not late.
 * While it speaks, and a moment after, busy() is true, and nobody listens to the microphone.
 *
 * The voice comes from the server, sentence by sentence (LiveVoiceStream decides what from where); the phone's own
 * engine says it when the server is late or fails, so it is never silent.
 */
final class LiveVoice {

  private static final String TAG = "VoiceInbox";
  /** The room's echo of the last word is gone by then. */
  private static final long AFTER_MS = 300;

  private static LiveVoice one;

  static synchronized LiveVoice get(Context context) {
    if (one == null) one = new LiveVoice(context.getApplicationContext());
    return one;
  }

  /** The voice if there is one already. */
  static synchronized LiveVoice peek() {
    return one;
  }

  /** The session whose words are said from now on. */
  static void about(String live) {
    session = live;
  }

  /** Stops speaking and lets the engine go. */
  static synchronized void close() {
    if (one == null) return;
    one.stop();
    one.engine.shutdown();
    one = null;
  }

  private final Context app;
  private final AudioManager audio;
  private TextToSpeech engine;
  private long openedAt;
  /** null until the engine has answered. */
  private Boolean ready;
  private final List<String> early = new ArrayList<String>();
  private final LiveVoiceStream queue = new LiveVoiceStream();
  /** The talk of the request to the server: the live session's, when there is one. */
  private static volatile String session = "live-" + UUID.randomUUID().toString().substring(0, 13);
  /** What is being said now, from the first say() until all of it was heard; else null. */
  private Run run;
  private boolean earlyCar;
  /** What the phone's own engine has and has not said yet, by id, in order. */
  private final Map<String, String> open = new LinkedHashMap<String, String>();
  /** When the engine was last seen at work, or asked whether it is still there. */
  private long engineAt;
  private static final long ENGINE_MS = 1_500;
  private int ids;
  private AudioFocusRequest focus;
  private long doneAt = -AFTER_MS;
  /** An engine that is gone (an update of it ends the connection for good) is opened again, not more often than this. */
  private static final long REOPEN_MS = 10_000;
  /** An engine that never says it is done does not deafen the phone for ever. */
  private long giveUpAt;

  private LiveVoice(Context context) {
    app = context;
    audio = context.getSystemService(AudioManager.class);
    connect();
  }

  private synchronized void connect() {
    ready = null;
    openedAt = SystemClock.elapsedRealtime();
    engine = new TextToSpeech(app, new TextToSpeech.OnInitListener() {
      @Override
      public void onInit(int status) {
        started(status);
      }
    });
    engine.setOnUtteranceProgressListener(new UtteranceProgressListener() {
      @Override
      public void onStart(String id) {}

      @Override
      public void onDone(String id) {
        done(id);
      }

      @Override
      public void onError(String id) {
        Log.w(TAG, "wake: the voice failed");
        done(id);
      }

      @Override
      public void onStop(String id, boolean interrupted) {
        done(id);
      }
    });
  }

  private synchronized void started(int status) {
    ready = status == TextToSpeech.SUCCESS;
    if (!ready) {
      Log.w(TAG, "wake: no voice on this phone");
      early.clear();
      return;
    }
    int set = engine.setLanguage(new Locale("en", "IN"));
    if (set == TextToSpeech.LANG_MISSING_DATA || set == TextToSpeech.LANG_NOT_SUPPORTED) engine.setLanguage(Locale.getDefault());
    List<String> now = new ArrayList<String>(early);
    early.clear();
    for (String text : now) speak(text, earlyCar);
  }

  /** Says it after what is being said. In a car it goes out like a navigation voice. */
  synchronized void say(String text, boolean car) {
    say(text, car, false);
  }

  /** ownOnly: the words stay on the phone, its own engine says them. */
  synchronized void say(String text, boolean car, boolean ownOnly) {
    String words = LiveText.spoken(text);
    if (words.isEmpty()) return;
    if (ready != null && !ready) reopen();
    long now = SystemClock.elapsedRealtime();
    giveUpAt = Math.max(giveUpAt, now) + 10_000 + 100L * words.length();
    Log.i(TAG, "wake: voice speaks " + words.length() + " chars");
    queue.add(LiveText.sentences(words), now, ownOnly);
    if (run == null) start(car, now);
  }

  private static AudioAttributes attributes(boolean car) {
    return new AudioAttributes.Builder()
        .setUsage(car ? AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE : AudioAttributes.USAGE_ASSISTANT)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build();
  }

  /** The phone's own engine. */
  private void speak(String said, boolean car) {
    engine.setAudioAttributes(attributes(car));
    String id = "buddy-" + (++ids);
    open.put(id, said);
    // Its own time: what the server's voice took before is not taken from it.
    engineAt = SystemClock.elapsedRealtime();
    giveUpAt = Math.max(giveUpAt, engineAt) + 100L * said.length();
    if (engine.speak(said, TextToSpeech.QUEUE_ADD, null, id) == TextToSpeech.SUCCESS) return;
    done(id);
    if (!reopen()) return;
    early.add(said);
    earlyCar = car;
  }

  /** True when a new engine is on its way: it says what waits in early. */
  private boolean reopen() {
    if (SystemClock.elapsedRealtime() - openedAt < REOPEN_MS) return false;
    Log.w(TAG, "wake: the voice is opened again");
    // What the old one still had is the new one's: it reports nothing of it any more.
    early.addAll(open.values());
    open.clear();
    engine.shutdown();
    connect();
    return true;
  }

  /** An engine that was killed says nothing more, not even that it is done: asked when it is quiet with words left. */
  private void lookAtEngine(boolean car, long now) {
    if (open.isEmpty() || ready == null || !ready || now - engineAt < ENGINE_MS) return;
    engineAt = now;
    if (engine.isSpeaking() || engine.playSilentUtterance(0, TextToSpeech.QUEUE_ADD, null) == TextToSpeech.SUCCESS) return;
    if (reopen()) earlyCar = car;
  }

  private synchronized void done(String id) {
    open.remove(id);
  }

  private void quiet() {
    doneAt = SystemClock.elapsedRealtime();
    giveUpAt = 0;
    if (focus != null) audio.abandonAudioFocusRequest(focus);
    focus = null;
  }

  /** Speaking or about to, or only just done. */
  synchronized boolean busy() {
    long now = SystemClock.elapsedRealtime();
    if (run != null && now > giveUpAt) stop();
    return run != null || now - doneAt < AFTER_MS;
  }

  /** The person ended it: not one word more. */
  synchronized void stop() {
    early.clear();
    engine.stop();
    open.clear();
    queue.stop();
    if (run != null) end();
  }

  // --- The server's voice -----------------------------------------------------------

  private static final String PATH = "api/v1/voice-live/voice";
  private static final int READ_MS = 8_000;
  private static final long TICK_MS = 10;
  /** 0.2 s of sound: the first piece of a sentence (0.3 s) starts the track. */
  private static final int BUFFER_BYTES = LiveVoiceStream.RATE * 2 / 5;
  private static final int WRITE_BYTES = 4_800;
  /** A playback head that stands this long short of the end gets silence behind it. */
  private static final long STALL_MS = 200;
  /** A speaker that does not move for this long with sound waiting is broken. */
  private static final long STUCK_MS = 5_000;

  /** One say-run: its two threads and its track. All fields are read and written under the voice's lock. */
  private final class Run {
    final boolean car;
    final long began;
    volatile boolean over;
    AudioTrack track;
    /** Frames given to the track, and where the last real sound among them ends. */
    long written, sound;
    /** The sentence being written and how far. */
    LiveVoiceStream.Part part;
    int from;
    long head, movedAt;
    /** When the speaker last moved, or had nothing to move for. */
    long playedAt;
    boolean heard;

    Run(boolean car, long began) {
      this.car = car;
      this.began = began;
    }

    /** All real sound has come out of the speaker (its playback head, not the last write). */
    boolean drained() {
      return track == null || head >= sound;
    }

    void look(long now) {
      if (track == null) return;
      long at = track.getPlaybackHeadPosition() & 0xffffffffL;
      if (at != head) movedAt = now;
      // While real sound comes out the run is not given up, however slowly it comes.
      if (at != head && head < sound) giveUpAt = Math.max(giveUpAt, now + 10_000);
      if (at != head || at >= sound) playedAt = now;
      head = at;
      if (!heard && head > 0) {
        heard = true;
        Log.i(TAG, "wake: server voice, first sound after " + (now - began) + " ms");
      }
    }

    /** How many bytes the track took; it is never waited for. */
    int write(byte[] bytes) {
      if (track == null) {
        track = new AudioTrack.Builder()
            .setAudioAttributes(attributes(car))
            .setAudioFormat(new AudioFormat.Builder().setSampleRate(LiveVoiceStream.RATE)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
            .setTransferMode(AudioTrack.MODE_STREAM)
            .setBufferSizeInBytes(Math.max(BUFFER_BYTES,
                AudioTrack.getMinBufferSize(LiveVoiceStream.RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)))
            .build();
        track.play();
        written = sound = head = 0;
        playedAt = SystemClock.elapsedRealtime();
      }
      int took = track.write(bytes, 0, bytes.length, AudioTrack.WRITE_NON_BLOCKING);
      if (took < 0) throw new IllegalStateException("write " + took);
      written += took / 2;
      return took;
    }

    /** A short end of a sentence does not start the track by itself: silence behind it pushes it out. */
    void flush(long now) {
      if (now - movedAt < STALL_MS) return;
      movedAt = now;
      write(new byte[WRITE_BYTES]);
    }

    void release() {
      if (track == null) return;
      try {
        track.pause();
        track.flush();
      } catch (IllegalStateException e) {
        Log.w(TAG, "wake: the track: " + e.getMessage());
      }
      track.release();
      track = null;
    }
  }

  private void start(boolean car, long now) {
    focus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK).setAudioAttributes(attributes(car)).build();
    audio.requestAudioFocus(focus);
    final Run started = new Run(car, now);
    run = started;
    new Thread("wake-voice-fetch") {
      @Override
      public void run() {
        fetch(started);
      }
    }.start();
    new Thread("wake-voice-play") {
      @Override
      public void run() {
        while (play(started)) SystemClock.sleep(TICK_MS);
      }
    }.start();
  }

  /**
   * Asks the server for one sentence after the other. A request that is out when the run is stopped cannot be taken
   * back; its answer is dropped, and the next run has a thread of its own.
   */
  private void fetch(Run mine) {
    LiveVoiceStream.Post post = new LiveVoiceStream.Post() {
      @Override
      public String post(String json) throws Exception {
        return new DictationApiClient(app).postJson(PATH, json, READ_MS);
      }
    };
    LiveVoiceStream.Clock clock = new LiveVoiceStream.Clock() {
      @Override
      public long now() {
        return SystemClock.elapsedRealtime();
      }
    };
    while (!mine.over) {
      LiveVoiceStream.Part part = queue.toFetch();
      if (part == null) {
        SystemClock.sleep(TICK_MS);
        continue;
      }
      int had = queue.size(part);
      queue.fetch(part, session, post, clock);
      // An answer with nothing new is not asked after again at once.
      if (queue.size(part) == had && !queue.complete(part)) SystemClock.sleep(10 * TICK_MS);
    }
  }

  /** No sound comes out of this phone's track: its own voice says the rest, and nothing is left deaf or silent. */
  private void trackFailed(Run mine, String what, long now) {
    Log.w(TAG, "wake: the track failed: " + what);
    mine.release();
    mine.part = null;
    mine.written = mine.sound = mine.head = 0;
    queue.ownVoice("the track failed", now);
  }

  /** One step of the run. Nothing thrown here may end the thread: it would take the app down with it. */
  private synchronized boolean play(Run mine) {
    try {
      return step(mine);
    } catch (RuntimeException e) {
      trackFailed(mine, e.getClass().getSimpleName(), SystemClock.elapsedRealtime());
      return true;
    }
  }

  /** One step of saying what waits, in order, by one voice at a time. False when the run is over. */
  private boolean step(Run mine) {
    if (mine.over) return false;
    long now = SystemClock.elapsedRealtime();
    if (now > giveUpAt) {
      stop();
      return false;
    }
    queue.tick(now);
    String why = queue.takeWhy();
    if (why != null) Log.i(TAG, "wake: own voice: " + why);
    mine.look(now);
    if (mine.track != null && !mine.drained() && now - mine.playedAt > STUCK_MS) trackFailed(mine, "no movement", now);
    lookAtEngine(mine.car, now);
    LiveVoiceStream.Part part = queue.head();
    if (part == null) {
      if (!mine.drained()) mine.flush(now);
      else if (open.isEmpty() && early.isEmpty()) {
        end();
        return false;
      }
    } else if (queue.own(part)) {
      // The engine starts only when the server's voice has been heard to its end.
      if (!mine.drained()) {
        mine.flush(now);
      } else {
        queue.done(part);
        if (ready == null) {
          early.add(part.text);
          earlyCar = mine.car;
        } else if (ready) {
          speak(part.text, mine.car);
        }
      }
    } else if (open.isEmpty() && early.isEmpty()) {
      if (mine.part != part) {
        mine.part = part;
        mine.from = 0;
      }
      boolean enough = queue.enough(part, mine.from, !mine.drained(), mine.sound > 0);
      queue.waiting(part, !enough && mine.drained(), now);
      byte[] next = enough ? queue.read(part, mine.from, WRITE_BYTES) : new byte[0];
      if (next.length > 0) {
        if (mine.drained()) mine.movedAt = now;
        int took = mine.write(next);
        mine.from += took;
        if (took > 0) mine.sound = mine.written;
      }
      if (queue.complete(part) && mine.from == queue.size(part)) queue.done(part);
      else if (next.length == 0 && !mine.drained()) mine.flush(now);
    }
    return true;
  }

  private void end() {
    run.over = true;
    run.release();
    run = null;
    quiet();
  }

  private static final int CHIME_RATE = 16_000;

  /** The short sounds of a hands-free session, on the music stream: two rising tones at the start, one low tone at the end. */
  static void chime(boolean rising) {
    int[] hz = rising ? new int[]{660, 990} : new int[]{330};
    final int each = CHIME_RATE * (rising ? 110 : 220) / 1000;
    short[] sound = new short[each * hz.length];
    for (int t = 0; t < hz.length; t++) {
      for (int i = 0; i < each; i++) {
        // A short fade at both ends, or each tone clicks.
        double fade = Math.min(1, Math.min(i, each - i) / (CHIME_RATE / 100.0));
        sound[t * each + i] = (short) (Math.sin(2 * Math.PI * hz[t] * i / CHIME_RATE) * fade * 9000);
      }
    }
    try {
      final AudioTrack track = new AudioTrack.Builder()
          .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
              .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
          .setAudioFormat(new AudioFormat.Builder().setSampleRate(CHIME_RATE).setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
              .setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
          .setTransferMode(AudioTrack.MODE_STATIC).setBufferSizeInBytes(sound.length * 2).build();
      track.write(sound, 0, sound.length);
      track.play();
      new Thread("wake-chime") {
        @Override
        public void run() {
          SystemClock.sleep(600);
          track.release();
        }
      }.start();
    } catch (RuntimeException e) {
      Log.w(TAG, "wake: no sound: " + e.getClass().getSimpleName());
    }
  }
}
