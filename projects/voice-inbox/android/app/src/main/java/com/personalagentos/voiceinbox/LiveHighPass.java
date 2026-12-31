package com.personalagentos.voiceinbox;

/** How loud a frame of sound is above a frequency: a second-order high-pass, which goes on from frame to frame. No Android types. */
final class LiveHighPass {

  private final double b0, b1, b2, a1, a2;
  private double x1, x2, y1, y2;

  LiveHighPass(double hz) {
    double w = 2 * Math.PI * hz / LiveVad.RATE, cos = Math.cos(w), alpha = Math.sin(w) / (2 * Math.sqrt(0.5)), a0 = 1 + alpha;
    b0 = b2 = (1 + cos) / 2 / a0;
    b1 = -(1 + cos) / a0;
    a1 = -2 * cos / a0;
    a2 = (1 - alpha) / a0;
  }

  double level(short[] frame) {
    double sum = 0;
    for (short s : frame) {
      double y = b0 * s + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1;
      x1 = s;
      y2 = y1;
      y1 = y;
      sum += y * y;
    }
    return Math.sqrt(sum / Math.max(1, frame.length));
  }
}
