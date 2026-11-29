package local.nightcap

import android.app.Activity
import android.content.res.ColorStateList
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.Looper
import android.text.SpannableString
import android.text.Spanned
import android.text.style.StyleSpan
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView

/**
 * The player's watch party bits outside the panel: the strip on the title line (faces, how many are
 * watching, what's happening; only in a party) and the toasts top left (your own
 * pace, which stays while it lasts; who joined, left, paused or jumped, each fading after a few seconds).
 */
class PartyOverlay(
    private val activity: Activity,
    private val strip: LinearLayout,
    private val toasts: LinearLayout,
    private val party: () -> PartyPlayer?,
) {
    private val dp = activity.resources.displayMetrics.density
    private val handler = Handler(Looper.getMainLooper())
    private val watcher = { changed() }
    private var badge: View? = null
    private var seen: Map<String, Pair<String, Boolean>>? = null
    private var lastSnap: Party.Snap? = null
    private var running = false

    fun start() {
        if (running) return
        running = true
        Party.watch(watcher)
        refresh()
        handler.post(counting)
    }

    fun stop() {
        running = false
        Party.unwatch(watcher)
        handler.removeCallbacksAndMessages(null)
    }

    /** A party line from the player ("The host paused"): a toast, not the player's own note. */
    fun note(text: String) = toast(null, text)

    private fun changed() {
        events()
        refresh()
    }

    // ---------- The strip ----------

    fun refresh() {
        val p = party()
        val st = Party.state
        strip.removeAllViews()
        if (p == null || !p.inParty || st == null) {
            seen = null
            lastSnap = null
            showBadge(null)
            // (Watching alone: no strip. A party starts from a title's page, not from the player.)
            strip.visibility = View.GONE
            return
        }
        strip.visibility = View.VISIBLE
        strip.setPaddingRelative((7 * dp).toInt(), 0, (16 * dp).toInt(), 0)
        val here = st.members.filter { p.watching(it, st) }
        val faces = LinearLayout(activity)
        here.sortedBy { if (it.host) 0 else if (it.id == st.me) 1 else 2 }.take(4).forEachIndexed { i, m ->
            faces.addView(face(m, 26, ring = true), LinearLayout.LayoutParams((26 * dp).toInt(), (26 * dp).toInt()).apply {
                if (i > 0) marginStart = -(8 * dp).toInt()
            })
        }
        strip.addView(faces)
        strip.addView(label("${here.size} watching", 11.5f, 700), gap(10))
        val behind = p.behindNow()?.takeIf { it >= 1_000 }
        val hostName = st.members.firstOrNull { it.host }?.name ?: "the host"
        val snap = st.snap
        when {
            // (The link to the party is down: what's done here meanwhile reaches the others later.)
            st.link != Party.Link.CONNECTED -> strip.addView(label("Reconnecting to the party…", 11f, 600), gap(10))
            behind != null -> strip.addView(label("●  ${WatchActivity.clock(behind)} behind", 11f, 600).apply {
                setTextColor(activity.getColor(R.color.lamp))
            }, gap(10))
            p.pausedByMe -> strip.addView(label("Paused just for you", 11f, 600), gap(10))
            // (A stall: the host's TV holding everyone while it catches up, not anyone's pause.)
            snap != null && snap.open && !snap.playing -> strip.addView(label(when {
                snap.stall -> if (st.host) "Waiting for your TV…" else "Waiting for $hostName's TV…"
                st.host -> "Paused"
                else -> "Paused by $hostName"
            }, 11f, 600).apply {
                compoundDrawablePadding = (6 * dp).toInt()
                setCompoundDrawablesRelative(activity.getDrawable(R.drawable.ic_party_pause)?.mutate()?.apply {
                    setBounds(0, 0, (12 * dp).toInt(), (12 * dp).toInt())
                    setTintList(activity.getColorStateList(R.color.nav_item_fg))
                }, null, null, null)
            }, gap(10))
        }
        showBadge(if (p.pausedByMe && behind == null) 0L else behind)
    }

    private fun gap(start: Int) = LinearLayout.LayoutParams(-2, -2).apply { marginStart = (start * dp).toInt() }

    private fun label(text: String, sp: Float, weight: Int) = TextView(activity).apply {
        this.text = text
        setTextSize(TypedValue.COMPLEX_UNIT_SP, sp)
        fontVariationSettings = "'wght' $weight"
        setTextColor(activity.getColorStateList(R.color.nav_item_fg))
        isDuplicateParentStateEnabled = true
        maxLines = 1
    }

    /** A person's avatar on its coloured disc; [ring]: edged to stand apart from the faces beside it. */
    private fun face(m: Party.Member, size: Int, ring: Boolean): View {
        val pic = Avatars.of(m.avatar, m.id)
        return FrameLayout(activity).apply {
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(pic.tint)
                if (ring) setStroke((2 * dp).toInt(), ColorStateList(
                    arrayOf(intArrayOf(android.R.attr.state_focused), intArrayOf()),
                    intArrayOf(0xFFF5F7FA.toInt(), 0xFF1A2130.toInt())))
            }
            isDuplicateParentStateEnabled = true
            addView(ImageView(activity).apply { setImageResource(pic.image) },
                FrameLayout.LayoutParams((size * 0.66f * dp).toInt(), (size * 0.66f * dp).toInt(), Gravity.CENTER))
        }
    }

    // ---------- The countdown ----------

    private var card: FrameLayout? = null
    private var cardFaces: LinearLayout? = null
    private var cardReady: TextView? = null
    private var cardNumber: TextView? = null
    private var cardFoot: TextView? = null
    private var lastNumber = 0L
    private val rings = HashMap<String, RingView>()
    private var facesKey: String? = null

    /** Five times a second while in a party: the card over the held first picture ("Getting everyone
     *  ready"), then 3-2-1 to the start, timed on the relay's clock so every TV counts together. */
    private var cardHiding = false
    private val counting = object : Runnable {
        override fun run() {
            drawCountdown()
            if (running) handler.postDelayed(this, 200)
        }
    }

    private fun drawCountdown() {
        val left = party()?.countdown()
        val st = Party.state
        if (left == null || st == null) {
            // (Faded out once, not restarted five times a second: it really goes, and can come back.)
            card?.let { c -> if (c.visibility == View.VISIBLE && !cardHiding) { cardHiding = true; c.animate().alpha(0f).setDuration(250).withEndAction { c.visibility = View.GONE; cardHiding = false }.start() } }
            lastNumber = 0
            return
        }
        val c = card ?: buildCard()
        if (c.visibility != View.VISIBLE || cardHiding) { cardHiding = false; c.animate().cancel(); c.alpha = 0f; c.visibility = View.VISIBLE; c.animate().alpha(1f).setDuration(250).start() }
        val title = party()?.let { Party.state?.snap?.title?.optString("id") }
        // (Those waited for: here, not known to have nothing for it.)
        val waited = st.members.filter { m ->
            m.here && !(m.status?.optString("title") == title && m.status?.optString("copy") in setOf("none", "unknown"))
        }
        val ready = waited.filter { it.status?.optBoolean("ready") == true && it.status?.optString("title") == title }
        val faces = cardFaces!!
        // (Up to six faces, smaller past five, then "+N"; rebuilt only when who's shown changes.)
        val shown = waited.take(6)
        val key = shown.joinToString(",") { it.id } + "|" + waited.size
        if (facesKey != key) {
            facesKey = key
            faces.removeAllViews()
            rings.clear()
            val small = waited.size > 5
            val frame = if (small) 50 else 62
            val disc = if (small) 40 else 50
            shown.forEach { m ->
                val pic = Avatars.of(m.avatar, m.id)
                val ring = RingView(activity)
                rings[m.id] = ring
                faces.addView(FrameLayout(activity).apply {
                    addView(ring, FrameLayout.LayoutParams(-1, -1))
                    addView(View(activity).apply {
                        background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(pic.tint) }
                    }, FrameLayout.LayoutParams((disc * dp).toInt(), (disc * dp).toInt(), Gravity.CENTER))
                    addView(ImageView(activity).apply { setImageResource(pic.image) },
                        FrameLayout.LayoutParams((disc * 0.64f * dp).toInt(), (disc * 0.64f * dp).toInt(), Gravity.CENTER))
                }, LinearLayout.LayoutParams((frame * dp).toInt(), (frame * dp).toInt()).apply { marginStart = (3 * dp).toInt(); marginEnd = (3 * dp).toInt() })
            }
            if (waited.size > shown.size) faces.addView(plain("+${waited.size - shown.size}", 14f, 700).apply {
                setTextColor(activity.getColor(R.color.party_soft))
            }, LinearLayout.LayoutParams(-2, -2).apply { gravity = Gravity.CENTER_VERTICAL; marginStart = (6 * dp).toInt() })
        }
        waited.forEach { m ->
            rings[m.id]?.set(if (m in ready) Ring.OK else Ring.SPIN, if (m in ready) activity.getColor(R.color.party_ok) else 0xE6EEF1F7.toInt())
        }
        if (left == PartyPlayer.WAITING) {
            cardReady!!.text = "${ready.size} of ${waited.size} ready  ·  starting in a moment"
            cardNumber!!.visibility = View.GONE
            // (The host's TV gone before its start: said, not waited on in silence.)
            cardFoot!!.text = when {
                st.host -> "Starts once everyone's ready"
                !st.hostHere -> "${st.members.firstOrNull { it.host }?.name?.takeIf { it.isNotBlank() } ?: "The host"}'s TV is away"
                else -> "Waiting for the host to start"
            }
            lastNumber = 0
        } else {
            // (The seconds left, up to the host's countdown however long it is.)
            val most = ((Party.state?.snap?.countdown ?: Party.inUse.countdownMs) + 999) / 1000
            val n = ((left + 999) / 1000).coerceIn(1, maxOf(1L, most))
            cardReady!!.text = "${ready.size} of ${waited.size} ready"
            cardNumber!!.visibility = View.VISIBLE
            cardFoot!!.text = "Starting for ${waited.size} TV${if (waited.size == 1) "" else "s"}"
            if (n != lastNumber) {
                lastNumber = n
                cardNumber!!.text = n.toString()
                cardNumber!!.scaleX = 1.25f; cardNumber!!.scaleY = 1.25f; cardNumber!!.alpha = 0.3f
                cardNumber!!.animate().scaleX(1f).scaleY(1f).alpha(1f).setDuration(260).start()
                PartySounds.play(activity, R.raw.party_tick)
            }
        }
    }

    private fun buildCard(): FrameLayout {
        val root = activity.findViewById<FrameLayout>(android.R.id.content)
        val c = FrameLayout(activity).apply {
            setBackgroundColor(0x9E05070C.toInt())
            elevation = 40 * dp
            visibility = View.GONE
        }
        val glass = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setBackgroundResource(R.drawable.player_glass)
            setPadding((30 * dp).toInt(), (26 * dp).toInt(), (30 * dp).toInt(), (24 * dp).toInt())
        }
        glass.addView(plain("GETTING EVERYONE READY", 8.5f, 700).apply { letterSpacing = 0.16f; setTextColor(activity.getColor(R.color.lamp)) })
        cardFaces = LinearLayout(activity)
        glass.addView(cardFaces, LinearLayout.LayoutParams(-2, -2).apply { topMargin = (16 * dp).toInt() })
        cardReady = plain("", 12f, 600).apply { setTextColor(activity.getColor(R.color.party_soft)) }
        glass.addView(cardReady, LinearLayout.LayoutParams(-2, -2).apply { topMargin = (14 * dp).toInt() })
        glass.addView(View(activity).apply { setBackgroundColor(0x1AFFFFFF) }, LinearLayout.LayoutParams(-1, (1 * dp).toInt()).apply { topMargin = (16 * dp).toInt() })
        cardNumber = TextView(activity).apply {
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 110f)
            typeface = activity.resources.getFont(R.font.big_shoulders)
            fontVariationSettings = "'wght' 800"
            includeFontPadding = false
            setTextColor(activity.getColor(R.color.text))
            visibility = View.GONE
        }
        glass.addView(cardNumber, LinearLayout.LayoutParams(-2, -2).apply { topMargin = (10 * dp).toInt() })
        cardFoot = plain("", 13f, 600)
        glass.addView(cardFoot, LinearLayout.LayoutParams(-2, -2).apply { topMargin = (14 * dp).toInt() })
        c.addView(glass, FrameLayout.LayoutParams((460 * dp).toInt(), -2, Gravity.CENTER))
        root.addView(c, FrameLayout.LayoutParams(-1, -1))
        card = c
        return c
    }

    // ---------- The toasts ----------

    /** Your own pace (stays at the top while it lasts): how far behind, and that Catch up brings you back. */
    private fun showBadge(behind: Long?) {
        handler.removeCallbacks(tick)
        if (behind == null) {
            badge?.let { toasts.removeView(it) }
            badge = null
            return
        }
        val words = if (behind >= 1_000) "${WatchActivity.clock(behind)} behind" else "Paused"
        val row = badge as? LinearLayout ?: LinearLayout(activity).apply {
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundResource(R.drawable.party_toast)
            setPadding((14 * dp).toInt(), (9 * dp).toInt(), (9 * dp).toInt(), (9 * dp).toInt())
            addView(ImageView(activity).apply {
                setImageResource(R.drawable.ic_party_behind)
                setColorFilter(activity.getColor(R.color.lamp))
            }, LinearLayout.LayoutParams((14 * dp).toInt(), (14 * dp).toInt()))
            addView(plain("Your own pace", 11f, 600), gap(10))
            addView(plain("", 11f, 600).apply { setTextColor(activity.getColor(R.color.lamp)); tag = "behind" }, gap(12))
            addView(plain("Catch up", 10f, 700).apply {
                setBackgroundResource(R.drawable.party_catchup_chip)
                setPadding((10 * dp).toInt(), (4 * dp).toInt(), (10 * dp).toInt(), (4 * dp).toInt())
            }, gap(12))
            toasts.addView(this, 0, LinearLayout.LayoutParams(-2, -2))
            badge = this
        }
        row.findViewWithTag<TextView>("behind").text = words
        // (Its time grows while paused or behind: shown again each second.)
        if (running) handler.postDelayed(tick, 1_000)
    }

    private val tick = Runnable { refresh() }

    private fun plain(text: String, sp: Float, weight: Int) = TextView(activity).apply {
        this.text = text
        setTextSize(TypedValue.COMPLEX_UNIT_SP, sp)
        fontVariationSettings = "'wght' $weight"
        setTextColor(activity.getColor(R.color.text))
        maxLines = 1
    }

    /** A happening, with the person's face when it's about someone; fades after a few seconds. */
    private fun toast(who: Party.Member?, text: String) {
        val row = LinearLayout(activity).apply {
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundResource(R.drawable.party_toast)
            setPadding(((if (who != null) 8 else 14) * dp).toInt(),(7 * dp).toInt(), (14 * dp).toInt(), (7 * dp).toInt())
            if (who != null) addView(face(who, 26, ring = false), LinearLayout.LayoutParams((26 * dp).toInt(), (26 * dp).toInt()).apply { marginEnd = (10 * dp).toInt() })
            addView(plain("", 11f, 500).apply {
                this.text = if (who != null && text.startsWith(who.name)) SpannableString(text).apply {
                    setSpan(StyleSpan(android.graphics.Typeface.BOLD), 0, who.name.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                } else text
            })
            alpha = 0f
        }
        // (At most three at once, the oldest going first; your own pace stays on top.)
        val events = (0 until toasts.childCount).map { toasts.getChildAt(it) }.filter { it !== badge }
        if (events.size >= 3) toasts.removeView(events.first())
        toasts.addView(row, LinearLayout.LayoutParams(-2, -2).apply { topMargin = (8 * dp).toInt() })
        row.animate().alpha(1f).setDuration(200).withEndAction {
            row.animate().alpha(0f).setStartDelay(4_000).setDuration(400).withEndAction { toasts.removeView(row) }.start()
        }.start()
    }

    /** Who joined, left, stepped away or came back; the host's pause, play and jumps (not on the host's own TV). */
    private fun events() {
        val st = Party.state ?: return
        if (party()?.inParty != true) return
        val now = st.members.associate { it.id to (it.name to it.here) }
        val before = seen
        seen = now
        if (before != null) {
            st.members.filter { it.id != st.me }.forEach { m ->
                val was = before[m.id]
                when {
                    was == null -> toast(m, "${m.name} joined")
                    was.second && !m.here -> toast(m, "${m.name} stepped away")
                    !was.second && m.here -> toast(m, "${m.name} is back")
                }
            }
            before.filterKeys { id -> st.members.none { it.id == id } }.forEach { (_, v) -> toast(null, "${v.first} left") }
        }
        val snap = st.snap
        val old = lastSnap
        lastSnap = snap
        if (snap == null || old == null || snap.n == old.n || st.host) return
        if (snap.title.optString("id") != old.title.optString("id") || !snap.open || !old.open) return
        // (The same timeline sent again, with the host's new file: nothing happened to say.)
        if (snap.playing == old.playing && snap.pos == old.pos && snap.at == old.at) return
        val host = st.members.firstOrNull { it.host } ?: return
        when {
            // (The host's TV fell behind and holds everyone: nobody pressed pause.)
            !snap.playing && snap.stall -> toast(host, "Waiting for ${host.name}'s TV…")
            old.playing && !snap.playing -> toast(host, "${host.name} paused")
            // (Playing on after waiting for the host's TV, or the first start (its 3-2-1 says so): no "played".)
            !old.playing && snap.playing -> if (!old.stall && old.started) toast(host, "${host.name} pressed play")
            else -> {
                // (A jump made while playing lands a few seconds ahead of when it was pressed: measured from then.)
                val pressed = if (snap.playing) snap.at - snap.jumpWait else snap.at
                val expected = if (old.playing) old.pos + (pressed - old.at) else old.pos
                if (kotlin.math.abs(snap.pos - expected) > 5_000) toast(host, "${host.name} skipped to ${WatchActivity.clock(snap.pos)}")
            }
        }
    }
}
