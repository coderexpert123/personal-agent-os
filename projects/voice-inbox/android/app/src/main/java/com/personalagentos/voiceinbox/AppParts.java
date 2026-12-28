package com.personalagentos.voiceinbox;

import android.content.ComponentName;
import android.content.Context;
import android.content.pm.PackageManager;

import java.io.IOException;

/**
 * Which parts this build carries. The family build (build_app.mjs --family) leaves phone control
 * out of the manifest: phones in India refuse a first install from a link of an app that declares
 * accessibility services or a notification listener (measured 27 Dec 2026).
 */
final class AppParts {

  private static Boolean phoneControl;
  private static Boolean wake;

  private AppParts() {}

  static boolean phoneControl(Context context) {
    if (phoneControl == null) {
      boolean declared;
      try {
        context.getPackageManager().getServiceInfo(
            new ComponentName(context, DictationAccessibilityService.class), PackageManager.MATCH_DISABLED_COMPONENTS);
        declared = true;
      } catch (PackageManager.NameNotFoundException e) {
        declared = false;
      }
      phoneControl = declared;
    }
    return phoneControl;
  }

  /** "Hey buddy": the service is declared and the model is in the app (neither in the family build). */
  static boolean wake(Context context) {
    if (wake == null) {
      boolean there;
      try {
        context.getPackageManager().getServiceInfo(
            new ComponentName(context, WakeService.class), PackageManager.MATCH_DISABLED_COMPONENTS);
        context.getAssets().open("wake/keywords.txt").close();
        there = true;
      } catch (PackageManager.NameNotFoundException | IOException e) {
        there = false;
      }
      wake = there;
    }
    return wake;
  }
}
