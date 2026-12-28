package com.personalagentos.voiceinbox;

import android.content.Context;
import android.util.Log;

import com.k2fsa.sherpa.onnx.FeatureConfig;
import com.k2fsa.sherpa.onnx.KeywordSpotter;
import com.k2fsa.sherpa.onnx.KeywordSpotterConfig;
import com.k2fsa.sherpa.onnx.OnlineModelConfig;
import com.k2fsa.sherpa.onnx.OnlineStream;
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/**
 * The wake phrase recogniser (sherpa-onnx keyword spotter). Everything happens on the phone. Only the full build
 * carries the engine and the model, so this class is loaded only when AppParts.wake says so.
 */
final class WakeWord {

  private static final String TAG = "VoiceInbox";
  private static final String[] FILES = {"encoder.onnx", "decoder.onnx", "joiner.onnx", "tokens.txt", "keywords.txt"};
  /** Frames decoded at once. */
  private static final int BATCH = 5;
  /**
   * Guesses kept side by side. With the engine's own 4 the operator's calls were often missed; 16 also heard the phrase
   * in other talk (FEATURE-NOTES, "Hey buddy").
   */
  private static final int PATHS = 8;
  /** Quiet sound is turned up to this peak before the recogniser gets it, at most TOP times. */
  private static final float PEAK = 0.6f, TOP = 30f;
  /** The peak that counts fades by this much with each batch, so a call after a loud sound is turned up again. */
  private static final float FADE = 0.97f;

  private KeywordSpotter spotter;
  private OnlineStream stream;
  private final float[] batch = new float[BATCH * LiveVad.FRAME];
  private int filled;
  private float loudest;

  /** null when the engine or the model cannot be loaded: the wake phrase is then unavailable. */
  static WakeWord open(Context context) {
    try {
      return new WakeWord(context);
    } catch (Throwable e) {
      Log.w(TAG, "wake: unavailable: " + e.getClass().getSimpleName() + " " + e.getMessage());
      return null;
    }
  }

  private WakeWord(Context context) throws IOException {
    File dir = copied(context);
    OnlineModelConfig model = OnlineModelConfig.builder()
        .setTransducer(OnlineTransducerModelConfig.builder()
            .setEncoder(path(dir, "encoder.onnx")).setDecoder(path(dir, "decoder.onnx")).setJoiner(path(dir, "joiner.onnx"))
            .build())
        .setTokens(path(dir, "tokens.txt")).setNumThreads(1).build();
    spotter = new KeywordSpotter(KeywordSpotterConfig.builder()
        .setFeatureConfig(FeatureConfig.builder().setSampleRate(LiveVad.RATE).setFeatureDim(80).build())
        .setOnlineModelConfig(model).setKeywordsFile(path(dir, "keywords.txt"))
        .setMaxActivePaths(PATHS).build());
    stream = spotter.createStream();
  }

  private static String path(File dir, String name) {
    return new File(dir, name).getPath();
  }

  /** The model files in filesDir/wake, copied from the assets once for each version of the app. */
  private static File copied(Context context) throws IOException {
    File dir = new File(context.getFilesDir(), "wake");
    File mark = new File(dir, "version");
    String version = String.valueOf(BuildConfig.VERSION_CODE);
    if (mark.isFile() && version.equals(new String(Files.readAllBytes(mark.toPath()), StandardCharsets.UTF_8))) return dir;
    if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("no folder for the model");
    mark.delete();
    byte[] block = new byte[64 * 1024];
    for (String name : FILES) {
      try (InputStream in = context.getAssets().open("wake/" + name); OutputStream out = new FileOutputStream(new File(dir, name))) {
        for (int n = in.read(block); n > 0; n = in.read(block)) out.write(block, 0, n);
      }
    }
    Files.write(mark.toPath(), version.getBytes(StandardCharsets.UTF_8));
    return dir;
  }

  /** One 20 ms frame; true when the phrase has just ended. */
  boolean heard(short[] frame) {
    for (int i = 0; i < frame.length && filled < batch.length; i++) batch[filled++] = frame[i] / 32768f;
    if (filled < batch.length) return false;
    filled = 0;
    turnUp();
    stream.acceptWaveform(batch, LiveVad.RATE);
    while (spotter.isReady(stream)) {
      spotter.decode(stream);
      if (!spotter.getResult(stream).getKeyword().isEmpty()) {
        reset();
        return true;
      }
    }
    return false;
  }

  /** Somebody calling from across the room is as loud to the recogniser as somebody close to the phone. */
  private void turnUp() {
    loudest *= FADE;
    for (float one : batch) loudest = Math.max(loudest, Math.abs(one));
    float gain = Math.max(1f, Math.min(TOP, PEAK / Math.max(loudest, 1e-6f)));
    for (int i = 0; i < batch.length; i++) batch[i] *= gain;
  }

  /**
   * Forgets what was heard so far. A new stream: spotter.reset keeps the sound it has buffered, and the same call was
   * then heard or missed by where the last one ended (3 of 12 missed in a row, 28 Dec 2026).
   */
  void reset() {
    filled = 0;
    loudest = 0;
    stream.release();
    stream = spotter.createStream();
  }

  void close() {
    if (stream != null) stream.release();
    stream = null;
    if (spotter != null) spotter.release();
    spotter = null;
  }
}
