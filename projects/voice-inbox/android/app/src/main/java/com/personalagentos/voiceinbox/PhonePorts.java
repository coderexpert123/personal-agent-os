package com.personalagentos.voiceinbox;

import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;

/**
 * Finds the port Wireless debugging listens on by asking the phone's own ports
 * (18 Dec 2026). Nothing leaves the phone, and nothing is opened up: it says the
 * debugging hello, and only Wireless debugging answers it with "STLS" (start the
 * encrypted connection). It hangs up there; the pairing key still decides who
 * gets in.
 */
final class PhonePorts {

  /** Where Android hands out ports, measured on the phone first, then the usual Linux range. */
  static final int[][] RANGES = {{37000, 50000}, {32768, 36999}, {50001, 60999}};
  private static final int HELLO = 0x4e584e43; // "CNXN"
  private static final int SECURE = 0x534c5453; // "STLS"

  private PhonePorts() {}

  static byte[] hello() {
    byte[] name = "host::features=shell_v2\0".getBytes(StandardCharsets.US_ASCII);
    int sum = 0;
    for (byte b : name) sum += b & 0xff;
    return ByteBuffer.allocate(24 + name.length).order(ByteOrder.LITTLE_ENDIAN)
        .putInt(HELLO).putInt(0x01000001).putInt(1 << 20).putInt(name.length).putInt(sum).putInt(~HELLO)
        .put(name).array();
  }

  /** True when Wireless debugging itself answers on this port of the phone. */
  static boolean speaksAdb(int port) {
    if (port <= 0 || port > 65535) return false;
    try (Socket link = new Socket()) {
      link.connect(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 300);
      link.setSoTimeout(700);
      link.getOutputStream().write(hello());
      byte[] head = new byte[4];
      InputStream in = link.getInputStream();
      int got = 0;
      while (got < 4) {
        int n = in.read(head, got, 4 - got);
        if (n < 0) return false;
        got += n;
      }
      return ByteBuffer.wrap(head).order(ByteOrder.LITTLE_ENDIAN).getInt() == SECURE;
    } catch (IOException | RuntimeException e) {
      return false;
    }
  }

  /** The first port that answers as Wireless debugging, or -1. A closed port is refused at once. */
  static int find() {
    for (int[] range : RANGES) {
      int port = find(range[0], range[1]);
      if (port > 0) return port;
    }
    return -1;
  }

  static int find(int first, int last) {
    for (int port = first; port <= last; port++) {
      if (speaksAdb(port)) return port;
    }
    return -1;
  }
}
