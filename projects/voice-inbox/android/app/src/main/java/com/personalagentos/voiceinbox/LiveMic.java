package com.personalagentos.voiceinbox;

import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Build;

/**
 * The microphone of live voice control. It is the one Android makes for calls, which takes the
 * phone's own sound out: a playing video was taken for the person (18 Dec 2026). Measured on the
 * operator's phone that day, speaker at 10 of 16, usual level in three rounds: with a video playing
 * 19 to 36 on the recognition source and 0 on this one; with it paused 4 and 0. An echo canceller
 * put on either source by hand made it no better.
 */
final class LiveMic {

  private LiveMic() {}

  static AudioRecord open() {
    int least = AudioRecord.getMinBufferSize(LiveVad.RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
    AudioRecord.Builder builder = new AudioRecord.Builder().setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
        .setAudioFormat(new AudioFormat.Builder().setSampleRate(LiveVad.RATE)
            .setChannelMask(AudioFormat.CHANNEL_IN_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
        .setBufferSizeInBytes(Math.max(least, LiveVad.FRAME * 2 * 50));
    // This source shuts every other app's microphone off unless told not to.
    if (Build.VERSION.SDK_INT >= 30) builder.setPrivacySensitive(false);
    AudioRecord mic = builder.build();
    if (mic.getState() != AudioRecord.STATE_INITIALIZED) {
      mic.release();
      throw new IllegalStateException("no microphone");
    }
    return mic;
  }

  static short[] frame(AudioRecord mic) {
    short[] frame = new short[LiveVad.FRAME];
    int got = 0;
    while (got < frame.length) {
      int n = mic.read(frame, got, frame.length - got);
      if (n <= 0) throw new IllegalStateException("microphone read " + n);
      got += n;
    }
    return frame;
  }
}
