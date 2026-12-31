package com.personalagentos.voiceinbox;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.accessibilityservice.InputMethod;
import android.os.Build;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.SurroundingText;

/**
 * Types the way a keyboard does (Android 13 and later). Text that is put into a box from outside shows there, but some
 * apps never save it: Google Keep lost the same note five times and crashed twice on Undo (18 Dec 2026).
 *
 * The service may do this only from a job's first typing until that job ends. Its own declaration
 * (res/xml/dictation_accessibility.xml) stays as small as it is.
 */
final class PhoneKeyboard {
  private static final int EDITOR = AccessibilityServiceInfo.FLAG_INPUT_METHOD_EDITOR;
  private static final int LINE_TRIES = 40, SHOWN_TRIES = 12;

  private PhoneKeyboard() {}

  /**
   * all: instead of what is in the box, else at the cursor. field: the box with the cursor, or null when the page does
   * not show it. False when it did not arrive, so that the caller puts it in from outside; also once a pause began, which
   * the caller looks for itself before that. calm: PhoneControlReceiver.pauses() when the caller's job began.
   */
  static boolean type(DictationAccessibilityService service, String app, AccessibilityNodeInfo field, String text, boolean all, int calm) {
    if (Build.VERSION.SDK_INT < 33) return false;
    allow(service, true);
    InputMethod.AccessibilityInputConnection line = null;
    for (int i = 0; i < LINE_TRIES && line == null; i++) {
      if (i > 0) SystemClock.sleep(25);
      line = lineTo(service, app, field);
    }
    if (line == null) return false;
    String was = textOf(field);
    if (calm != PhoneControlReceiver.pauses()) return false;
    if (all) line.performContextMenuAction(android.R.id.selectAll);
    if (calm != PhoneControlReceiver.pauses()) return false;
    line.commitText(text, 1, null);
    if (field == null) return true;
    for (int i = 0; i < SHOWN_TRIES; i++) {
      SystemClock.sleep(50);
      // Gone: the app made new boxes out of it, as a list does with several lines.
      if (!field.refresh()) return true;
      String is = textOf(field);
      if (!is.equals(was) || PhoneSteps.holds(is, text)) return true;
    }
    return false;
  }

  /** The job is over: the service is no keyboard any more. */
  static void end(DictationAccessibilityService service) {
    if (Build.VERSION.SDK_INT >= 33) allow(service, false);
  }

  private static void allow(DictationAccessibilityService service, boolean on) {
    AccessibilityServiceInfo info = service.getServiceInfo();
    if (info == null || ((info.flags & EDITOR) != 0) == on) return;
    info.flags ^= EDITOR;
    service.setServiceInfo(info);
  }

  /** The line into the box that has the cursor, once it is that box and not the one before; null until then. */
  private static InputMethod.AccessibilityInputConnection lineTo(DictationAccessibilityService service, String app, AccessibilityNodeInfo field) {
    InputMethod keys = service.getInputMethod();
    if (keys == null || !keys.getCurrentInputStarted()) return null;
    EditorInfo box = keys.getCurrentInputEditorInfo();
    InputMethod.AccessibilityInputConnection line = keys.getCurrentInputConnection();
    if (box == null || line == null || !app.equals(box.packageName)) return null;
    // A tap can move the cursor into a password box while the job still holds the box it tapped: nothing is typed there
    // (emulator, 31 Dec 2026: both boxes got the text). The caller then sets the text of its own box from outside.
    if (secret(box.inputType) && (field == null || !field.isPassword())) return null;
    if (field == null) return line;
    SurroundingText near = line.getSurroundingText(2000, 2000, 0);
    if (near == null) return line;
    String has = textOf(field).trim(), got = String.valueOf(near.getText()).trim();
    return has.equals(got) || (!got.isEmpty() && has.contains(got)) ? line : null;
  }

  private static boolean secret(int inputType) {
    int kind = inputType & FieldFocusPolicy.TYPE_MASK_CLASS, variation = inputType & FieldFocusPolicy.TYPE_MASK_VARIATION;
    return kind == FieldFocusPolicy.TYPE_CLASS_TEXT ? !FieldFocusPolicy.shouldOfferDictation(inputType)
        : kind == FieldFocusPolicy.TYPE_CLASS_NUMBER && variation == FieldFocusPolicy.TYPE_NUMBER_VARIATION_PASSWORD;
  }

  private static String textOf(AccessibilityNodeInfo field) {
    if (field == null) return "";
    return DictationTextCleaner.fieldText(field.getText() == null ? null : field.getText().toString(),
        field.getHintText() == null ? null : field.getHintText().toString(), field.isShowingHintText());
  }
}
