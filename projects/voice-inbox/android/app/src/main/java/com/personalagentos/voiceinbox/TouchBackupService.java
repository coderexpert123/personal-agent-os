package com.personalagentos.voiceinbox;

import android.accessibilityservice.AccessibilityService;
import android.content.Intent;
import android.view.accessibility.AccessibilityEvent;

/**
 * The backup touch service: perform-gesture only, off except for the one touch
 * the computer cannot make. BackupTouch marks a touch wanted before enabling
 * it; if it comes up with nothing wanted (for example after a process death
 * mid-touch), it switches itself off at once.
 */
public class TouchBackupService extends AccessibilityService {

  public static volatile TouchBackupService INSTANCE;

  /** True only while BackupTouch is making a touch. */
  static volatile boolean wanted = false;

  @Override
  protected void onServiceConnected() {
    super.onServiceConnected();
    INSTANCE = this;
    if (!wanted) disableSelf();
  }

  @Override
  public void onAccessibilityEvent(AccessibilityEvent event) {
  }

  @Override
  public void onInterrupt() {
  }

  @Override
  public boolean onUnbind(Intent intent) {
    INSTANCE = null;
    return super.onUnbind(intent);
  }

  @Override
  public void onDestroy() {
    INSTANCE = null;
    super.onDestroy();
  }
}
