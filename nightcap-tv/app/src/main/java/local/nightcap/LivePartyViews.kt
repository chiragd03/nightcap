package local.nightcap

import android.app.Activity
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.SpannableString
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.text.style.StyleSpan
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import coil.load

/**
 * The live player's watch party bits (the approved live-party boards), over the picture: the notes top
 * left, the strip of faces where the row was (only while the controls are up), the Back hint, the code
 * card, the Party panel top right, and the screens that take the whole picture (Tuning in… while
 * joining, Can't play here, Your TV is offline). Looks reused from the film party: its glass, faces and
 * toasts. The player decides what shows when; this only draws it.
 */
class LivePartyViews(private val activity: Activity, private val root: FrameLayout) {
    private val dp = activity.resources.displayMetrics.density
    private val handler = Handler(Looper.getMainLooper())
    private val big by lazy { activity.resources.getFont(R.font.big_shoulders) }

    private fun px(v: Int) = (v * dp).toInt()

    // ---------- Notes (top left) ----------

    private val notes = LinearLayout(activity).apply {
        orientation = LinearLayout.VERTICAL
        elevation = 30 * dp
    }
    private var sticky: View? = null

    /** A note top left, with [who]'s face when it's about someone, fading after [forMs]. */
    fun note(who: Party.Member?, text: String, forMs: Long = 4_000) {
        val row = noteRow(who, text)
        // (At most three at once, the oldest going first; the sticky one stays.)
        val events = (0 until notes.childCount).map { notes.getChildAt(it) }.filter { it !== sticky }
        if (events.size >= 3) notes.removeView(events.first())
        notes.addView(row, LinearLayout.LayoutParams(-2, -2).apply { topMargin = px(8) })
        row.animate().alpha(1f).setDuration(200).withEndAction {
            row.animate().alpha(0f).setStartDelay(forMs).setDuration(400).withEndAction { notes.removeView(row) }.start()
        }.start()
    }

    /** A note that stays until it's taken away ([text] null): "Paused just for you · …". */
    fun sticky(text: String?) {
        sticky?.let { notes.removeView(it) }
        sticky = null
        if (text == null) return
        sticky = noteRow(null, text).also { it.alpha = 1f; notes.addView(it, 0, LinearLayout.LayoutParams(-2, -2).apply { topMargin = px(8) }) }
    }

    /** The notes sit lower while the channel's name is up, so they never cover it. */
    fun notesLow(low: Boolean) {
        notes.animate().translationY(if (low) 100 * dp else 0f).setDuration(200).start()
    }

    private fun noteRow(who: Party.Member?, text: String) = LinearLayout(activity).apply {
        gravity = Gravity.CENTER_VERTICAL
        setBackgroundResource(R.drawable.party_toast)
        setPadding(px(if (who != null) 6 else 15), px(6), px(15), px(6))
        minimumHeight = px(34)
        if (who != null) addView(face(who, 24), LinearLayout.LayoutParams(px(24), px(24)).apply { marginEnd = px(9) })
        addView(plain("", 12.5f, 500).apply {
            maxLines = 2
            this.text = if (who != null && text.startsWith(who.name)) SpannableString(text).apply {
                setSpan(StyleSpan(android.graphics.Typeface.BOLD), 0, who.name.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            } else text
        })
        alpha = 0f
    }

    // ---------- The strip (where the row was) ----------

    private val strip = LinearLayout(activity).apply {
        gravity = Gravity.CENTER_VERTICAL
        setBackgroundResource(R.drawable.party_toast)
        setPadding(px(7), 0, px(17), 0)
        visibility = View.GONE
        alpha = 0f
    }

    /** The strip: up to four faces (the host's first), "+N", and how many are watching. */
    fun strip(st: Party.State?, on: Boolean) {
        if (!on || st == null) {
            strip.animate().cancel()
            strip.animate().alpha(0f).setDuration(300).withEndAction { strip.visibility = View.GONE }.start()
            return
        }
        strip.removeAllViews()
        val people = ordered(st)
        val faces = LinearLayout(activity)
        people.take(4).forEachIndexed { i, m ->
            faces.addView(face(m, 24, ring = true), LinearLayout.LayoutParams(px(24), px(24)).apply { if (i > 0) marginStart = -px(7) })
        }
        if (people.size > 4) faces.addView(plain("+${people.size - 4}", 9.5f, 800).apply {
            gravity = Gravity.CENTER
            background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(0xFF2A3346.toInt()); setStroke(px(2), 0xFF141B2A.toInt()) }
        }, LinearLayout.LayoutParams(px(24), px(24)).apply { marginStart = -px(7) })
        strip.addView(faces)
        strip.addView(plain("${st.members.size} watching", 13f, 600), LinearLayout.LayoutParams(-2, -2).apply { marginStart = px(10) })
        // (Also over a fade out still running, which would leave it hidden.)
        strip.animate().cancel()
        strip.visibility = View.VISIBLE
        strip.animate().alpha(1f).setDuration(220).start()
    }

    // ---------- The Back hint ----------

    private val hint = LinearLayout(activity).apply {
        gravity = Gravity.CENTER_VERTICAL
        setBackgroundResource(R.drawable.party_toast)
        setPadding(px(8), px(7), px(17), px(7))
        visibility = View.GONE
        addView(plain("BACK", 8.5f, 800).apply {
            letterSpacing = 0.06f
            setTextColor(activity.getColor(R.color.ink))
            gravity = Gravity.CENTER
            background = GradientDrawable().apply { cornerRadius = 5 * dp; setColor(0xFFF5F7FA.toInt()) }
            setPadding(px(6), 0, px(6), 0)
        }, LinearLayout.LayoutParams(-2, px(19)))
        addView(plain("Press Back again to leave the party", 13.5f, 600), LinearLayout.LayoutParams(-2, -2).apply { marginStart = px(9) })
    }

    fun hint(on: Boolean) {
        hint.animate().cancel()
        if (on) {
            hint.visibility = View.VISIBLE
            hint.alpha = 0f
            hint.animate().alpha(1f).setDuration(180).start()
        } else hint.visibility = View.GONE
    }

    // ---------- The code card ----------

    private var codeCard: FrameLayout? = null
    val codeShown get() = codeCard?.visibility == View.VISIBLE

    /** The party's code over the playing channel, Hide focused (OK or Back hides it). */
    fun showCode(code: String) {
        codeCard?.let { root.removeView(it) }
        val card = FrameLayout(activity).apply { setBackgroundColor(0x8C05070C.toInt()); elevation = 40 * dp }
        val box = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setBackgroundResource(R.drawable.player_glass)
            setPadding(px(32), px(23), px(32), px(22))
        }
        box.addView(eyebrow("WATCH PARTY"))
        val tiles = LinearLayout(activity).apply { gravity = Gravity.CENTER }
        code.forEachIndexed { i, c ->
            tiles.addView(TextView(activity).apply {
                text = c.toString()
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 50f)
                typeface = big
                fontVariationSettings = "'wght' 800"
                fontFeatureSettings = "tnum"
                includeFontPadding = false
                gravity = Gravity.CENTER
                setTextColor(activity.getColor(R.color.text))
                setBackgroundResource(R.drawable.party_code_tile)
            }, LinearLayout.LayoutParams(px(50), px(68)).apply { if (i > 0) marginStart = px(if (i == 3) 21 else 7) })
        }
        box.addView(tiles, LinearLayout.LayoutParams(-2, -2).apply { topMargin = px(13); bottomMargin = px(12) })
        box.addView(plain("On their TV: Join party, then this code", 13.5f, 500).apply { setTextColor(activity.getColor(R.color.party_soft)) })
        // (The room's relay, in full: exactly as wide as the code row (6 × 50 + 4 × 7 + 21), wrapping rather
        // than cut; a fixed width, so its wrapped height is measured.)
        Party.relayUrl?.let { relay ->
            box.addView(plain("Relay: $relay", 9.5f, 500).apply {
                setTextColor(activity.getColor(R.color.party_soft)); gravity = Gravity.CENTER
                maxLines = Int.MAX_VALUE; ellipsize = null
            }, LinearLayout.LayoutParams(px(349), -2).apply { topMargin = px(4) })
        }
        val hide = pill("Hide") { hideCode() }
        box.addView(hide, LinearLayout.LayoutParams(-2, px(36)).apply { topMargin = px(18) })
        card.addView(box, FrameLayout.LayoutParams(-2, -2, Gravity.CENTER))
        root.addView(card, FrameLayout.LayoutParams(-1, -1))
        codeCard = card
        card.alpha = 0f
        card.animate().alpha(1f).setDuration(200).start()
        hide.requestFocus()
        // (A closing question hands its focus back once it has gone: Hide takes it again.)
        handler.postDelayed({ if (codeCard === card) hide.requestFocus() }, 250)
    }

    /** OK on the code card: it has only Hide, so OK is Hide, wherever the focus is. */
    fun codeKey() = hideCode()

    var onCodeHidden: () -> Unit = {}

    fun hideCode() {
        val c = codeCard ?: return
        codeCard = null
        c.animate().alpha(0f).setDuration(200).withEndAction { root.removeView(c) }.start()
        onCodeHidden()
    }

    // ---------- The Party panel ----------

    private var panel: LinearLayout? = null
    private var panelCount: TextView? = null
    private var panelGrid: LinearLayout? = null
    val panelShown get() = panel != null

    /** The Party panel, top right: the code, how many are watching, everyone in two columns with one word
     *  each, and End party (the host) or Leave party, each OK twice. Back closes it. */
    fun showPanel(st: Party.State, onEnd: () -> Unit) {
        hidePanel()
        val box = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundResource(R.drawable.player_glass)
            setPadding(px(18), px(18), px(18), px(17))
            elevation = 35 * dp
        }
        box.addView(eyebrow("WATCH PARTY  ·  ${st.code.take(3)} ${st.code.drop(3)}").apply { gravity = Gravity.START })
        val count = TextView(activity).apply {
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 33f)
            typeface = big
            fontVariationSettings = "'wght' 300"
            includeFontPadding = false
            setTextColor(activity.getColor(R.color.text))
        }
        box.addView(count, LinearLayout.LayoutParams(-2, -2).apply { topMargin = px(7); bottomMargin = px(13) })
        val grid = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        box.addView(grid)
        box.addView(View(activity).apply { setBackgroundColor(0x14FFFFFF) }, LinearLayout.LayoutParams(-1, px(1)).apply { topMargin = px(13); bottomMargin = px(11) })
        val bottom = LinearLayout(activity).apply { gravity = Gravity.CENTER_VERTICAL }
        val label = if (st.host) "End party" else "Leave party"
        val says = if (st.host) "Ends it for everyone. You keep watching." else "You keep watching on your own."
        val side = plain(says, 10.5f, 500).apply { setTextColor(activity.getColor(R.color.muted)) }
        lateinit var button: TextView
        button = twice(label, side, says, if (st.host) "End the party for everyone?" else "Leave the party?") { onEnd() }
        bottom.addView(button, LinearLayout.LayoutParams(-2, px(31)))
        bottom.addView(side, LinearLayout.LayoutParams(-2, -2).apply { marginStart = px(10) })
        box.addView(bottom)
        root.addView(box, FrameLayout.LayoutParams(px(380), -2, Gravity.TOP or Gravity.END).apply { topMargin = px(24); rightMargin = px(56) })
        panel = box
        panelCount = count
        panelGrid = grid
        refreshPanel(st)
        box.alpha = 0f
        box.animate().alpha(1f).setDuration(180).start()
        button.requestFocus()
    }

    /** The panel's count and people as the party is now (only words and faces: nothing that holds focus). */
    fun refreshPanel(st: Party.State) {
        val grid = panelGrid ?: return
        panelCount?.text = "${st.members.size} WATCHING"
        grid.removeAllViews()
        ordered(st).chunked(2).forEachIndexed { i, pair ->
            val row = LinearLayout(activity)
            pair.forEach { m -> row.addView(person(m, m.id == st.me), LinearLayout.LayoutParams(0, -2, 1f)) }
            if (pair.size == 1) row.addView(View(activity), LinearLayout.LayoutParams(0, 1, 1f))
            grid.addView(row, LinearLayout.LayoutParams(-1, -2).apply { if (i > 0) topMargin = px(9) })
        }
    }

    fun hidePanel() {
        panel?.let { root.removeView(it) }
        panel = null
        panelCount = null
        panelGrid = null
    }

    private fun person(m: Party.Member, you: Boolean): View {
        val (words, tone) = LiveParty.seat(m.host, m.here, m.status)
        val color = when (tone) {
            LiveParty.Tone.OK -> R.color.party_ok
            LiveParty.Tone.WARN -> R.color.lamp
            LiveParty.Tone.BAD -> R.color.party_bad
            LiveParty.Tone.DIM -> R.color.muted
        }
        return LinearLayout(activity).apply {
            gravity = Gravity.CENTER_VERTICAL
            addView(face(m, 28).apply { alpha = if (m.here) 1f else 0.4f }, LinearLayout.LayoutParams(px(28), px(28)))
            addView(LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL
                addView(plain("", 12f, 600).apply {
                    text = if (you) SpannableString("${m.name}  · you").apply {
                        setSpan(ForegroundColorSpan(activity.getColor(R.color.muted)), m.name.length, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    } else m.name
                })
                addView(plain(words, 10.5f, 600).apply { setTextColor(activity.getColor(color)) })
            }, LinearLayout.LayoutParams(-2, -2).apply { marginStart = px(9) })
        }
    }

    // ---------- The whole-picture screens ----------

    private var center: FrameLayout? = null
    private var spinner: android.animation.ObjectAnimator? = null
    val centerShown get() = center != null
    /** Which screen is up ("joining", "cant", "offline"), or null. */
    var centerKind: String? = null
        private set

    /** Joining a friend's party: its channel, "Tuning in…", a turning light, who's watching, Cancel. */
    fun showJoining(hostName: String, t: LiveParty.Title, st: Party.State, onCancel: () -> Unit) {
        val box = centerBox("joining", t)
        box.addView(eyebrow("JOINING ${hostName.uppercase()}'S PARTY"))
        box.addView(heading(t.name))
        box.addView(plain("Tuning in…", 15f, 500).apply { setTextColor(activity.getColor(R.color.party_soft)) },
            LinearLayout.LayoutParams(-2, -2).apply { topMargin = px(4) })
        box.addView(View(activity).apply { setBackgroundResource(R.drawable.live_loader) }.also { v ->
            spinner = android.animation.ObjectAnimator.ofFloat(v, View.ROTATION, 0f, 360f).apply {
                duration = 900
                repeatCount = android.animation.ValueAnimator.INFINITE
                interpolator = android.view.animation.LinearInterpolator()
                start()
            }
        }, LinearLayout.LayoutParams(px(26), px(26)).apply { topMargin = px(18) })
        who(box, st, watching = true)
        val cancel = pill("Cancel") { onCancel() }
        box.addView(cancel, LinearLayout.LayoutParams(-2, px(38)).apply { topMargin = px(24) })
        cancel.requestFocus()
    }

    /** None of the channel's streams play on this TV (the party goes on). */
    fun showCantPlay(hostName: String, t: LiveParty.Title, st: Party.State, onTryAgain: () -> Unit, onLeave: () -> Unit) {
        val box = centerBox("cant", t, dimLogo = true)
        box.addView(eyebrow(if (st.host) "YOUR PARTY" else "${hostName.uppercase()}'S PARTY"))
        box.addView(heading("CAN'T PLAY HERE"))
        box.addView(body("${t.name} won't play on this TV.\n" +
            if (st.host) "You're still in the party." else "You're still in the party. If $hostName changes the source, your TV tries it too."))
        who(box, st, watching = false)
        val row = LinearLayout(activity).apply { gravity = Gravity.CENTER }
        val again = pill("Try again") { onTryAgain() }
        row.addView(again, LinearLayout.LayoutParams(-2, px(38)))
        row.addView(leavePill(st, onLeave), LinearLayout.LayoutParams(-2, px(38)).apply { marginStart = px(12) })
        box.addView(row, LinearLayout.LayoutParams(-2, -2).apply { topMargin = px(24) })
        again.requestFocus()
    }

    /** This TV has no internet: it comes back by itself; Leave party is the one thing to press. */
    fun showOffline(hostName: String, st: Party.State, onLeave: () -> Unit) {
        val box = centerBox("offline", null)
        box.addView(eyebrow(if (st.host) "YOUR PARTY" else "${hostName.uppercase()}'S PARTY"))
        box.addView(heading("YOUR TV IS OFFLINE"))
        box.addView(body("Check the internet. You're still in the party:\nthe channel comes back by itself when the TV is online."))
        box.addView(plain("Trying again…", 12.5f, 600).apply { setTextColor(activity.getColor(R.color.muted)) },
            LinearLayout.LayoutParams(-2, -2).apply { topMargin = px(24) })
        val leave = leavePill(st, onLeave)
        box.addView(leave, LinearLayout.LayoutParams(-2, px(38)).apply { topMargin = px(14) })
        leave.requestFocus()
    }

    /** Takes the whole-picture screen away (not when it's [keep]). */
    fun hideCenter(keep: String? = null) {
        if (center == null || (keep != null && centerKind == keep)) return
        spinner?.cancel()
        spinner = null
        center?.let { c -> c.animate().alpha(0f).setDuration(250).withEndAction { root.removeView(c) }.start() }
        center = null
        centerKind = null
        leaveButton = null
    }

    /** Back on a screen with Leave party: it's pressed (asking first). */
    fun pressLeave() { leaveButton?.let { it.requestFocus(); it.performClick() } }

    private var leaveButton: TextView? = null

    private fun leavePill(st: Party.State, onLeave: () -> Unit): TextView {
        val label = if (st.host) "End party" else "Leave party"
        return twice(label, null, "", "") { onLeave() }.also { leaveButton = it }
    }

    private fun centerBox(kind: String, t: LiveParty.Title?, dimLogo: Boolean = false): LinearLayout {
        center?.let { root.removeView(it) }
        spinner?.cancel()
        val c = FrameLayout(activity).apply {
            setBackgroundColor(activity.getColor(R.color.ink))
            elevation = 45 * dp
            isClickable = true
        }
        // (The channel's own colour, softly, behind the words; none for "offline": it's this TV, not the channel.)
        if (t != null) c.addView(View(activity).also { Live.glow(it, t.hue, 0x40, 420f, 0.5f, 0.45f, cornerDp = 0f) }, FrameLayout.LayoutParams(-1, -1))
        val box = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER_HORIZONTAL }
        if (t != null) box.addView(FrameLayout(activity).apply {
            setBackgroundResource(R.drawable.channel_card_bg)
            alpha = if (dimLogo) 0.55f else 1f
            val tint = View(activity).also { Live.glow(it, t.hue, 0x5C, 80f) }
            addView(tint, FrameLayout.LayoutParams(-1, -1))
            val mono = TextView(activity).apply {
                text = t.mono
                typeface = big
                fontVariationSettings = "'wght' 800"
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 22f)
                setTextColor(activity.getColor(R.color.text))
                visibility = if (t.logo == null) View.VISIBLE else View.GONE
            }
            addView(mono, FrameLayout.LayoutParams(-2, -2, Gravity.CENTER))
            t.logo?.let { url ->
                addView(ImageView(activity).apply {
                    setPadding(px(10), px(10), px(10), px(10))
                    scaleType = ImageView.ScaleType.FIT_CENTER
                    load(url) { listener(onError = { _, _ -> mono.visibility = View.VISIBLE }) }
                }, FrameLayout.LayoutParams(-1, -1))
            }
        }, LinearLayout.LayoutParams(px(60), px(60)).apply { bottomMargin = px(16) })
        c.addView(box, FrameLayout.LayoutParams(px(600), -2, Gravity.CENTER))
        root.addView(c, FrameLayout.LayoutParams(-1, -1))
        c.alpha = 0f
        c.animate().alpha(1f).setDuration(250).start()
        center = c
        centerKind = kind
        return box
    }

    /** The faces of who's watching and a line about them ("Test and 2 others are watching" / "4 watching"). */
    private fun who(box: LinearLayout, st: Party.State, watching: Boolean) {
        val people = ordered(st).filter { it.id != st.me }
        if (people.isEmpty()) return
        val row = LinearLayout(activity).apply { gravity = Gravity.CENTER_VERTICAL }
        val faces = LinearLayout(activity)
        people.take(4).forEachIndexed { i, m ->
            faces.addView(face(m, 24, ring = true), LinearLayout.LayoutParams(px(24), px(24)).apply { if (i > 0) marginStart = -px(7) })
        }
        row.addView(faces)
        val line = if (watching) LiveParty.watchingLine(people.map { it.name }) else "${st.members.size} watching"
        row.addView(plain(line, 12.5f, 500).apply { setTextColor(activity.getColor(R.color.party_soft)) },
            LinearLayout.LayoutParams(-2, -2).apply { marginStart = px(10) })
        box.addView(row, LinearLayout.LayoutParams(-2, -2).apply { topMargin = px(26) })
    }

    // ---------- Building blocks ----------

    /** The host first, then this TV, then the rest as they came. */
    private fun ordered(st: Party.State) = st.members.sortedBy { if (it.host) 0 else if (it.id == st.me) 1 else 2 }

    private fun face(m: Party.Member, size: Int, ring: Boolean = false): View {
        val pic = Avatars.of(m.avatar, m.id)
        return FrameLayout(activity).apply {
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(pic.tint)
                if (ring) setStroke(px(2), 0xFF141B2A.toInt())
            }
            addView(ImageView(activity).apply { setImageResource(pic.image) },
                FrameLayout.LayoutParams((size * 0.66f * dp).toInt(), (size * 0.66f * dp).toInt(), Gravity.CENTER))
        }
    }

    private fun plain(text: String, sp: Float, weight: Int) = TextView(activity).apply {
        this.text = text
        setTextSize(TypedValue.COMPLEX_UNIT_SP, sp)
        fontVariationSettings = "'wght' $weight"
        setTextColor(activity.getColor(R.color.text))
        maxLines = 1
        ellipsize = android.text.TextUtils.TruncateAt.END
    }

    private fun eyebrow(text: String) = plain(text, 9.5f, 700).apply {
        letterSpacing = 0.2f
        setTextColor(activity.getColor(R.color.muted))
        gravity = Gravity.CENTER
    }

    private fun heading(text: String) = TextView(activity).apply {
        this.text = text.uppercase()
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 46f)
        typeface = big
        fontVariationSettings = "'wght' 800"
        includeFontPadding = false
        gravity = Gravity.CENTER
        maxLines = 2
        setTextColor(activity.getColor(R.color.text))
        setPadding(0, px(9), 0, px(10))
    }

    private fun body(text: String) = TextView(activity).apply {
        this.text = text
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
        gravity = Gravity.CENTER
        setLineSpacing(0f, 1.3f)
        setTextColor(activity.getColor(R.color.party_soft))
    }

    /** A glass pill, white when focused. */
    private fun pill(text: String, onPick: () -> Unit) = TextView(activity).apply {
        this.text = text
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
        fontVariationSettings = "'wght' 700"
        setTextColor(activity.getColorStateList(R.color.nav_item_fg))
        gravity = Gravity.CENTER
        setPadding(px(18), 0, px(18), 0)
        setBackgroundResource(R.drawable.pill_bg)
        isFocusable = true
        setOnClickListener { onPick() }
    }

    /** End or Leave: the first OK asks ([asks] beside it, "Press OK again" on it), a second within 4 s does
     *  it; a second straight after the first (a double press, a remote sending twice) isn't one. */
    private fun twice(label: String, side: TextView?, says: String, asks: String, run: () -> Unit): TextView {
        var armedUntil = 0L
        var armedAt = 0L
        lateinit var b: TextView
        b = pill(label) {
            val t = SystemClock.elapsedRealtime()
            if (t > armedUntil) {
                armedUntil = t + 4_000
                armedAt = t
                b.text = "Press OK again"
                side?.text = asks
                handler.postDelayed({ if (SystemClock.elapsedRealtime() >= armedUntil) { b.text = label; side?.text = says } }, 4_000)
                return@pill
            }
            if (t - armedAt < Party.CONFIRM_GAP_MS) return@pill
            armedUntil = 0
            run()
        }
        return b
    }

    init {
        root.addView(notes, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.START).apply { leftMargin = px(48); topMargin = px(26) })
        root.addView(strip, FrameLayout.LayoutParams(-2, px(39), Gravity.BOTTOM or Gravity.END).apply { rightMargin = px(56); bottomMargin = px(64) })
        root.addView(hint, FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply { bottomMargin = px(58) })
    }

    fun release() {
        handler.removeCallbacksAndMessages(null)
        spinner?.cancel()
    }
}
