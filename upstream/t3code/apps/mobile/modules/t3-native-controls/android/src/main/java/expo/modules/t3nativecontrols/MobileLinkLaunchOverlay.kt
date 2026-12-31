package expo.modules.t3nativecontrols

import android.animation.ValueAnimator
import android.app.Activity
import android.app.UiModeManager
import android.content.Context
import android.content.res.Configuration
import android.graphics.Canvas
import android.graphics.Typeface
import android.widget.TextView
import android.text.SpannableString
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.util.TypedValue
import android.graphics.Paint
import android.os.Build
import android.provider.Settings
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.animation.LinearInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import androidx.annotation.ColorRes
import androidx.annotation.DrawableRes
import java.util.Locale
import androidx.core.view.WindowCompat

/** Covers the first app frame while React starts, using the system splash's logo and colors. */
object MobileLinkLaunchOverlay {
  private const val TAG = "mobilelink-launch-overlay"

  private const val PROGRESS_TAG = "mobilelink-launch-progress"

  fun setThemeMode(context: Context, mode: String) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      val nightMode = when (mode) {
        "dark" -> UiModeManager.MODE_NIGHT_YES
        "light" -> UiModeManager.MODE_NIGHT_NO
        else -> UiModeManager.MODE_NIGHT_AUTO
      }
      context.getSystemService(UiModeManager::class.java)?.setApplicationNightMode(nightMode)
    } else {
      context.getSharedPreferences(TAG, Context.MODE_PRIVATE).edit().putString("mode", mode).apply()
    }
  }

  private fun launchContext(activity: Activity): Context {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) return activity
    val mode = activity.getSharedPreferences(TAG, Context.MODE_PRIVATE).getString("mode", null)
    val night = when (mode) {
      "dark" -> Configuration.UI_MODE_NIGHT_YES
      "light" -> Configuration.UI_MODE_NIGHT_NO
      else -> return activity
    }
    val config = Configuration(activity.resources.configuration)
    config.uiMode = (config.uiMode and Configuration.UI_MODE_NIGHT_MASK.inv()) or night
    return activity.createConfigurationContext(config)
  }

  fun show(activity: Activity, @DrawableRes logo: Int, @ColorRes background: Int) {
    val window = activity.window
    val decor = window.decorView as ViewGroup
    val launch = launchContext(activity)
    val dark = launch.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK ==
      Configuration.UI_MODE_NIGHT_YES
    WindowCompat.getInsetsController(window, decor).apply {
      isAppearanceLightStatusBars = !dark
      isAppearanceLightNavigationBars = !dark
    }
    val overlay = FrameLayout(activity).apply {
      tag = TAG
      setBackgroundColor(launch.getColor(background))
      isClickable = true
      importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
    }
    val logoSize = activity.dp(288)
    overlay.addView(
      ImageView(activity).apply {
        setImageDrawable(launch.getDrawable(logo))
        scaleType = ImageView.ScaleType.FIT_CENTER
      },
      FrameLayout.LayoutParams(logoSize, logoSize, Gravity.CENTER),
    )
    overlay.addView(
      TextView(activity).apply {
        text = "MobileLink"
        typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        setTextSize(TypedValue.COMPLEX_UNIT_DIP, 23f)
        letterSpacing = -0.03f
        includeFontPadding = false
        setTextColor(if (dark) android.graphics.Color.WHITE else 0xff191919.toInt())
        gravity = Gravity.CENTER
        translationY = activity.dp(62).toFloat()
      },
      FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER),
    )
    val caption = TextView(activity).apply {
      gravity = Gravity.CENTER
      includeFontPadding = false
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
      setTextColor(if (dark) 0xffa5adba.toInt() else 0xff626262.toInt())
      translationY = activity.dp(110).toFloat()
    }
    overlay.addView(caption, FrameLayout.LayoutParams(
      ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER,
    ))
    // GT persists the last active app catalog before the next native cold start.
    val savedLocale = activity.getSharedPreferences("gt_store", Context.MODE_PRIVATE)
      .getString("generaltranslation.locale", null)
    val locale = if (savedLocale == "zh") Locale.SIMPLIFIED_CHINESE else Locale.ENGLISH
    val launchConfig = Configuration(activity.resources.configuration).apply { setLocale(locale) }
    overlay.addView(
      LaunchProgress(activity.createConfigurationContext(launchConfig), dark, caption).apply {
        tag = PROGRESS_TAG
        translationY = activity.dp(88).toFloat()
      },
      FrameLayout.LayoutParams(activity.dp(102), activity.dp(2), Gravity.CENTER),
    )
    val fill = ViewGroup.LayoutParams.MATCH_PARENT
    decor.addView(overlay, ViewGroup.LayoutParams(fill, fill))
  }

  fun showWorkspaceLoading(activity: Activity) {
    activity.window.decorView.findViewWithTag<LaunchProgress>(PROGRESS_TAG)
      ?.setMessage(R.string.mobilelink_loading_workspace)
  }

  fun hide(activity: Activity, animated: Boolean) {
    val decor = activity.window.decorView as ViewGroup
    val overlay = decor.findViewWithTag<View>(TAG) ?: return
    if (animated) {
      overlay.animate().alpha(0f).setDuration(160).withEndAction { decor.removeView(overlay) }
        .start()
    } else {
      decor.removeView(overlay)
    }
  }

  private fun Context.dp(value: Int) = (value * resources.displayMetrics.density + 0.5f).toInt()

  private class LaunchProgress(context: Context, dark: Boolean, private val caption: TextView) : View(context) {
    private val track = if (dark) 0xff343a44.toInt() else 0xffe2e2e2.toInt()
    private val accent = if (dark) 0xff91b7f7.toInt() else 0xff575757.toInt()
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private var position = 0.5f
    private val motionEnabled = Settings.Global.getFloat(
      context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f,
    ) > 0f
    private var message = context.getString(R.string.mobilelink_initializing)
    private var visibleDots = -1

    init { updateDots(if (motionEnabled) 1 else 3) }

    fun setMessage(resource: Int) {
      message = context.getString(resource)
      val dots = visibleDots
      visibleDots = -1
      updateDots(dots)
    }

    private fun updateDots(count: Int) {
      if (count == visibleDots) return
      visibleDots = count
      // Reserve the width of all three dots so the words stay centered during the animation.
      caption.text = SpannableString("$message...").apply {
        if (count < 3) setSpan(ForegroundColorSpan(android.graphics.Color.TRANSPARENT),
          message.length + count, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
      }
    }

    private val animator = ValueAnimator.ofFloat(0f, 1f).apply {
      duration = 760
      repeatCount = ValueAnimator.INFINITE
      repeatMode = ValueAnimator.REVERSE
      interpolator = LinearInterpolator()
      addUpdateListener {
        position = it.animatedFraction
        updateDots(1 + ((it.currentPlayTime / 280L) % 3).toInt())
        invalidate()
      }
    }

    override fun onVisibilityAggregated(isVisible: Boolean) {
      super.onVisibilityAggregated(isVisible)
      if (isVisible && motionEnabled) {
        if (!animator.isStarted) animator.start()
      } else {
        animator.cancel()
      }
    }

    override fun onDetachedFromWindow() {
      animator.cancel()
      super.onDetachedFromWindow()
    }

    override fun onDraw(canvas: Canvas) {
      val radius = height / 2f
      val segment = width * 0.32f
      val start = (width - segment) * position
      paint.color = track
      canvas.drawRoundRect(0f, 0f, width.toFloat(), height.toFloat(), radius, radius, paint)
      paint.color = accent
      canvas.drawRoundRect(start, 0f, start + segment, height.toFloat(), radius, radius, paint)
    }
  }
}
