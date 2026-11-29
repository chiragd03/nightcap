package local.nightcap

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.ColorMatrix
import android.graphics.ColorMatrixColorFilter
import android.graphics.DashPathEffect
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.LayerDrawable
import android.media.AudioAttributes
import android.media.SoundPool
import android.text.SpannableString
import android.text.Spanned
import android.text.TextUtils
import android.text.style.ForegroundColorSpan
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.animation.LinearInterpolator
import android.view.animation.OvershootInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView

/** How a seat's ring is drawn: its shape says the state even without its colour. */
enum class Ring { PLAIN, SPIN, OK, WARN, BAD, INFO, DASHED, GHOST }

/** What a person's seat shows: the ring, an icon, its colour and words. */
data class SeatLook(val ring: Ring, val icon: Int?, val color: Int, val words: String)

/**
 * The ring around a seat's disc. Checking: an arc going round. A result: the ring closes into its shape
 * (whole for fine, a gap at the top for "may drift", dashed for unknown or away) in its colour.
 */
class RingView(context: Context) : View(context) {
    private val dp = resources.displayMetrics.density
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeCap = Paint.Cap.ROUND }
    private val box = RectF()
    private var ring = Ring.PLAIN
    private var color = 0x4DFFFFFF
    private var angle = 0f
    private var reveal = 1f
    private var breath = 1f
    private var spin: ValueAnimator? = null
    private var grow: ValueAnimator? = null
    private var pulse: ValueAnimator? = null

    fun set(ring: Ring, color: Int) {
        if (ring == this.ring && color == this.color) return
        val wasSpinning = this.ring == Ring.SPIN
        this.ring = ring
        this.color = color
        spin?.cancel(); pulse?.cancel()
        if (ring == Ring.SPIN) spin = ValueAnimator.ofFloat(0f, 360f).apply {
            duration = 1_200; repeatCount = ValueAnimator.INFINITE; interpolator = LinearInterpolator()
            addUpdateListener { angle = it.animatedValue as Float; invalidate() }
            if (isAttachedToWindow) start()
        }
        if (ring == Ring.INFO || ring == Ring.GHOST) pulse = ValueAnimator.ofFloat(0.4f, 0.95f).apply {
            duration = if (ring == Ring.GHOST) 1_200 else 1_000; repeatCount = ValueAnimator.INFINITE; repeatMode = ValueAnimator.REVERSE
            addUpdateListener { breath = it.animatedValue as Float; invalidate() }
            if (isAttachedToWindow) start()
        } else breath = 1f
        // (From checking to a result: the arc sweeps closed into it, once.)
        if (wasSpinning && ring != Ring.SPIN) {
            grow?.cancel()
            grow = ValueAnimator.ofFloat(0.25f, 1f).apply {
                duration = 300
                addUpdateListener { reveal = it.animatedValue as Float; invalidate() }
                // (Stopped early (the seat moved to another row mid-sweep): drawn whole, never left half-open.)
                addListener(object : android.animation.AnimatorListenerAdapter() {
                    override fun onAnimationEnd(animation: android.animation.Animator) { reveal = 1f; invalidate() }
                })
                start()
            }
        } else { grow?.cancel(); reveal = 1f }
        invalidate()
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        spin?.takeIf { !it.isStarted }?.start()
        pulse?.takeIf { !it.isStarted }?.start()
    }

    override fun onDetachedFromWindow() {
        spin?.cancel(); pulse?.cancel(); grow?.cancel()
        super.onDetachedFromWindow()
    }

    override fun onDraw(canvas: Canvas) {
        val stroke = 3 * dp
        paint.strokeWidth = stroke
        box.set(stroke / 2, stroke / 2, width - stroke / 2, height - stroke / 2)
        paint.pathEffect = null
        when (ring) {
            Ring.SPIN -> {
                paint.color = 0x1AFFFFFF
                canvas.drawOval(box, paint)
                paint.color = color
                canvas.drawArc(box, angle - 90f, 90f, false, paint)
            }
            Ring.DASHED, Ring.GHOST -> {
                paint.color = color
                paint.alpha = (Color.alphaOf(color) * breath).toInt()
                paint.pathEffect = DashPathEffect(floatArrayOf(5 * dp, 5 * dp), 0f)
                paint.strokeCap = Paint.Cap.BUTT
                canvas.drawOval(box, paint)
                paint.strokeCap = Paint.Cap.ROUND
            }
            Ring.WARN -> {
                paint.color = color
                // (A gap at the top: it keeps time, maybe a little off.)
                canvas.drawArc(box, -60f, 300f * reveal, false, paint)
            }
            else -> {
                paint.color = color
                paint.alpha = (Color.alphaOf(color) * breath).toInt()
                if (reveal >= 1f) canvas.drawOval(box, paint) else canvas.drawArc(box, -90f, 360f * reveal, false, paint)
            }
        }
    }

    private object Color { fun alphaOf(c: Int) = (c ushr 24) and 0xFF }
}

/** One person in the party room: their avatar on its coloured disc, the ring, the host's crown, their
 *  name and how they stand. Kept for as long as they're in the room and updated in place. */
class SeatView(context: Context) : LinearLayout(context) {
    private val dp = resources.displayMetrics.density
    private val frame = FrameLayout(context)
    private val ringView = RingView(context)
    private val disc = View(context)
    private val avatar = ImageView(context)
    private val crown = ImageView(context).apply { setImageResource(R.drawable.party_crown_badge); visibility = GONE }
    private val plus = ImageView(context).apply { setImageResource(R.drawable.ic_party_plus); visibility = GONE }
    private val name = TextView(context)
    private val status = TextView(context)
    private var small: Boolean? = null
    private var avatarKey: String? = null
    private var away: Boolean? = null

    init {
        orientation = VERTICAL
        gravity = Gravity.CENTER_HORIZONTAL
        frame.addView(ringView)
        frame.addView(disc)
        frame.addView(avatar)
        frame.addView(plus)
        frame.addView(crown)
        addView(frame)
        name.apply {
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            setTextColor(context.getColor(R.color.text))
            fontVariationSettings = "'wght' 600"
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            gravity = Gravity.CENTER
        }
        addView(name, LayoutParams((104 * dp).toInt(), LayoutParams.WRAP_CONTENT).apply { topMargin = (6 * dp).toInt() })
        status.apply {
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            fontVariationSettings = "'wght' 600"
            maxLines = 1
            gravity = Gravity.CENTER
            compoundDrawablePadding = (4 * dp).toInt()
        }
        addView(status, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply { topMargin = (3 * dp).toInt() })
    }

    /** Sizes for one row (up to 5) or two (6 to 10). */
    fun size(small: Boolean) {
        if (this.small == small) return
        this.small = small
        val d = ((if (small) 60 else 80) * dp).toInt()
        val f = d + (14 * dp).toInt()
        frame.layoutParams = LayoutParams(f, f)
        ringView.layoutParams = FrameLayout.LayoutParams(f, f)
        disc.layoutParams = FrameLayout.LayoutParams(d, d, Gravity.CENTER)
        avatar.layoutParams = FrameLayout.LayoutParams((d * 0.64f).toInt(), (d * 0.64f).toInt(), Gravity.CENTER)
        plus.layoutParams = FrameLayout.LayoutParams((d * 0.32f).toInt(), (d * 0.32f).toInt(), Gravity.CENTER)
        val c = ((if (small) 18 else 22) * dp).toInt()
        crown.layoutParams = FrameLayout.LayoutParams(c, c, Gravity.TOP or Gravity.END).apply { setMargins(0, (2 * dp).toInt(), (2 * dp).toInt(), 0) }
        nameWidth(ghostSeat)
    }

    private var ghostSeat = false

    /** A person's name has a fixed width (long names end in "…"); the empty seat's words are shown whole. */
    private fun nameWidth(ghost: Boolean) {
        ghostSeat = ghost
        val w = if (ghost) LayoutParams.WRAP_CONTENT else ((if (small == true) 92 else 104) * dp).toInt()
        val lp = name.layoutParams as LayoutParams
        if (lp.width != w) name.layoutParams = lp.apply { width = w }
    }

    /** A person: [you] marks this TV's own seat. */
    fun person(m: Party.Member, you: Boolean, look: SeatLook) {
        plus.visibility = GONE
        nameWidth(false)
        if (avatarKey != "${m.avatar}|${m.id}") {
            avatarKey = "${m.avatar}|${m.id}"
            val pic = Avatars.of(m.avatar, m.id)
            disc.background = context.getDrawable(R.drawable.profile_disc)!!.mutate().also {
                ((it as LayerDrawable).getDrawable(0) as GradientDrawable).setColor(pic.tint)
            }
            avatar.setImageResource(pic.image)
        }
        if (away != !m.here) {
            away = !m.here
            // (Away: the disc greys and dims; the name stays readable, so nobody disappears.)
            disc.alpha = if (m.here) 1f else 0.35f
            avatar.alpha = if (m.here) 1f else 0.35f
            avatar.colorFilter = if (m.here) null else ColorMatrixColorFilter(ColorMatrix().apply { setSaturation(0f) })
        }
        crown.visibility = if (m.host) VISIBLE else GONE
        name.text = if (you) SpannableString("${m.name} · you").apply {
            setSpan(ForegroundColorSpan(context.getColor(R.color.muted)), m.name.length, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        } else m.name
        show(look)
    }

    /** The empty seat at the end: room for more. */
    fun ghost(free: Int) {
        avatarKey = null
        nameWidth(true)
        disc.background = null
        avatar.setImageDrawable(null)
        crown.visibility = GONE
        plus.visibility = VISIBLE
        name.text = "Room for $free more"
        name.setTextColor(context.getColor(R.color.muted))
        ringView.set(Ring.GHOST, 0x4DFFFFFF)
        status.text = ""
        status.setCompoundDrawablesRelativeWithIntrinsicBounds(null, null, null, null)
    }

    private fun show(look: SeatLook) {
        name.setTextColor(context.getColor(R.color.text))
        ringView.set(look.ring, look.color)
        status.text = look.words
        status.setTextColor(look.color or 0xFF000000.toInt())
        val icon = look.icon?.let { context.getDrawable(it)?.mutate() }?.apply {
            val s = (12 * dp).toInt()
            setBounds(0, 0, s, s)
            setTint(look.color or 0xFF000000.toInt())
        }
        status.setCompoundDrawablesRelative(icon, null, null, null)
    }

    /** Arrives: the avatar grows in with a small overshoot. */
    fun arrive() {
        frame.scaleX = 0.6f; frame.scaleY = 0.6f; frame.alpha = 0f
        frame.animate().scaleX(1f).scaleY(1f).alpha(1f).setDuration(380).setInterpolator(OvershootInterpolator(1.4f)).start()
    }
}

/** The party room's three short sounds, quiet: someone joined, everyone's set, a countdown tick. */
object PartySounds {
    private var pool: SoundPool? = null
    private val ids = HashMap<Int, Int>()

    fun play(context: Context, res: Int) {
        val p = pool ?: SoundPool.Builder().setMaxStreams(2).setAudioAttributes(
            AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANCE_SONIFICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build()).build().also { pool = it }
        val id = ids[res]
        if (id != null) { p.play(id, 0.35f, 0.35f, 1, 0, 1f); return }
        // (Loaded on first use; played once it's in.)
        val loading = p.load(context.applicationContext, res, 1)
        ids[res] = loading
        p.setOnLoadCompleteListener { pl, sample, ok -> if (ok == 0 && sample == loading) pl.play(sample, 0.35f, 0.35f, 1, 0, 1f) }
    }
}
