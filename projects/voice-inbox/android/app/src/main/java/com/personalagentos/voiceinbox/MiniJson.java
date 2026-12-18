package com.personalagentos.voiceinbox;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Just enough JSON for the on-phone steps (PhoneSteps, PhoneJobRunner): plain
 * maps, lists, strings, doubles, booleans and null. org.json lives only in
 * android.jar, and the plain-JDK test harness has no android.jar.
 */
final class MiniJson {

  private final String s;
  private int at;

  private MiniJson(String s) {
    this.s = s;
  }

  static Object parse(String text) {
    MiniJson p = new MiniJson(text);
    Object value = p.value();
    p.space();
    if (p.at != p.s.length()) throw new IllegalArgumentException("trailing text at " + p.at);
    return value;
  }

  private void space() {
    while (at < s.length() && Character.isWhitespace(s.charAt(at))) at++;
  }

  private Object value() {
    space();
    if (at >= s.length()) throw new IllegalArgumentException("end of text");
    char c = s.charAt(at);
    if (c == '{') {
      at++;
      Map<String, Object> map = new LinkedHashMap<String, Object>();
      space();
      if (peek('}')) return map;
      while (true) {
        space();
        String key = string();
        space();
        expect(':');
        map.put(key, value());
        space();
        if (peek('}')) return map;
        expect(',');
      }
    }
    if (c == '[') {
      at++;
      List<Object> list = new ArrayList<Object>();
      space();
      if (peek(']')) return list;
      while (true) {
        list.add(value());
        space();
        if (peek(']')) return list;
        expect(',');
      }
    }
    if (c == '"') return string();
    if (s.startsWith("true", at)) { at += 4; return Boolean.TRUE; }
    if (s.startsWith("false", at)) { at += 5; return Boolean.FALSE; }
    if (s.startsWith("null", at)) { at += 4; return null; }
    int start = at;
    while (at < s.length() && "+-0123456789.eE".indexOf(s.charAt(at)) >= 0) at++;
    if (start == at) throw new IllegalArgumentException("unexpected " + c + " at " + at);
    return Double.valueOf(s.substring(start, at));
  }

  private boolean peek(char c) {
    if (at < s.length() && s.charAt(at) == c) {
      at++;
      return true;
    }
    return false;
  }

  private void expect(char c) {
    if (!peek(c)) throw new IllegalArgumentException("expected " + c + " at " + at);
  }

  private String string() {
    expect('"');
    StringBuilder b = new StringBuilder();
    while (true) {
      if (at >= s.length()) throw new IllegalArgumentException("open string");
      char c = s.charAt(at++);
      if (c == '"') return b.toString();
      if (c != '\\') {
        b.append(c);
        continue;
      }
      char e = s.charAt(at++);
      switch (e) {
        case 'n': b.append('\n'); break;
        case 't': b.append('\t'); break;
        case 'r': b.append('\r'); break;
        case 'b': b.append('\b'); break;
        case 'f': b.append('\f'); break;
        case 'u': b.append((char) Integer.parseInt(s.substring(at, at + 4), 16)); at += 4; break;
        default: b.append(e);
      }
    }
  }

  static String write(Object value) {
    StringBuilder b = new StringBuilder();
    write(b, value);
    return b.toString();
  }

  @SuppressWarnings("unchecked")
  private static void write(StringBuilder b, Object value) {
    if (value == null) {
      b.append("null");
    } else if (value instanceof String) {
      quote(b, (String) value);
    } else if (value instanceof Boolean) {
      b.append(value.toString());
    } else if (value instanceof Number) {
      double d = ((Number) value).doubleValue();
      if (d == Math.rint(d) && Math.abs(d) < 1e15) b.append((long) d);
      else b.append(d);
    } else if (value instanceof Map) {
      b.append('{');
      boolean first = true;
      for (Map.Entry<String, Object> e : ((Map<String, Object>) value).entrySet()) {
        if (!first) b.append(',');
        first = false;
        quote(b, e.getKey());
        b.append(':');
        write(b, e.getValue());
      }
      b.append('}');
    } else if (value instanceof List) {
      b.append('[');
      boolean first = true;
      for (Object o : (List<Object>) value) {
        if (!first) b.append(',');
        first = false;
        write(b, o);
      }
      b.append(']');
    } else {
      quote(b, value.toString());
    }
  }

  static String quote(String text) {
    StringBuilder b = new StringBuilder();
    quote(b, text);
    return b.toString();
  }

  private static void quote(StringBuilder b, String text) {
    b.append('"');
    for (int i = 0; i < text.length(); i++) {
      char c = text.charAt(i);
      if (c == '"' || c == '\\') b.append('\\').append(c);
      else if (c == '\n') b.append("\\n");
      else if (c == '\r') b.append("\\r");
      else if (c == '\t') b.append("\\t");
      else if (c < ' ') b.append(String.format("\\u%04x", (int) c));
      else b.append(c);
    }
    b.append('"');
  }
}
