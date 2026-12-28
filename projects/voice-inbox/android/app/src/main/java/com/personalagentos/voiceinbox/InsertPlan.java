package com.personalagentos.voiceinbox;

/**
 * Pure insertion plan — no Android types, JVM-tested.
 * Decides how to insert text given the target node's capabilities.
 */
public final class InsertPlan {

  private InsertPlan() {}

  public enum Method {
    SET_TEXT,
    PASTE,
    CLIPBOARD_NOTICE
  }

  /** One attempt each; true when the text is in the field. */
  public interface Actions { boolean setText(); boolean paste(); }

  /** Type; when that is refused, paste; else the clipboard. Returns what put the text in. */
  public static Method run(boolean canSetText, boolean canPaste, Actions actions) {
    if (canSetText && actions.setText()) return Method.SET_TEXT;
    if (canPaste && actions.paste()) return Method.PASTE;
    return Method.CLIPBOARD_NOTICE;
  }
}
