package com.personalagentos.voiceinbox;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.UnknownHostException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * The path health probe (WP-13, cloud gateway; contract 13.5): an origin is
 * healthy iff GET <origin>/api/v1/health answers 200 with a body naming the
 * voice-inbox service. JDK HttpURLConnection only — no Android types. Any
 * exception (refused, timeout, malformed url) reads as unhealthy, and so does a
 * *.ts.net name with no Tailscale address (2.1.70: nothing is tried then).
 */
public final class HealthProbe {

  private static final int BODY_LIMIT = 65536;

  private HealthProbe() {
  }

  /** Name lookup, a seam for the JVM tests. */
  interface Resolver {
    InetAddress[] resolve(String host) throws UnknownHostException;
  }

  private static final Resolver SYSTEM = new Resolver() {
    @Override
    public InetAddress[] resolve(String host) throws UnknownHostException {
      return InetAddress.getAllByName(host);
    }
  };

  public static boolean probe(String origin, int timeoutMs) {
    return probe(origin, timeoutMs, SYSTEM);
  }

  /**
   * Returns within 2 x timeoutMs whatever the network does. timeoutMs alone does not bound it:
   * the connect timeout applies to each address of a name in turn (a tailnet name with Funnel on
   * has six public ones: 16 s with Tailscale off, measured 27 Dec 2026), and the read timeout to
   * each read. So the attempt runs on its own thread and is left behind at the deadline.
   */
  static boolean probe(final String origin, final int timeoutMs, final Resolver resolver) {
    final long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(2L * timeoutMs);
    final AtomicReference<HttpURLConnection> open = new AtomicReference<HttpURLConnection>();
    final AtomicBoolean healthy = new AtomicBoolean();
    final CountDownLatch done = new CountDownLatch(1);
    Thread attempt = new Thread("health-probe") {
      @Override
      public void run() {
        try {
          healthy.set(attempt(origin, timeoutMs, resolver, deadline, open));
        } finally {
          done.countDown();
        }
      }
    };
    attempt.setDaemon(true);
    attempt.start();
    try {
      if (done.await(deadline - System.nanoTime(), TimeUnit.NANOSECONDS)) return healthy.get();
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
    abandon(open.get());
    return false;
  }

  /** Closes a connection nobody waits for, off the caller's thread. */
  private static void abandon(final HttpURLConnection c) {
    if (c == null) return;
    Thread closer = new Thread("health-probe-close") {
      @Override
      public void run() {
        c.disconnect();
      }
    };
    closer.setDaemon(true);
    closer.start();
  }

  private static boolean attempt(String origin, int timeoutMs, Resolver resolver, long deadline,
      AtomicReference<HttpURLConnection> open) {
    HttpURLConnection c = null;
    try {
      URL url = new URL((origin == null ? "" : origin) + "/api/v1/health");
      // A tailnet name answers only over Tailscale: without a tailnet address, connect to nothing.
      if (isTailnetName(url.getHost()) && !hasTailscaleAddress(resolver.resolve(url.getHost()))) return false;
      if (System.nanoTime() >= deadline) return false;
      c = (HttpURLConnection) url.openConnection();
      open.set(c);
      c.setConnectTimeout(timeoutMs);
      c.setReadTimeout(timeoutMs);
      c.setRequestMethod("GET");
      if (c.getResponseCode() != 200) return false;
      return readBody(c.getInputStream(), deadline).contains("\"service\":\"voice-inbox\"");
    } catch (Exception e) {
      return false;
    } finally {
      if (c != null) c.disconnect();
    }
  }

  private static boolean isTailnetName(String host) {
    String h = host.toLowerCase(Locale.ROOT);
    if (h.endsWith(".")) h = h.substring(0, h.length() - 1);
    return h.endsWith(".ts.net");
  }

  private static boolean hasTailscaleAddress(InetAddress[] addresses) {
    for (InetAddress a : addresses) if (isTailscaleAddress(a.getAddress())) return true;
    return false;
  }

  /** 100.64.0.0/10 or fd7a:115c:a1e0::/48; an IPv4-mapped IPv6 address counts by its IPv4 part. */
  static boolean isTailscaleAddress(byte[] a) {
    if (a.length == 16) {
      boolean mapped = (a[10] & 0xff) == 0xff && (a[11] & 0xff) == 0xff;
      for (int i = 0; i < 10; i++) mapped &= a[i] == 0;
      if (mapped) return isTailscaleAddress(new byte[] {a[12], a[13], a[14], a[15]});
      return (a[0] & 0xff) == 0xfd && (a[1] & 0xff) == 0x7a && (a[2] & 0xff) == 0x11 && (a[3] & 0xff) == 0x5c
          && (a[4] & 0xff) == 0xa1 && (a[5] & 0xff) == 0xe0;
    }
    return a.length == 4 && (a[0] & 0xff) == 100 && (a[1] & 0xc0) == 64;
  }

  private static String readBody(InputStream in, long deadline) throws IOException {
    ByteArrayOutputStream bos = new ByteArrayOutputStream();
    byte[] buf = new byte[4096];
    try {
      int n;
      while ((n = in.read(buf)) != -1) {
        bos.write(buf, 0, n);
        if (bos.size() > BODY_LIMIT || System.nanoTime() >= deadline) break;
      }
    } finally {
      try {
        in.close();
      } catch (IOException ignored) {
      }
    }
    return new String(bos.toByteArray(), StandardCharsets.UTF_8);
  }
}
