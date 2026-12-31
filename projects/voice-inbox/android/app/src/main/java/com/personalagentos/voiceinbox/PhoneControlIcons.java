package com.personalagentos.voiceinbox;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.view.Gravity;
import android.view.View;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

/** The Pause, Go on and Stop signs, and the row that stands while paused: the banner and live mode share them. */
final class PhoneControlIcons {

  private static final int PAUSED_GROUND = 0xFF37475C;

  private PhoneControlIcons() {}

  static ImageButton button(Context host, int icon, int name, View.OnClickListener tap) {
    float d = host.getResources().getDisplayMetrics().density;
    ImageButton button = new ImageButton(host);
    button.setImageResource(icon);
    button.setScaleType(ImageView.ScaleType.FIT_CENTER);
    button.setBackground(new RippleDrawable(ColorStateList.valueOf(0x40FFFFFF), null, null));
    int pad = Math.round(12 * d);
    button.setPadding(pad, pad, pad, pad);
    button.setContentDescription(host.getString(name));
    button.setTooltipText(host.getString(name));
    button.setOnClickListener(tap);
    button.setLayoutParams(new LinearLayout.LayoutParams(Math.round(48 * d), Math.round(48 * d)));
    return button;
  }

  /** "Paused", then first and stop. Sets the colour and corners of ground. */
  static View pill(Context host, GradientDrawable ground, View first, View stop) {
    float d = host.getResources().getDisplayMetrics().density;
    ground.setColor(PAUSED_GROUND);
    ground.setCornerRadius(27 * d);
    LinearLayout row = new LinearLayout(host);
    row.setOrientation(LinearLayout.HORIZONTAL);
    row.setGravity(Gravity.CENTER_VERTICAL);
    row.setPadding(Math.round(16 * d), Math.round(3 * d), Math.round(6 * d), Math.round(3 * d));
    row.setBackground(ground);
    TextView word = new TextView(host);
    word.setText(R.string.phone_control_paused);
    word.setTextColor(Color.WHITE);
    word.setTextSize(15);
    word.setTypeface(null, Typeface.BOLD);
    word.setPadding(0, 0, Math.round(8 * d), 0);
    row.addView(word);
    row.addView(first);
    row.addView(stop);
    return row;
  }
}
