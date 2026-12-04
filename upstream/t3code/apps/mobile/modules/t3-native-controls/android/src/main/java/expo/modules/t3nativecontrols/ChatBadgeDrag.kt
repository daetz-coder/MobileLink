package expo.modules.t3nativecontrols

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.drawable.Drawable
import android.util.TypedValue
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.animation.OvershootInterpolator
import kotlin.math.hypot

/** The window overlay lets the bubble follow a finger beyond the tab bar's clipped bounds. */
internal class ChatBadgeDrag(private val host: View) : Drawable() {
  companion object { val RED = 0xffcc354b.toInt() }
  private val dp = host.resources.displayMetrics.density
  private val radius = 8f * dp
  private val threshold = 56f * dp
  private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val tether = Path()
  private var cx = 0f
  private var cy = 0f
  private var widthPx = 2 * radius
  private var dx = 0f
  private var dy = 0f
  private var label = ""
  private var detached = false
  private var layer: View? = null
  private var animation: ValueAnimator? = null

  fun anchor(x: Float, y: Float, width: Int) {
    cx = x
    cy = y
    widthPx = width.toFloat()
  }

  fun contains(x: Float, y: Float): Boolean =
    kotlin.math.abs(cx - x) <= widthPx / 2 + 8f * dp && kotlin.math.abs(cy - y) <= radius + 8f * dp

  fun start(text: String) {
    reset()
    label = text
    val root = host.rootView
    setBounds(0, 0, root.width, root.height)
    layer = root
    root.overlay.add(this)
  }

  fun move(x: Float, y: Float) {
    dx += x
    dy += y
    val outside = hypot(dx, dy) >= threshold
    if (outside && !detached) host.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
    detached = outside
    invalidateSelf()
  }

  fun release(allowClear: Boolean, onClear: () -> Unit, finished: () -> Unit) {
    if (allowClear && detached) {
      reset()
      finished()
      onClear()
      return
    }
    val x = dx
    val y = dy
    animation = ValueAnimator.ofFloat(1f, 0f).apply {
      duration = 200
      interpolator = OvershootInterpolator(1.15f)
      addUpdateListener {
        val scale = it.animatedValue as Float
        dx = x * scale
        dy = y * scale
        detached = hypot(dx, dy) >= threshold
        invalidateSelf()
      }
      addListener(object : AnimatorListenerAdapter() {
        override fun onAnimationEnd(animation: Animator) { reset(); finished() }
      })
      start()
    }
  }

  fun reset() {
    animation?.removeAllListeners()
    animation?.cancel()
    animation = null
    layer?.overlay?.remove(this)
    layer = null
    dx = 0f
    dy = 0f
    detached = false
  }

  override fun draw(canvas: Canvas) {
    val x = cx + dx
    val y = cy + dy
    val distance = hypot(dx, dy)
    paint.color = RED
    if (!detached && distance > 1f) {
      val r = radius * (0.68f - 0.48f * distance / threshold)
      val nx = -dy / distance
      val ny = dx / distance
      val mx = (cx + x) / 2f
      val my = (cy + y) / 2f
      tether.reset()
      tether.moveTo(cx + nx*r, cy + ny*r)
      tether.quadTo(mx, my, x + nx*radius, y + ny*radius)
      tether.lineTo(x - nx*radius, y - ny*radius)
      tether.quadTo(mx, my, cx - nx*r, cy - ny*r)
      tether.close()
      canvas.drawPath(tether, paint)
      canvas.drawCircle(cx, cy, r, paint)
    }
    canvas.drawRoundRect(x-widthPx/2, y-radius, x+widthPx/2, y+radius, radius, radius, paint)
    paint.color = Color.WHITE
    paint.textSize = minOf(
      TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, 10f, host.resources.displayMetrics),
      radius * 1.4f,
    )
    paint.textAlign = Paint.Align.CENTER
    canvas.drawText(label, x, y-(paint.ascent()+paint.descent())/2f, paint)
  }

  override fun setAlpha(alpha: Int) {}
  override fun setColorFilter(filter: ColorFilter?) {}
  @Deprecated("Deprecated in Android") override fun getOpacity() = PixelFormat.TRANSLUCENT
}
