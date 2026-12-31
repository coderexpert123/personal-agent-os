package com.personalagentos.voiceinbox;

/** How loud what the speaker was given is, by its place in the track (LiveVoice), in steps of 20 ms. No Android types. */
final class LiveLoudness {

  private static final int BLOCK = LiveVoiceStream.RATE / 50;
  /** What the microphone hears now left the track up to this long ago. */
  private static final int BACK = LiveVoiceStream.RATE * 3 / 10;
  private static final int AHEAD = LiveVoiceStream.RATE / 25;

  private final double[] levels = new double[256];
  private long frames;
  private double sum;

  /** 16-bit sound, silence too: the first so many bytes went to the track. */
  void add(byte[] pcm, int bytes) {
    for (int i = 0; i + 1 < bytes; i += 2) {
      int s = (short) ((pcm[i] & 0xff) | pcm[i + 1] << 8);
      sum += (double) s * s;
      if (++frames % BLOCK == 0) {
        levels[(int) ((frames / BLOCK - 1) % levels.length)] = Math.sqrt(sum / BLOCK);
        sum = 0;
      }
    }
  }

  /** The loudest moment around the playback head. */
  double around(long head) {
    long last = Math.min((head + AHEAD) / BLOCK, frames / BLOCK - 1);
    double most = 0;
    for (long at = Math.max(Math.max(0, (head - BACK) / BLOCK), frames / BLOCK - levels.length); at <= last; at++) {
      most = Math.max(most, levels[(int) (at % levels.length)]);
    }
    return most;
  }
}
