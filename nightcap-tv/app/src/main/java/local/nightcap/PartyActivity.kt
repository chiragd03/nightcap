package local.nightcap

import android.content.Context
import android.content.Intent
import android.graphics.Typeface
import android.os.Bundle
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.GridLayout
import android.widget.ImageView
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.LayerDrawable
import coil.load
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONObject

/**
 * The watch party's own screen (the approved design: the aura, the code on glass, white-pill focus).
 * Two views: joining with a 6-digit code, and the party room: the code, the title picked, who's here
 * and how their copy stands, and Start (the host) or Leave. When the host starts a title, every TV
 * here opens it in the player, in party mode; back from the player is back here.
 */
class PartyActivity : TvActivity() {
    private lateinit var root: FrameLayout
    private lateinit var joinView: FrameLayout
    private lateinit var roomView: FrameLayout
    private val digits = StringBuilder()
    private val boxes = ArrayList<TextView>()
    private lateinit var joinNote: TextView
    private var joining = false
    /** The code shown didn't work: a digit typed now starts a new one. */
    private var failedCode = false
    /** The title this TV last opened in the player for the party (so it's opened once per start). */
    private var openedFor: String? = null
    private var resumed = false
    private var openedAt = 0L
    private var hadStart = false
    private val watcher = { if (awaitingWelcome) afterJoin() else render() }
    /** Joined, and waiting for the room's welcome to know what it's on: a live channel's party opens in
     *  the live player, never this room. */
    private var awaitingWelcome = false
    private lateinit var aura: AuraView
    private lateinit var backdrop: ImageView
    private var backdropUrl: String? = null

    /** This TV's check of its sources for the party's title: what it was for, its server's answer (null
     *  while it's looking; [failed] when the server couldn't be asked), the copies it told the room, and
     *  how many sources it has. */
    private class Check(val key: String, var json: JSONObject? = null, val failed: Boolean = false,
                        var copies: org.json.JSONArray? = null, var sources: Int = 0,
                        /** This TV's files in full, with what it keeps to itself (for the host's pick). */
                        var files: List<Pair<PartyMatch.FileInfo, PartyMatch.Local>> = emptyList()) {
        var againFailed = 0
        /** How many of this home's add-ons are still answering (their files come as they do: see keepGathering). */
        val pending get() = json?.optInt("pending") ?: 0
        /** Nothing in the answer the party could play. */
        val empty get() = json != null && PartyCheck.candidates(json!!).none { it.usable }
        /** Its file for the party's version (null: looking, or no version yet), and the version it's for. */
        var found: PartyCheck.Found? = null
        var foundFor: String? = null
    }
    private var check: Check? = null
    private var checkGen = 0
    /** (The host) the party's version as last picked here, for the title it's for; and the room's
     *  language (null: the one most homes have). */
    private var version: PartyMatch.Version? = null
    private var decided: Pair<String, JSONObject>? = null
    private var decidedAt = 0L
    /** The title [version] was worked out for, and whether "Use my copy instead" would change it. */
    private var versionFor: String? = null
    private var ownDiffers = false
    /** (The host) Start pressed for this title: its command may still be on its way; no new version. */
    private var startingFor: String? = null


    private val big by lazy { resources.getFont(R.font.big_shoulders) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        root = FrameLayout(this).apply { setBackgroundColor(getColor(R.color.ink)) }
        aura = AuraView(this, null)
        root.addView(aura, FrameLayout.LayoutParams(-1, -1))
        // The film's own picture behind the room, darkened at the left and bottom for the words.
        backdrop = ImageView(this).apply { scaleType = ImageView.ScaleType.CENTER_CROP; alpha = 0f }
        root.addView(backdrop, FrameLayout.LayoutParams(-1, -1))
        root.addView(View(this).apply { setBackgroundResource(R.drawable.scrim_left) }, FrameLayout.LayoutParams(-1, -1))
        // (A dark floor under the seats, so people never sit on the busiest part of the picture.)
        root.addView(View(this).apply {
            background = GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, intArrayOf(0x00090D16, 0xDB090D16.toInt(), 0xF2090D16.toInt()))
        }, FrameLayout.LayoutParams(-1, (resources.displayMetrics.heightPixels * 0.64f).toInt(), Gravity.BOTTOM))
        joinView = buildJoin()
        roomView = buildRoom()
        root.addView(joinView, FrameLayout.LayoutParams(-1, -1).apply { setMargins(dp(48), dp(30), dp(48), dp(30)) })
        root.addView(roomView, FrameLayout.LayoutParams(-1, -1).apply { setMargins(dp(48), dp(30), dp(48), dp(30)) })
        // The picture drifts, very slowly.
        drift = android.animation.ObjectAnimator.ofPropertyValuesHolder(backdrop,
            android.animation.PropertyValuesHolder.ofFloat(View.SCALE_X, 1f, 1.05f),
            android.animation.PropertyValuesHolder.ofFloat(View.SCALE_Y, 1f, 1.05f)).apply {
            duration = 40_000; repeatMode = android.animation.ValueAnimator.REVERSE; repeatCount = android.animation.ValueAnimator.INFINITE
        }
        setContentView(root)
        // (A popup over the room: the buttons may change under it, but focus stays in the popup; once it
        // closes, focus goes to the button meant for it.)
        root.viewTreeObserver.addOnGlobalFocusChangeListener { _, now ->
            (now?.tag as? String)?.takeIf { now.parent === buttons }?.let { lastButton = it }
            val want = focusAfterPopup ?: return@addOnGlobalFocusChangeListener
            if (Sheet.open) return@addOnGlobalFocusChangeListener
            focusAfterPopup = null
            if (now?.parent !== buttons || now.tag != want) buttons.findViewWithTag<View>(want)?.requestFocus()
        }
        // (Opened to join, but already in a party: its room.)
        if (intent.getStringExtra(EXTRA_MODE) == "join" && Party.state?.ended == null && Party.state != null) showRoom() else
            if (intent.getStringExtra(EXTRA_MODE) == "join") showJoin() else showRoom()
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        // (Back from the player: a Start taken back before it came round must not stop the version picking.)
        startingFor = null
        Party.watch(watcher)
        drift?.let { if (it.isPaused) it.resume() else if (!it.isStarted) it.start() }
        pulses { if (it.isPaused) it.resume() }
        // (The room's welcome came while this was hidden: on with the join now.)
        if (awaitingWelcome) afterJoin() else render()
    }

    override fun onPause() {
        super.onPause()
        resumed = false
        Party.unwatch(watcher)
        drift?.pause()
        // (The tally's pulses rest too while the room is hidden, under the film say.)
        pulses { it.pause() }
        handler.removeCallbacks(tick)
    }

    private fun pulses(each: (android.animation.Animator) -> Unit) =
        (0 until tallyBar.childCount).forEach { i -> (tallyBar.getChildAt(i).tag as? android.animation.Animator)?.let(each) }

    override fun onDestroy() {
        super.onDestroy()
        // (Left while joining: that join is for nobody; the TV never joins without its screen.)
        if (joining) Party.cancelJoin()
        handler.removeCallbacksAndMessages(null)
    }

    override fun finish() {
        // (Left while joining (Back): called off now, not when the screen is gone, which can be seconds later.)
        if (joining) Party.cancelJoin()
        // (Back while the room was still letting this TV in: it doesn't stay in a party it never saw.)
        if (awaitingWelcome) { awaitingWelcome = false; Party.leave() }
        super.finish()
    }

    private val handler = android.os.Handler(android.os.Looper.getMainLooper())
    /** End or Leave pressed once: a second press within a few seconds does it (not one straight after). */
    private var confirmUntil = 0L
    private var confirmAt = 0L
    /** The button to focus once a popup over the room has closed (the buttons changed under it). */
    private var focusAfterPopup: String? = null
    /** The room's button that last held focus (so a change under a popup keeps the viewer's place). */
    private var lastButton: String? = null
    /** The buttons are being rebuilt: their focus moves then are not the viewer's. */
    private var rebuilding = false
    // ---------- Joining ----------

    private fun showJoin() {
        joinView.visibility = View.VISIBLE
        roomView.visibility = View.GONE
        aura.glowTo(getColor(R.color.lamp))
        digits.clear()
        drawBoxes()
        joinView.findViewWithTag<View>("key1")?.requestFocus()
    }

    /** The code screen, laid out as the room is: the heading top left, the code on glass top right,
     *  the keys where the room's buttons are. */
    private fun buildJoin(): FrameLayout {
        val join = FrameLayout(this)
        val column = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        join.addView(column, FrameLayout.LayoutParams(-1, -1))
        // WATCH PARTY · JOIN, in the lamp's light.
        column.addView(LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            addView(View(context).apply { setBackgroundResource(R.drawable.chip_lamp) }, LinearLayout.LayoutParams(dp(6), dp(6)))
            addView(eyebrow("WATCH PARTY  ·  JOIN").apply { setTextColor(getColor(R.color.lamp)); setPadding(dp(8), 0, 0, 0) })
        })
        column.addView(text("JOIN A PARTY", 40f, big, R.color.text).apply {
            fontVariationSettings = "'wght' 800"
            setPadding(0, dp(10), 0, 0)
            setShadowLayer(dp(10).toFloat(), 0f, 0f, 0x99000000.toInt())
        })
        column.addView(text("Ask the host for their 6-digit code.", 12f, null, R.color.party_soft).apply {
            fontVariationSettings = "'wght' 500"; setPadding(0, dp(4), 0, 0)
        })
        column.addView(View(this), LinearLayout.LayoutParams(1, 0, 1f))
        // The keys, bottom left; the number keys' word beside the last row.
        val keys = LinearLayout(this).apply { gravity = Gravity.BOTTOM }
        val pad = GridLayout(this).apply { columnCount = 3 }
        listOf("1", "2", "3", "4", "5", "6", "7", "8", "9", "Delete", "0", "Join").forEach { k ->
            pad.addView(pill(k, if (k.length == 1) 13f else 11f).apply {
                tag = "key$k"
                setOnClickListener { press(k) }
            }, GridLayout.LayoutParams().apply { width = dp(78); height = dp(36); setMargins(0, dp(8), dp(10), 0) })
        }
        keys.addView(pad)
        keys.addView(text("The remote's number keys work too", 10.5f, null, R.color.party_soft).apply {
            fontVariationSettings = "'wght' 500"; setPadding(dp(6), 0, 0, dp(10))
        })
        column.addView(keys)
        // The code, top right, in six tiles on glass.
        join.addView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundResource(R.drawable.party_glass)
            setPadding(dp(20), dp(14), dp(20), dp(14))
            addView(eyebrow("PARTY CODE").apply { setTextColor(getColor(R.color.party_soft)) })
            val row = LinearLayout(context).apply { setPadding(0, dp(10), 0, dp(10)) }
            repeat(6) { i ->
                if (i == 3) row.addView(View(context), LinearLayout.LayoutParams(dp(10), 1))
                val t = text("", 36f, big, R.color.text).apply {
                    fontVariationSettings = "'wght' 800"
                    fontFeatureSettings = "tnum"
                    gravity = Gravity.CENTER
                    setBackgroundResource(R.drawable.party_code_tile)
                }
                boxes += t
                row.addView(t, LinearLayout.LayoutParams(dp(44), dp(58)).apply { if (i > 0 && i != 3) leftMargin = dp(6) })
            }
            addView(row)
            joinNote = text(JOIN_HINT, 10.5f, null, R.color.party_soft).apply { fontVariationSettings = "'wght' 500"; maxWidth = dp(290) }
            addView(joinNote)
        }, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.END))
        return join
    }

    private fun press(key: String) {
        if (joining || awaitingWelcome) return
        // (After a code that didn't work, a digit starts a new code: typed again straight away on the remote.)
        if (failedCode && key.length == 1) digits.clear()
        failedCode = false
        val before = digits.length
        when (key) {
            "Delete" -> if (digits.isNotEmpty()) digits.setLength(digits.length - 1)
            // (Fewer than six: said, not nothing.)
            "Join" -> return if (digits.length < 6) { joinNote.text = "Enter all 6 digits."; Unit } else tryJoin()
            else -> if (digits.length < 6) digits.append(key)
        }
        // (A new try: the last one's words go.)
        joinNote.text = JOIN_HINT
        drawBoxes()
        // (The sixth digit joins; a key on a full code does nothing until one is deleted, or Join.)
        if (digits.length == 6 && before == 5) tryJoin()
    }

    private fun drawBoxes() {
        boxes.forEachIndexed { i, b ->
            b.text = digits.getOrNull(i)?.toString() ?: ""
            // (The next digit's tile, in the lamp's light: where the number goes.)
            b.setBackgroundResource(if (i == digits.length) R.drawable.party_code_tile_next else R.drawable.party_code_tile)
        }
    }

    private fun tryJoin() {
        if (digits.length < 6 || joining) return
        joining = true
        joinNote.text = "Joining…  (Back to cancel)"
        Party.join(digits.toString()) { result ->
            joining = false
            if (isFinishing) return@join
            result.onSuccess { afterJoin() }.onFailure { e ->
                // (The digits stay, with Delete ready: one wrong digit is fixed, not all six typed again. Or a
                // digit typed starts a new code.)
                failedCode = true
                drawBoxes()
                joinView.findViewWithTag<View>("keyDelete")?.requestFocus()
                joinNote.text = when ((e as? Party.PartyError)?.problem) {
                    Party.Problem.NOT_FOUND -> "No party with that code. Check the six digits with the host, or add the host's party relay in Nightcap on the web."
                    Party.Problem.BUSY -> "Watch parties are busy. Try again in a minute."
                    Party.Problem.WRONG_CODES -> "Too many wrong codes. Wait a minute, then try again."
                    Party.Problem.SERVER -> "Can't look up party codes right now. Try again in a minute."
                    Party.Problem.NO_PARTIES -> "Watch parties aren't set up on this Nightcap server."
                    Party.Problem.CANCELLED -> JOIN_HINT
                    Party.Problem.UNREACHABLE -> "Can't reach the party relay. Make sure it's running, then try again."
                    else -> "You're offline. Check your internet, then try again."
                }
            }
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (joinView.visibility == View.VISIBLE && event.action == KeyEvent.ACTION_DOWN) {
            val code = event.keyCode
            if (joining || awaitingWelcome) return super.dispatchKeyEvent(event)
            if (code in KeyEvent.KEYCODE_0..KeyEvent.KEYCODE_9) return true.also { press((code - KeyEvent.KEYCODE_0).toString()) }
            if (code in KeyEvent.KEYCODE_NUMPAD_0..KeyEvent.KEYCODE_NUMPAD_9) return true.also { press((code - KeyEvent.KEYCODE_NUMPAD_0).toString()) }
        }
        return super.dispatchKeyEvent(event)
    }

    /** In: once the room has welcomed this TV, its live channel in the live player, else this room. */
    private fun afterJoin() {
        val st = Party.state ?: return finish()
        val welcomed = st.link == Party.Link.CONNECTED && !st.me.isNullOrEmpty()
        if (st.ended == null && !welcomed) {
            awaitingWelcome = true
            joinNote.text = "Joining…  (Back to cancel)"
            return
        }
        awaitingWelcome = false
        if (!openLive()) showRoom()
    }

    /** A live channel's party has no room: its channel opens in the live player, in party mode. */
    private fun openLive(): Boolean {
        val st = Party.state ?: return false
        if (st.ended != null || !LiveParty.isLive(st.snap?.title)) return false
        startActivity(LivePlayerActivity.partyIntent(this))
        finish()
        return true
    }

    // ---------- The party room ----------

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (intent.getStringExtra(EXTRA_MODE) == "room" && Party.state != null) showRoom()
    }

    private fun showRoom() {
        joinView.visibility = View.GONE
        roomView.visibility = View.VISIBLE
        render()
    }

    // The room's views: made once, then updated in place (so rings keep turning and an OK isn't lost).
    private lateinit var eyebrowText: TextView
    private lateinit var posterView: ImageView
    private lateinit var titleView: TextView
    private lateinit var metaView: TextView
    private lateinit var fileRow: LinearLayout
    private lateinit var fileValue: TextView
    private lateinit var stepsBox: LinearLayout
    private lateinit var verdictHead: TextView
    private lateinit var verdictSub: TextView
    private lateinit var codeCard: LinearLayout
    private val tiles = ArrayList<TextView>()
    private lateinit var codeHint: TextView
    private lateinit var codeRelay: TextView
    private lateinit var seatsBox: LinearLayout
    private lateinit var liveLine: TextView
    private lateinit var tallyText: TextView
    private lateinit var tallyBar: LinearLayout
    private lateinit var buttons: LinearLayout
    private val seats = LinkedHashMap<String, SeatView>()
    private var ghost: SeatView? = null
    private var posterUrl: String? = null
    private var lastLooks = HashMap<String, SeatLook>()
    private var lastNames = HashMap<String, String>()
    private var seenFirst = false
    private var event: String? = null
    private var eventUntil = 0L
    private val checkingSince = HashMap<String, Long>()
    private var checkStartedAt = 0L
    /** The pending pick last seen (its seconds count from when it was first seen). */
    private var pendingSeen: String? = null
    private var checkDoneAt = 0L
    private var sharedAt = 0L
    private var chimedFor: String? = null
    private var buttonSig = ""
    /** The steps on screen (their heading and states), so a new render only changes their words. */
    private var stepsShape: String? = null
    private var startShown = false
    private var drift: android.animation.ObjectAnimator? = null

    private fun buildRoom(): FrameLayout {
        val room = FrameLayout(this)
        val column = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        room.addView(column, FrameLayout.LayoutParams(-1, -1))
        // WATCH PARTY, in the lamp's light.
        column.addView(LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            addView(View(context).apply { setBackgroundResource(R.drawable.chip_lamp) }, LinearLayout.LayoutParams(dp(6), dp(6)))
            eyebrowText = eyebrow("").apply { setTextColor(getColor(R.color.lamp)); setPadding(dp(8), 0, 0, 0) }
            addView(eyebrowText)
        })
        // The poster; the title, what it is, the party's file; this TV's check.
        // (At least as tall as the code card beside it, so the seats always start below the card.)
        val titleRow = LinearLayout(this).apply { setPadding(0, dp(10), 0, 0); minimumHeight = dp(132) }
        posterView = ImageView(this).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            clipToOutline = true
            outlineProvider = object : android.view.ViewOutlineProvider() {
                override fun getOutline(v: View, o: android.graphics.Outline) = o.setRoundRect(0, 0, v.width, v.height, dp(8).toFloat())
            }
            elevation = dp(6).toFloat()
            visibility = View.GONE
        }
        titleRow.addView(posterView, LinearLayout.LayoutParams(dp(80), dp(120)).apply { rightMargin = dp(18) })
        val info = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        titleView = text("", 40f, big, R.color.text).apply {
            fontVariationSettings = "'wght' 800"
            maxLines = 2
            ellipsize = android.text.TextUtils.TruncateAt.END
            setLineSpacing(0f, 0.92f)
            setShadowLayer(dp(10).toFloat(), 0f, 0f, 0x99000000.toInt())
        }
        info.addView(titleView, LinearLayout.LayoutParams(dp(520), -2))
        metaView = text("", 12f, null, R.color.party_soft).apply { fontVariationSettings = "'wght' 500"; setPadding(0, dp(4), 0, 0) }
        info.addView(metaView)
        fileRow = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL; setPadding(0, dp(6), 0, 0); visibility = View.GONE }
        fileRow.addView(eyebrow("WATCHING IN"))
        fileValue = text("", 12f, null, R.color.text).apply { fontVariationSettings = "'wght' 600"; setPadding(dp(8), 0, 0, 0); fontFeatureSettings = "tnum" }
        fileRow.addView(fileValue)
        info.addView(fileRow)
        stepsBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(0, dp(8), 0, 0) }
        info.addView(stepsBox)
        verdictHead = text("", 14f, null, R.color.text).apply { fontVariationSettings = "'wght' 700"; setPadding(0, dp(8), 0, 0); compoundDrawablePadding = dp(7) }
        verdictSub = text("", 12f, null, R.color.party_soft).apply { fontVariationSettings = "'wght' 500"; setPadding(0, dp(2), 0, 0) }
        info.addView(verdictHead)
        info.addView(verdictSub)
        titleRow.addView(info)
        column.addView(titleRow)
        // Everyone, in seats.
        seatsBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER_HORIZONTAL }
        column.addView(seatsBox, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(14) })
        // What's happening now, and how close the room is to ready.
        val status = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER_HORIZONTAL }
        liveLine = text("", 14f, null, R.color.text).apply {
            fontVariationSettings = "'wght' 500"; gravity = Gravity.CENTER; maxLines = 2; ellipsize = android.text.TextUtils.TruncateAt.END
        }
        tallyText = text("", 10f, null, R.color.party_soft).apply { fontVariationSettings = "'wght' 600"; setPadding(0, dp(5), 0, dp(6)); fontFeatureSettings = "tnum" }
        tallyBar = LinearLayout(this)
        status.addView(liveLine, LinearLayout.LayoutParams(dp(640), -2))
        tallyText.gravity = Gravity.CENTER
        status.addView(tallyText, LinearLayout.LayoutParams(-2, -2))
        status.addView(tallyBar, LinearLayout.LayoutParams(dp(300), dp(8)))
        column.addView(status, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(8) })
        column.addView(View(this), LinearLayout.LayoutParams(1, 0, 1f))
        buttons = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
        column.addView(buttons)
        // The code, top right, in six boxes.
        codeCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundResource(R.drawable.party_glass)
            setPadding(dp(16), dp(13), dp(16), dp(12))
            addView(eyebrow("PARTY CODE").apply { setTextColor(getColor(R.color.party_soft)) })
            val row = LinearLayout(context).apply { setPadding(0, dp(8), 0, dp(8)) }
            repeat(6) { i ->
                if (i == 3) row.addView(View(context), LinearLayout.LayoutParams(dp(8), 1))
                val t = text("", 30f, big, R.color.text).apply {
                    fontVariationSettings = "'wght' 800"
                    fontFeatureSettings = "tnum"
                    gravity = Gravity.CENTER
                    setBackgroundResource(R.drawable.party_code_tile)
                }
                tiles += t
                row.addView(t, LinearLayout.LayoutParams(dp(34), dp(46)).apply { if (i > 0 && i != 3) leftMargin = dp(5) })
            }
            addView(row)
            codeHint = text("", 10.5f, null, R.color.party_soft).apply { fontVariationSettings = "'wght' 500" }
            addView(codeHint)
            // (The room's relay, in full: exactly as wide as the code row (6 × 34 + 4 × 5 + 8), wrapping rather
            // than cut; a fixed width, so its wrapped height is measured.)
            codeRelay = text("", 7.5f, null, R.color.party_soft).apply { fontVariationSettings = "'wght' 500"; setPadding(0, dp(3), 0, 0) }
            addView(codeRelay, LinearLayout.LayoutParams(dp(232), -2))
        }
        room.addView(codeCard, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.END))
        return room
    }

    private fun render() {
        if (roomView.visibility != View.VISIBLE || isFinishing) return
        val st = Party.state ?: return finish()
        if (openLive()) return
        maybeCheck(st)
        val now = android.os.SystemClock.elapsedRealtime()
        val snap = st.snap
        // (The host's pick on its way to the room: shown at once, not "Nothing picked yet", nor the title
        // it replaces; and not started until the room has it.)
        val pending = Party.pendingTitle?.takeIf { p -> p.optString("id") != snap?.title?.optString("id") }
        val title = pending ?: snap?.title
        val tid = title?.optString("id")?.ifEmpty { null }
        val hostM = st.members.firstOrNull { it.host }
        val hostName = hostM?.name ?: "the host"
        val started = snap?.open == true && pending == null
        // (A new pick on its way: the old title's check isn't for it, so no Start for the old one meanwhile;
        // its seconds count from now, not from the old check.)
        val mine = if (pending != null) null else check?.takeIf { it.key == checkKey(st) }
        val pendingId = pending?.optString("id")
        if (pendingId != null && pendingId != pendingSeen) checkStartedAt = now
        pendingSeen = pendingId
        if (snap?.pick != null && sharedAt == 0L && st.host) sharedAt = now
        showArt(title?.optString("art")?.takeIf { it.isNotEmpty() && it != "null" }, hostM?.let { Avatars.of(it.avatar, it.id).tint })
        val most = Party.limits.maxPeople
        val many = st.members.size + (if (st.members.size < most) 1 else 0) > 5

        eyebrowText.text = "WATCH PARTY  ·  " + if (st.host) "YOU'RE HOSTING" else "${hostName.uppercase()}'S PARTY"
        titleView.text = (title?.optString("name")?.ifEmpty { null } ?: "Nothing picked yet").uppercase()
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, if (many) 30f else 40f)
        // (Many people: one line, so the seats and buttons keep their room.)
        titleView.maxLines = if (many) 1 else 2
        val meta = title?.optString("episode")?.takeIf { it.isNotEmpty() && it != "null" } ?: title?.optString("facts")?.takeIf { it.isNotEmpty() && it != "null" }
        metaView.text = meta.orEmpty()
        metaView.visibility = if (meta != null && !many) View.VISIBLE else View.GONE
        showPoster(title?.optString("poster")?.takeIf { it.isNotEmpty() && it != "null" }, many)
        val fileWords = snap?.pick?.takeIf { pending == null }?.optString("language")?.takeIf { it.isNotEmpty() && it != "null" }?.let(::languageName)
        fileValue.text = fileWords.orEmpty()
        fileRow.visibility = if (fileWords != null) View.VISIBLE else View.GONE
        drawSteps(st, mine, hostName, started, many, now)
        drawCode(st, started)
        val looks = drawSeats(st, tid, started, many, now)
        drawStatus(st, looks, tid, hostName, started, mine, now)
        drawButtons(st, title, started, mine)
        openIfStarted()
        // (Seconds counting while anyone checks, and an event fading back to the summary.)
        handler.removeCallbacks(tick)
        // (And once more after a check's ticks have shown their moment: the result then takes their place.)
        val ticksShowing = now - checkDoneAt < 1_600 || (sharedAt > 0 && now - sharedAt < 1_600)
        if (resumed && (looks.values.any { it.ring == Ring.SPIN } || event != null || now < confirmUntil || ticksShowing || (mine != null && mine.found == null && !mine.failed)))
            handler.postDelayed(tick, if (ticksShowing) 400 else 1_000)
    }

    private val tick = Runnable { render() }

    /** The party's version as the room shows it: how long it runs and its language ("2 h 09 min · Hindi"). */
    private fun versionWords(pick: JSONObject): String? {
        val ms = pick.optLong("length")
        val m = Math.round(ms / 60_000.0)
        val runs = if (ms <= 0) null else if (m < 60) "$m min" else "${m / 60} h ${String.format(java.util.Locale.US, "%02d", m % 60)} min"
        val lang = pick.optString("language").takeIf { it.isNotEmpty() && it != "null" }?.let(::languageName)
        return listOfNotNull(runs, lang).joinToString("  ·  ").ifEmpty { null }
    }

    private fun languageName(code: String): String =
        java.util.Locale(code).getDisplayLanguage(java.util.Locale.ENGLISH).takeIf { it.isNotEmpty() && !it.equals(code, true) } ?: code.uppercase()

    private fun fileWords(quality: String, size: Long): String? {
        val gb = if (size > 0) String.format(java.util.Locale.US, "%.1f GB", size / 1e9) else null
        return listOfNotNull(quality.ifEmpty { null }, gb).joinToString("  ·  ").ifEmpty { null }
    }

    private fun showPoster(url: String?, many: Boolean) {
        posterView.layoutParams = (posterView.layoutParams as LinearLayout.LayoutParams).apply {
            width = dp(if (many) 56 else 80); height = dp(if (many) 84 else 120)
        }
        if (url == posterUrl) return
        posterUrl = url
        posterView.visibility = if (url == null) View.GONE else View.VISIBLE
        url?.let { posterView.load(it) { crossfade(true) } }
    }

    /** This TV's own check, step by step, then its verdict. */
    private fun drawSteps(st: Party.State, mine: Check?, hostName: String, started: Boolean, many: Boolean, now: Long) {
        val steps = ArrayList<Pair<String, String>>()  // (state: done/now/next, words)
        var head: Triple<Int?, Int, String>? = null
        var sub: String? = null
        val snap = st.snap
        val checking = mine == null || (mine.found == null && !mine.failed)
        val secs = ((now - checkStartedAt) / 1000).takeIf { checking && checkStartedAt > 0 && it >= 5 }?.let { "   $it s" }.orEmpty()
        val sources = { n: Int -> if (n == 0) "Your Nightcap found nothing for it" else "Your Nightcap found $n source${if (n == 1) "" else "s"}" }
        val freshDone = now - checkDoneAt < 1_500
        if (snap != null && st.ended == null && st.link == Party.Link.CONNECTED) {
            if (st.host && !started) {
                val f = mine?.found
                when {
                    checking -> {
                        steps += "now" to "Finding it on your TV…$secs"
                        steps += "next" to "Comparing everyone's copies"
                        steps += "next" to "Picking the one most of you have"
                    }
                    mine!!.failed -> { head = Triple(R.drawable.ic_party_alert, R.color.muted, "Couldn't reach your Nightcap."); sub = "Check again in a moment." }
                    f!!.copy == PartyMatch.Copy.NONE -> { head = Triple(R.drawable.ic_party_cross, R.color.party_bad, "You don't have this."); sub = "Pick something else." }
                    snap.pick == null || now - sharedAt < 1_500 -> {
                        steps += "done" to sources(f.sources)
                        steps += "done" to "Compared everyone's copies"
                        steps += (if (snap.pick == null) "now" else "done") to "Picked the one most of you have"
                    }
                    // (Most homes have another version than this TV's: some scenes won't line up.)
                    f.copy == PartyMatch.Copy.OTHER && ownDiffers -> {
                        head = Triple(R.drawable.ic_party_wave, R.color.lamp, "Your copy is a bit different from your friends'.")
                        sub = "Some scenes may go out of step. Match your TV instead, or start anyway."
                    }
                    f.copy == PartyMatch.Copy.LANGUAGE -> {
                        head = Triple(R.drawable.ic_party_wave, R.color.lamp, "Your copy isn't in ${languageName(snap.pick?.optString("language").orEmpty())}.")
                        sub = "Pick another language, or start anyway."
                    }
                }
            } else if (!st.host) {
                val f = mine?.found
                // (Its own copies told, the party's version not picked yet.)
                val told = mine?.json != null && f == null
                when {
                    checking && !told -> {
                        steps += "now" to "Finding it on your TV…$secs"
                        steps += "next" to "Telling the party what you have"
                        steps += "next" to "Matching with the party"
                    }
                    told -> {
                        steps += "done" to sources(mine!!.sources)
                        steps += "done" to "Told the party what you have"
                        steps += "now" to "Waiting for $hostName's TV"
                    }
                    freshDone && f != null -> {
                        steps += "done" to sources(f.sources)
                        steps += "done" to "Told the party what you have"
                        steps += "done" to "Matched with the party"
                    }
                    mine!!.failed -> { head = Triple(R.drawable.ic_party_alert, R.color.muted, "Couldn't reach your Nightcap."); sub = "Check again in a moment." }
                    else -> when (f!!.copy) {
                        PartyMatch.Copy.EXACT, PartyMatch.Copy.CLOSE -> head = Triple(R.drawable.ic_party_check, R.color.party_ok, "You're ready. You'll be in sync.")
                        PartyMatch.Copy.NOT_READY -> { head = Triple(R.drawable.ic_party_wait, R.color.party_info, "Your copy is still downloading."); sub = "It plays once it's ready." }
                        PartyMatch.Copy.NONE -> { head = Triple(R.drawable.ic_party_cross, R.color.party_bad, "You don't have this."); sub = null }
                        PartyMatch.Copy.LANGUAGE -> {
                            val lang = languageName(snap?.pick?.optString("language").orEmpty())
                            head = Triple(R.drawable.ic_party_wave, R.color.lamp, "Your copy is in a different language.")
                            sub = "You can still watch along. To hear $lang, add a source in $lang, then Check again."
                        }
                        PartyMatch.Copy.UNSURE -> head = Triple(R.drawable.ic_party_check, R.color.party_ok, "You're ready.")
                        else -> {
                            head = Triple(R.drawable.ic_party_wave, R.color.lamp, "Your copy is a bit different. Some scenes may go out of step.")
                            sub = snap?.pick?.let(::versionWords)?.let { "Look for a source that runs $it, then Check again." } ?: "Add another source for it, then Check again."
                        }
                    }
                }
            }
        }
        // (Many people: no room for the steps; the verdict alone.)
        val shown = if (many) emptyList() else steps
        // (The same steps as last time, only their words changed (the seconds counting): updated in place, so
        // a turning ring keeps turning rather than starting over each second.)
        val heading = if (!st.host && shown.isNotEmpty()) "MATCHING WITH THE PARTY" else null
        val shape = "$heading|" + shown.joinToString(",") { it.first }
        if (shape == stepsShape) {
            val first = if (heading != null) 1 else 0
            shown.forEachIndexed { i, (_, words) -> ((stepsBox.getChildAt(first + i) as? LinearLayout)?.getChildAt(1) as? TextView)?.text = words }
        } else {
            stepsShape = shape
            stepsBox.removeAllViews()
            heading?.let { stepsBox.addView(eyebrow(it).apply { setPadding(0, 0, 0, dp(4)) }) }
            shown.forEach { (state, words) -> stepsBox.addView(stepRow(state, words)) }
        }
        verdictHead.visibility = if (head != null) View.VISIBLE else View.GONE
        verdictSub.visibility = if (head != null && sub != null && !many) View.VISIBLE else View.GONE
        head?.let { (icon, color, words) ->
            verdictHead.text = words
            verdictHead.setTextColor(getColor(color))
            val d = icon?.let { getDrawable(it)?.mutate() }?.apply { setBounds(0, 0, dp(14), dp(14)); setTint(getColor(color)) }
            verdictHead.setCompoundDrawablesRelative(d, null, null, null)
        }
        verdictSub.text = sub.orEmpty()
    }

    /** One step of this TV's check: a turning ring (now), a tick (done) or a dot (next), and its words. */
    private fun stepRow(state: String, words: String) = LinearLayout(this).apply {
        gravity = Gravity.CENTER_VERTICAL
        setPadding(0, dp(2), 0, dp(2))
        addView(when (state) {
            "now" -> RingView(context).apply { set(Ring.SPIN, 0xE6EEF1F7.toInt()) }
            "done" -> ImageView(context).apply { setImageResource(R.drawable.ic_party_check); setColorFilter(getColor(R.color.party_ok)) }
            else -> View(context).apply { background = getDrawable(R.drawable.chip_lamp)?.mutate()?.apply { setTint(0x59FFFFFF) } }
        }, if (state == "next") LinearLayout.LayoutParams(dp(5), dp(5)).apply { setMargins(dp(4), 0, dp(4), 0) } else LinearLayout.LayoutParams(dp(13), dp(13)))
        addView(text(words, 12f, null, if (state == "now") R.color.text else R.color.party_soft).apply {
            fontVariationSettings = if (state == "now") "'wght' 600" else "'wght' 500"
            fontFeatureSettings = "tnum"
            setPadding(dp(9), 0, 0, 0)
        })
    }

    private fun drawCode(st: Party.State, started: Boolean) {
        st.code.forEachIndexed { i, c -> tiles.getOrNull(i)?.text = c.toString() }
        val others = st.members.count { !it.host && it.here }
        codeHint.text = when {
            st.members.size >= Party.limits.maxPeople -> "Party full (${Party.limits.maxPeople})"
            !st.host -> "Share this code to invite more"
            others > 0 && (started || allSet(st)) -> "Late friends can still join"
            else -> "On their TV: Join party, then this code"
        }
        val relay = Party.relayUrl
        codeRelay.text = relay?.let { "Relay: $it" } ?: ""
        codeRelay.visibility = if (relay == null) View.GONE else View.VISIBLE
        // (Big while friends are joining; smaller once everyone's in, never gone.)
        val small = !st.host || started || (others > 0 && allSet(st))
        val scale = if (small) 0.78f else 1f
        if (codeCard.scaleX != scale) {
            codeCard.pivotX = codeCard.width.toFloat().takeIf { it > 0 } ?: dp(260).toFloat()
            codeCard.pivotY = 0f
            codeCard.animate().scaleX(scale).scaleY(scale).setDuration(300).start()
        }
    }

    /** Everyone here is set: nobody checking, nobody without a copy (the host's own file found). */
    private fun allSet(st: Party.State): Boolean {
        val tid = st.snap?.title?.optString("id") ?: return false
        return st.members.filter { it.here }.all { m ->
            val copy = m.status?.takeIf { it.optString("title") == tid }?.optString("copy")
            copy != null && copy != "checking" && copy != "waiting" && copy != "none" && copy != "unknown"
        }
    }

    /** What a person's seat says. */
    private fun lookOf(m: Party.Member, tid: String?, started: Boolean, now: Long): SeatLook {
        val wait = getColor(R.color.party_wait)
        val muted = getColor(R.color.muted)
        if (!m.here) return SeatLook(Ring.DASHED, null, muted, "Away")
        if (tid == null) return SeatLook(Ring.PLAIN, null, muted, "Here")
        val s = m.status?.takeIf { it.optString("title") == tid }
        // (Every TV checks as soon as a title is picked.)
        if (s == null) return SeatLook(Ring.SPIN, null, wait, "Checking…")
        if (started) {
            // (Left the film for Home or another app, still in the party.)
            if (!s.optBoolean("watching", true)) return SeatLook(Ring.DASHED, null, muted, "Away")
            s.optLong("behindMs").takeIf { it > Party.inUse.behindMs }?.let { return SeatLook(Ring.WARN, R.drawable.ic_party_behind, getColor(R.color.lamp), "${it / 1000} s behind") }
            if (s.optBoolean("paused")) return SeatLook(Ring.PLAIN, R.drawable.ic_party_pause, muted, "Paused")
        }
        val copy = s.optString("copy")
        if (copy == "checking") {
            val since = checkingSince.getOrPut(m.id) { now }
            val secs = (now - since) / 1000
            return SeatLook(Ring.SPIN, null, wait, if (secs >= 15) "Checking…  $secs s" else "Checking…")
        }
        checkingSince.remove(m.id)
        return when (copy) {
            "exact", "close", "unsure" -> SeatLook(Ring.OK, R.drawable.ic_party_check, getColor(R.color.party_ok), "Ready")
            "other" -> SeatLook(Ring.WARN, R.drawable.ic_party_wave, getColor(R.color.lamp), "May go out of step")
            "language" -> SeatLook(Ring.WARN, R.drawable.ic_party_wave, getColor(R.color.lamp), "Different language")
            "waiting" -> SeatLook(Ring.PLAIN, null, muted, "Waiting")
            "different" -> SeatLook(Ring.WARN, R.drawable.ic_party_length, getColor(R.color.lamp), "May go out of step")
            "notReady" -> SeatLook(Ring.INFO, R.drawable.ic_party_wait, getColor(R.color.party_info), "Downloading")
            "none" -> SeatLook(Ring.BAD, R.drawable.ic_party_cross, getColor(R.color.party_bad), "Doesn't have it")
            "unknown" -> SeatLook(Ring.DASHED, R.drawable.ic_party_alert, muted, "Couldn't check")
            else -> if (s.optBoolean("ready")) SeatLook(Ring.OK, R.drawable.ic_party_play, getColor(R.color.party_ok), "Ready")
                    else SeatLook(Ring.PLAIN, null, muted, "Here")
        }
    }

    /** The seats: you first, then the host, then in the order they came; kept and updated in place. */
    private fun drawSeats(st: Party.State, tid: String?, started: Boolean, many: Boolean, now: Long): Map<String, SeatLook> {
        val most = Party.limits.maxPeople
        val order = st.members.sortedBy { if (it.id == st.me) 0 else if (it.host) 1 else 2 }.take(most)
        val looks = LinkedHashMap<String, SeatLook>()
        order.forEach { looks[it.id] = lookOf(it, tid, started, now) }
        // Events for the live line: arrivals, departures, results.
        if (seenFirst) {
            order.filter { it.id !in lastLooks && it.id != st.me }.forEach { m ->
                say("${m.name} joined", now)
                if (resumed) PartySounds.play(this, R.raw.party_join)
            }
            lastLooks.keys.filter { id -> order.none { it.id == id } }.forEach { id -> lastNames[id]?.let { say("$it left", now) } }
            order.forEach { m ->
                val before = lastLooks[m.id] ?: return@forEach
                val after = looks[m.id]!!
                if (m.id != st.me && before.ring == Ring.SPIN && after.ring != Ring.SPIN) eventFor(m, after)?.let { say(it, now) }
                if (before.words != "Away" && after.words == "Away" && m.id != st.me) say("${m.name} stepped away", now)
            }
        }
        seenFirst = true
        lastLooks = HashMap(looks)
        lastNames = HashMap(order.associate { it.id to it.name })
        // The seats themselves.
        val ids = order.map { it.id }
        seats.keys.filter { it !in ids }.forEach { seats.remove(it) }
        val views = order.map { m ->
            val v = seats.getOrPut(m.id) { SeatView(this).also { if (seenFirst && lastLooks.size > 1) it.arrive() } }
            v.size(many)
            v.person(m, m.id == st.me, looks[m.id]!!)
            v
        }.toMutableList<View>()
        if (order.size < most) {
            val g = ghost ?: SeatView(this).also { ghost = it }
            g.size(many)
            g.ghost(most - order.size)
            views += g
        }
        // (Rows rebuilt only when who sits where changes.)
        // (Up to 5 in one row; more: shared evenly over two, 6 as 3 + 3.)
        val rows = views.chunked(if (views.size <= 5) 5 else (views.size + 1) / 2)
        val same = seatsBox.childCount == rows.size && rows.withIndex().all { (i, row) ->
            val r = seatsBox.getChildAt(i) as LinearLayout
            r.childCount == row.size && row.withIndex().all { (j, v) -> r.getChildAt(j) === v }
        }
        if (!same) {
            views.forEach { (it.parent as? ViewGroup)?.removeView(it) }
            seatsBox.removeAllViews()
            rows.forEachIndexed { i, row ->
                seatsBox.addView(LinearLayout(this).apply {
                    row.forEach { v -> addView(v, LinearLayout.LayoutParams(-2, -2).apply { setMargins(dp(if (many) 6 else 9), 0, dp(if (many) 6 else 9), 0) }) }
                }, LinearLayout.LayoutParams(-2, -2).apply { if (i > 0) topMargin = dp(10) })
            }
        }
        return looks
    }

    private fun eventFor(m: Party.Member, look: SeatLook): String? = when (look.words) {
        "Ready" -> "${m.name} is ready" + (m.status?.optString("q")?.takeIf { it.isNotEmpty() }?.let { ", in $it." } ?: ".")
        "May go out of step" -> "${m.name}'s copy is a bit different. Some scenes may go out of step."
        "Different language" -> "${m.name}'s copy is in a different language."
        "Downloading" -> "${m.name}'s copy is still downloading."
        "Doesn't have it" -> "${m.name} doesn't have this."
        "Couldn't check" -> "Couldn't reach ${m.name}'s Nightcap."
        else -> null
    }

    private fun say(words: String, now: Long) {
        event = words
        eventUntil = now + 4_000
    }

    /** The live line (the newest event, else how things stand) and the tally. */
    private fun drawStatus(st: Party.State, looks: Map<String, SeatLook>, tid: String?, hostName: String, started: Boolean, mine: Check?, now: Long) {
        if (now > eventUntil) event = null
        val others = st.members.filter { !it.host && it.id in looks }
        val othersHere = others.filter { it.here }
        val missing = othersHere.filter { looks[it.id]?.words == "Doesn't have it" }.map { it.name }
        val checkingN = othersHere.count { looks[it.id]?.ring == Ring.SPIN }
        val downloading = othersHere.filter { looks[it.id]?.words == "Downloading" }.map { it.name }
        val unchecked = othersHere.filter { looks[it.id]?.words == "Couldn't check" }.map { it.name }
        val unsure = othersHere.filter { looks[it.id]?.words == "Here" || looks[it.id]?.words == "Waiting" }.map { it.name }
        val hostCopy = st.members.firstOrNull { it.host }?.status?.takeIf { it.optString("title") == tid }?.optString("copy")
        val ownFound = mine?.found
        liveLine.text = when {
            st.ended != null -> endedWords(st, hostName)
            st.link == Party.Link.CONNECTING -> "Connecting to the party…"
            st.link != Party.Link.CONNECTED -> "Reconnecting to the party…"
            now < confirmUntil -> if (st.host) "Press OK again to end the party for everyone" else "Press OK again to leave the party"
            event != null -> event
            tid == null -> if (st.host) "Pick a film or show, then Watch together." else "Waiting for $hostName to pick something to watch."
            st.host && started -> "Playing for everyone"
            st.host && othersHere.isEmpty() -> "Waiting for friends. Share the code."
            // (This TV's own check: its friends wait on it, not the other way round.)
            st.host && mine?.failed == true -> "Couldn't reach your Nightcap. Check again in a moment."
            st.host && mine?.empty == true -> "You don't have this. Pick something else."
            st.host && checkingN > 0 -> "Checking $checkingN TV${if (checkingN == 1) "" else "s"}…"
            st.host && downloading.isNotEmpty() -> when (downloading.size) {
                1 -> "${downloading[0]}'s copy is still downloading."
                2 -> "${downloading[0]} and ${downloading[1]}'s copies are still downloading."
                else -> "${downloading.size} copies are still downloading."
            }
            st.host && missing.isNotEmpty() -> when (missing.size) {
                1 -> "Everyone else is set. ${missing[0]} doesn't have it."
                2 -> "Everyone else is set. ${missing[0]} and ${missing[1]} don't have it."
                else -> "Everyone else is set. ${missing.size} people don't have it."
            }
            st.host && unchecked.isNotEmpty() -> when (unchecked.size) {
                1 -> "Couldn't reach ${unchecked[0]}'s TV. You can start without them."
                else -> "Couldn't reach ${unchecked.size} TVs. You can start without them."
            }
            st.host && unsure.isNotEmpty() -> when (unsure.size) {
                1 -> "Waiting to hear from ${unsure[0]}'s TV."
                2 -> "Waiting to hear from ${unsure[0]} and ${unsure[1]}'s TVs."
                else -> "Waiting to hear from ${unsure.size} TVs."
            }
            st.host -> "Everyone's set. Start when you're ready."
            started && ownFound?.copy == PartyMatch.Copy.NONE -> "The party started without you."
            started -> "Playing now"
            mine == null || (mine.json == null && !mine.failed) -> "Checking your Nightcap…"
            mine.failed -> "Couldn't reach your Nightcap. Check again in a moment."
            ownFound?.copy == PartyMatch.Copy.NONE -> "$hostName can start without you."
            st.snap?.pick == null -> when (hostCopy) {
                "none" -> "$hostName's Nightcap didn't find this. Waiting for $hostName."
                "unknown" -> "$hostName's Nightcap couldn't check. Waiting for $hostName."
                else -> "Waiting for $hostName's TV…"
            }
            ownFound == null -> "Matching with the party…"
            ownFound.copy == PartyMatch.Copy.NOT_READY -> "Your copy is still downloading. Waiting for $hostName to start."
            else -> "You're set. Waiting for $hostName to start."
        }
        liveLine.setTextColor(getColor(if (st.ended != null) R.color.party_soft else R.color.text))
        // The tally: everyone but the host, as the seats go.
        val counted = if (tid == null || st.ended != null) emptyList() else others
        tallyText.visibility = if (counted.isEmpty()) View.GONE else View.VISIBLE
        tallyBar.visibility = tallyText.visibility
        if (counted.isEmpty()) return
        val words = counted.map { looks[it.id]!! }
        val parts = listOf(
            words.count { it.words == "Ready" } to "ready",
            words.count { it.ring == Ring.WARN && !it.words.endsWith("behind") && it.words != "Different language" } to "may go out of step",
            words.count { it.words == "Different language" } to "different language",
            words.count { it.words.endsWith("behind") } to "behind",
            words.count { it.words == "Downloading" } to "downloading",
            words.count { it.ring == Ring.SPIN } to "checking",
            words.count { it.words == "Doesn't have it" } to "don't have it",
            words.count { it.words == "Couldn't check" } to "couldn't check",
            words.count { it.words == "Away" } to "away",
            words.count { it.words == "Waiting" || it.words == "Here" || it.words == "Paused" } to "waiting",
        ).filter { it.first > 0 }
        tallyText.text = parts.joinToString("  ·  ") { "${it.first} ${it.second}" }
        if (tallyBar.childCount != words.size) {
            (0 until tallyBar.childCount).forEach { (tallyBar.getChildAt(it).tag as? android.animation.Animator)?.cancel() }
            tallyBar.removeAllViews()
            repeat(words.size) { i -> tallyBar.addView(View(this), LinearLayout.LayoutParams(0, -1, 1f).apply { if (i > 0) leftMargin = dp(4) }) }
        }
        words.forEachIndexed { i, look ->
            val seg = tallyBar.getChildAt(i)
            seg.background = GradientDrawable().apply {
                cornerRadius = dp(4).toFloat()
                when (look.ring) {
                    Ring.SPIN -> setColor(0x40FFFFFF)
                    Ring.DASHED -> { setColor(0); setStroke(dp(1), 0x4DFFFFFF) }
                    Ring.PLAIN -> setColor(0x1FFFFFFF)
                    else -> setColor(look.color or 0xFF000000.toInt())
                }
            }
            // (Checking: a slow breath, on its own animator, rather than a step each second.)
            val pulse = seg.tag as? android.animation.ObjectAnimator
            if (look.ring == Ring.SPIN) {
                if (pulse == null) seg.tag = android.animation.ObjectAnimator.ofFloat(seg, View.ALPHA, 1f, 0.5f).apply {
                    duration = 1_000; repeatMode = android.animation.ValueAnimator.REVERSE; repeatCount = android.animation.ValueAnimator.INFINITE
                    start()
                    if (!resumed) pause()
                }
            } else {
                pulse?.cancel()
                seg.tag = null
                seg.alpha = 1f
            }
        }
        // Everyone set, for the first time with this title: one chime on the host's TV, and Start glows.
        if (st.host && !started && othersHere.isNotEmpty() && allSet(st) && chimedFor != tid) {
            chimedFor = tid
            if (resumed) PartySounds.play(this, R.raw.party_ready)
            buttons.findViewWithTag<View>("start")?.animate()?.scaleX(1.06f)?.scaleY(1.06f)?.setDuration(300)
                ?.withEndAction { buttons.findViewWithTag<View>("start")?.animate()?.scaleX(1f)?.scaleY(1f)?.setDuration(300)?.start() }?.start()
        }
    }

    private fun endedWords(st: Party.State, hostName: String) = when (st.ended) {
        "host" -> if (st.host) "You ended the party." else "$hostName ended the party."
        "bad" -> "Couldn't join the party."
        "full" -> "The party is full (${Party.limits.maxPeople} TVs)."
        "left" -> "You left the party."
        "host_gone" -> "$hostName was away too long, so the party ended."
        "unreachable" -> if (st.host) "Couldn't reach the party. Try again in a moment." else "Couldn't reach the party. Check the code with the host, or try again."
        "expired" -> "Parties last ${Party.lifeWords()}, so this one ended."
        "stopped" -> "The party server restarted, so the party ended."
        "budget" -> "The party reached its limit, so it ended."
        else -> "The party has ended."
    }

    /** One button: [tag] keeps focus across updates; a [label] with no [onClick] is shown, not pressed. */
    private class Btn(val tag: String, val label: String, val onClick: (() -> Unit)?)

    private fun drawButtons(st: Party.State, title: JSONObject?, started: Boolean, mine: Check?) {
        val list = ArrayList<Btn>()
        val found = mine?.found?.copy?.let { it != PartyMatch.Copy.NONE } == true
        val pick = { startActivity(Intent(this, HomeActivity::class.java)) }
        val asking = android.os.SystemClock.elapsedRealtime() < confirmUntil
        val leave = Btn("leave", when {
            asking && st.host -> "Press OK again to end it"
            asking -> "Press OK again to leave"
            st.host -> "End party"
            else -> "Leave party"
        }) leave@{
            val t = android.os.SystemClock.elapsedRealtime()
            if (t < confirmUntil) {
                // (A second OK straight after the first (a double press) isn't a second: the words need reading.)
                if (t - confirmAt < Party.CONFIRM_GAP_MS) return@leave
                confirmUntil = 0
                if (st.host) Party.end() else Party.leave()
            } else {
                confirmUntil = t + 4_000
                confirmAt = t
                render()
            }
        }
        // (Today's party, not the one these buttons were drawn for.)
        val again = Btn("again", "↻  Check again") { Party.state?.let { runCheck(it, again = true) } }
        when {
            st.ended != null -> list += Btn("back", "Back") { Party.forget(); finish() }
            st.host -> {
                when {
                    title == null -> list += Btn("pick", "Pick something", pick)
                    started -> list += Btn("start", "▶  Back to the film") { Party.state?.snap?.title?.let(::openPlayer) }
                    mine == null || (mine.found == null && !mine.failed) -> list += Btn("busy", "Checking your Nightcap…", null)
                    mine.found?.copy == PartyMatch.Copy.NONE -> { list += again; list += Btn("pick", "Pick something else", pick) }
                    // (Not connected to the room: a Start would reach nobody, and the host's film would wait alone.)
                    st.link != Party.Link.CONNECTED -> list += Btn("start", "▶  Start  ·  " + if (st.link == Party.Link.CONNECTING) "connecting…" else "reconnecting…", null)
                    mine.failed -> { list += Btn("start", "▶  " + startLabel(st)) { startForEveryone() }; list += again }
                    else -> {
                        list += Btn("start", "▶  " + startLabel(st)) { startForEveryone() }
                        // (The party's language, when homes have more than one: everyone hears the same.)
                        val v = version?.takeIf { versionFor == st.snap?.title?.optString("id") }
                        if (v != null && v.languages.keys.count { it.isNotEmpty() } > 1)
                            list += Btn("lang", "Language: " + languageName(v.pick.language)) { chooseLanguage() }
                        // (Only when it changes something; and it can be undone.)
                        if (hostsOwn || (ownDiffers && mine.found?.copy == PartyMatch.Copy.OTHER))
                            list += Btn("own", if (hostsOwn) "Match most TVs" else "Match my TV") {
                                hostsOwn = !hostsOwn
                                Party.state?.let { s -> check?.let { decide(s, it) } }
                                render()
                            }
                    }
                }
                list += leave
            }
            else -> {
                val retry = mine != null && (mine.failed || mine.found?.copy == PartyMatch.Copy.NONE || mine.found?.copy == PartyMatch.Copy.OTHER)
                if (title != null && started && (found || st.snap?.pick == null || mine?.failed == true))
                    list += Btn("start", "▶  Watch with the party") { Party.state?.snap?.title?.let(::openPlayer) }
                // (Nothing to press yet: a dimmed, harmless place for focus to rest, never Leave.)
                else list += Btn("busy", when {
                    title == null -> "Waiting for ${hostName(st)} to pick something"
                    !started -> "Waiting for ${hostName(st)} to start"
                    mine?.found?.copy == PartyMatch.Copy.NONE -> "You don't have this"
                    else -> "Checking your Nightcap…"
                }, null)
                if (title != null && retry) list += again
                list += leave
            }
        }
        val sig = list.joinToString("|") { "${it.tag}:${it.label}:${it.onClick != null}" }
        // (Rebuilt only when the buttons change: an OK on one is never lost to an update.)
        if (sig != buttonSig) {
            buttonSig = sig
            // (A popup over the room holds focus: the button it was on before, not one inside the popup.)
            val focused = if (Sheet.open) focusAfterPopup ?: lastButton else currentFocus?.tag as? String
            rebuilding = true
            buttons.removeAllViews()
            list.forEach { b ->
                buttons.addView(pill(b.label, 12f).apply {
                    tag = b.tag
                    // (One that does nothing yet ("Checking your Nightcap…") still takes focus: a visible, harmless
                    // place to rest, so a stray OK never lands on End or Leave.)
                    if (b.onClick == null) alpha = 0.55f else setOnClickListener { b.onClick.invoke() }
                    // (Moving off Leave/End takes back its "Press OK again".)
                    if (b.tag == "leave") setOnFocusChangeListener { v, has -> if (!has && !rebuilding && confirmUntil > 0) { confirmUntil = 0; v.post { if (!isFinishing) render() } } }
                }, LinearLayout.LayoutParams(-2, dp(38)).apply { rightMargin = dp(10) })
            }
            val hasStart = list.any { it.tag == "start" && it.onClick != null }
            val want = when {
                // (A new Start takes focus from nowhere in particular, from a button that did nothing, or from
                // Leave/End when it isn't asking "Press OK again".)
                hasStart && !startShown && (focused == null || focused == "busy" || focused == "start" || focused == "leave") && !asking -> "start"
                focused != null && list.any { it.tag == focused } -> focused
                else -> listOf("start", "again", "pick", "back", "busy", "leave").firstOrNull { t -> list.any { it.tag == t } }
            }
            startShown = hasStart
            // (Under a popup: given focus once it closes, never taken from it now.)
            if (Sheet.open) focusAfterPopup = want else {
                focusAfterPopup = null
                want?.let { buttons.findViewWithTag<View>(it)?.requestFocus() }
            }
            rebuilding = false
        }
    }

    /** The host picks the party's language: each with how many homes have it. */
    private fun chooseLanguage() {
        // (Today's counts: the button may have been drawn before everyone's copies came in.)
        val v = version?.takeIf { versionFor == Party.state?.snap?.title?.optString("id") } ?: return
        val homes = (Party.state?.members?.count { it.here } ?: 1).coerceAtLeast(1)
        val actions = v.languages.entries.filter { it.key.isNotEmpty() }.sortedByDescending { it.value }.map { (code, n) ->
            Sheet.Action(if (code == v.pick.language) R.drawable.ic_party_check else R.drawable.ic_pl_audio,
                "${languageName(code)}  ·  $n of $homes home${if (homes == 1) "" else "s"}") {
                partyLanguage = code
                Party.state?.let { s -> check?.let { decide(s, it) } }
                render()
            }
        }
        Sheet.show(this, buttons.findViewWithTag("lang"), "Party language", "Pick it before Start.", actions)
    }

    private fun hostName(st: Party.State) = st.members.firstOrNull { it.host }?.name?.takeIf { it.isNotBlank() } ?: "the host"

    /** The film's picture behind the room (it drifts very slowly), else the host's colour in the aura. */
    private fun showArt(url: String?, tint: Int?) {
        tint?.let { aura.glowTo(it) }
        if (url == backdropUrl) return
        backdropUrl = url
        if (url == null) { backdrop.animate().alpha(0f).setDuration(400).start(); return }
        backdrop.load(url) {
            crossfade(false)
            listener(onSuccess = { _, _ -> backdrop.animate().alpha(1f).setDuration(600).start() })
        }
    }

    /** The host's Start: everyone's player opens the title, paused at its start; the host's begins the
     *  film once every TV is ready (at most 10 s). */
    /** The host's Start: for everyone, or without the ones whose Nightcap didn't find it. */
    /** The check whose "good match" wait is drawn again when it ends (once each). */
    private var goodMatchDrawFor = -1L

    private fun startLabel(st: Party.State): String {
        val tid = st.snap?.title?.optString("id")
        val others = st.members.filter { it.here && !it.host }
        val copyOf = { m: Party.Member -> m.status?.takeIf { it.optString("title") == tid }?.optString("copy") }
        val missing = others.filter { copyOf(it) == "none" || copyOf(it) == "unknown" }.map { it.name }
        // (Still checking, or its add-ons still answering: Start is never held for them.)
        val checking = others.count { m -> copyOf(m) == null || copyOf(m) == "checking" ||
            (m.status?.takeIf { it.optString("title") == tid }?.optInt("more") ?: 0) > 0 }
        // A good match: everyone here has the party's very file, in the host's quality ("best": any).
        val pick = st.snap?.pick?.let { PartyCheck.pickOf(it) }
        val wantQuality = check?.json?.optString("quality").orEmpty()
        val everyoneHasIt = pick != null && pick.files.isNotEmpty() && others.all { copyOf(it) == PartyMatch.Copy.EXACT.word } &&
            (wantQuality.isEmpty() || wantQuality == "best" || pick.quality.equals(wantQuality, ignoreCase = true))
        val waited = android.os.SystemClock.elapsedRealtime() - checkStartedAt
        val goodMatchMs = Party.goodMatchMs
        // (Its words change once that wait is over: drawn again then, once.)
        if (!everyoneHasIt && waited < goodMatchMs && goodMatchDrawFor != checkStartedAt) {
            goodMatchDrawFor = checkStartedAt
            handler.postDelayed({ if (!isFinishing) render() }, goodMatchMs - waited + 100)
        }
        val language = pick?.language?.takeIf { it.isNotEmpty() }?.let { java.util.Locale(it).getDisplayLanguage(java.util.Locale.ENGLISH) }
        val what = listOfNotNull(pick?.quality?.takeIf { it.isNotEmpty() }, language).joinToString(" ")
        return when {
            missing.size == 1 -> "Start without ${missing[0]}"
            missing.size == 2 -> "Start without ${missing[0]} and ${missing[1]}"
            missing.isNotEmpty() -> "Start without ${missing.size} people"
            everyoneHasIt -> if (what.isNotEmpty()) "Start  ·  everyone has $what" else "Start for everyone"
            waited < goodMatchMs -> "Start now  ·  still finding a good match"
            else -> "Start with the best found"
        }
    }

    // ---------- The check: this TV's sources for the party's title ----------

    /** What this TV's check is for: the party's title (every TV checks at once, the host's too); null
     *  when there's nothing to check. */
    private fun checkKey(st: Party.State): String? {
        val snap = st.snap ?: return null
        val tid = snap.title.optString("id").ifEmpty { return null }
        return "t|$tid"
    }

    /** Checks once per title (the host's TV again when the title is picked again); then finds its file
     *  in the party's version whenever that changes, and (the host) picks the version. */
    private fun maybeCheck(st: Party.State) {
        // (Not started: a later Start opens the player again, even for the same title.)
        if (st.snap?.open == false && !st.snap.playing) openedFor = null
        // (Only while the room's on screen: never over a player's own status.)
        if (!resumed || st.ended != null || st.link != Party.Link.CONNECTED) return
        val key = checkKey(st) ?: return
        val snap = st.snap!!
        // (The host, started: its player has the timeline; nothing to check.)
        // (The Start reached the room: nothing more to hold off; a later take-back may pick again.)
        if (snap.open && startingFor == snap.title.optString("id")) startingFor = null
        if (st.host && snap.open) return
        val c = check
        // (Once the new pick is in: the command with no version yet.)
        if (st.host && freshPick && snap.pick == null) {
            freshPick = false
            return runCheck(st, again = true)
        }
        if (c?.key != key) return runCheck(st, again = false)
        // (Its copies, if they weren't said when the check finished (the room was hidden): said now.)
        if (c.json != null) c.copies?.let { Party.copies(snap.title.optString("id"), it) }
        if (st.host) decide(st, c)
        match(st, c)
    }

    /** This TV's file in the party's version (worked out here, nothing fetched), said to the room when it
     *  changes; nothing usable at all is "none" at once, whatever the version. */
    private fun match(st: Party.State, c: Check) {
        val json = c.json ?: return
        val snap = st.snap ?: return
        val tid = snap.title.optString("id")
        val p = snap.pick?.toString()
        if (c.found != null && c.foundFor == p) return
        val pick = PartyCheck.pickOf(snap.pick)
        c.found = when {
            // (Nothing yet, add-ons still answering: still checking, not "none".)
            c.empty && c.pending > 0 -> null
            c.empty -> PartyCheck.Found(null, PartyMatch.Copy.NONE, sources = c.sources)
            pick != null -> PartyCheck.member(st.code, json, pick)
            else -> null
        }
        c.foundFor = p
        if (c.found != null) checkDoneAt = android.os.SystemClock.elapsedRealtime()
        // ("waiting": its copies told, the party's version not picked yet. "more": add-ons still answering.)
        Party.status(JSONObject().put("ready", false).put("title", tid)
            .put("copy", c.found?.copy?.word ?: if (c.empty) "checking" else "waiting")
            .apply { c.found?.quality?.takeIf { it.isNotEmpty() }?.let { put("q", it) } }
            .apply { if (c.pending > 0) put("more", c.pending) })
    }

    /** The host's TV: the party's version, from everyone's copies (this TV's from its own check), until
     *  Start; sent to the room when it changes. Never when this TV has nothing to play: the room says so. */
    private fun decide(st: Party.State, c: Check) {
        val snap = st.snap ?: return
        val json = c.json ?: return
        if (!st.host || snap.open || snap.started || c.empty) return
        val tid = snap.title.optString("id")
        // (A new title or a Start on its way to the relay: a version for the old one would undo it.)
        if (startingFor == tid || Party.pendingTitle?.optString("id")?.let { it != tid } == true) return
        if (chosenFor != tid) { chosenFor = tid; partyLanguage = null; hostsOwn = false }
        // (This TV's own files, all of them (not only those that fit in its message), with what it keeps to itself.)
        val own = c.files
        val local = own.flatMap { (f, l) -> f.ids.map { it to l } }.toMap()
        val homes = listOf(PartyMatch.Home(st.me.orEmpty(), true, own.map { it.first })) +
            st.members.filter { it.here && it.id != st.me }.mapNotNull { m ->
                val cp = m.copies?.takeIf { it.optString("title") == tid } ?: return@mapNotNull null
                PartyMatch.Home(m.id, false, PartyCheck.copiesOf(cp.optJSONArray("list")))
            }
        val wanted = PartyCheck.wanted(json)
        val original = PartyCheck.original(json)
        val quality = json.optString("quality").takeIf { it.isNotEmpty() }
        val v = PartyMatch.version(homes, local, partyLanguage, wanted, original, hostsOwn, quality)
        version = v
        versionFor = tid
        ownDiffers = PartyMatch.version(homes, local, partyLanguage, wanted, original, true, quality)?.pick !=
            PartyMatch.version(homes, local, partyLanguage, wanted, original, false, quality)?.pick
        // (Nobody's files can be told apart (plugin streams, say): no party file; each TV plays its own.)
        val pick = PartyCheck.pickJson(v?.pick ?: PartyMatch.Pick(emptyList(), "", "", 0, 0, original = original.orEmpty()))
        val text = pick.toString()
        if (text == snap.pick?.toString()) return
        // (Sent again if the room still hasn't got it a while later: a command dropped on a dead link.)
        val t = android.os.SystemClock.elapsedRealtime()
        if (decided?.first == tid && decided?.second?.toString() == text && t - decidedAt < RESEND_MS) return
        if (st.link != Party.Link.CONNECTED) return
        decided = tid to pick
        decidedAt = t
        Party.command(snap.title, pick, false, snap.pos, Party.relayNow() ?: 0, open = false)
    }

    fun runCheck(st: Party.State, again: Boolean) {
        val key = checkKey(st) ?: return
        val snap = st.snap ?: return
        val title = snap.title
        val tid = title.optString("id")
        val type = title.optString("type").ifEmpty { if (tid.contains(':')) "series" else "movie" }
        val code = st.code
        val gen = ++checkGen
        // (Another title: its language is picked afresh.)
        startingFor = null
        // (Another title: its language and copy are picked afresh. Kept while the same title's room is
        // left and opened again.)
        if (chosenFor != tid) { chosenFor = tid; partyLanguage = null; hostsOwn = false }
        check = Check(key)
        checkStartedAt = android.os.SystemClock.elapsedRealtime()
        sharedAt = 0L
        Party.status(JSONObject().put("ready", false).put("title", tid).put("copy", "checking"))
        Thread({
            val json = runCatching { WatchActivity.partyLookup(type, tid, again)?.get(100, java.util.concurrent.TimeUnit.SECONDS) }.getOrNull()
            val ok = json != null && !json.has("error")
            val copies = if (ok) runCatching { PartyCheck.copies(code, json!!) }.getOrNull() ?: org.json.JSONArray() else null
            val files = if (ok) runCatching { PartyCheck.files(code, json!!) }.getOrNull().orEmpty() else emptyList()
            val sources = if (ok) PartyCheck.candidates(json!!).size else 0
            runOnUiThread {
                if (gen != checkGen) return@runOnUiThread
                val c = Check(key, json.takeIf { ok }, failed = !ok, copies = copies, sources = sources, files = files)
                check = c
                checkDoneAt = android.os.SystemClock.elapsedRealtime()
                // (Said even if the room was left meanwhile (Back while checking); never over a player's own status.)
                // (Only while the party still has this title: an old room's late check never overwrites a newer one.)
                val st2 = Party.state
                val stillOurs = st2?.let { checkKey(it) } == key
                if (stillOurs && (resumed || ((isFinishing || isDestroyed) && NowPlaying.current == null))) {
                    if (!ok) Party.status(JSONObject().put("ready", false).put("title", tid).put("copy", "unknown"))
                    else {
                        // (This TV's copies: the host's TV picks the party's version from everyone's.)
                        Party.copies(tid, copies!!)
                        if (st2!!.host) decide(st2, c)
                        match(Party.state ?: st2, c)
                    }
                }
                if (!isFinishing && !isDestroyed) render()
                if (ok) keepGathering(c, gen, type, tid, code)
            }
        }, "party-check").start()
    }

    /** [next] (an answer asked again) with [old]'s streams it no longer has added after its own (by the file's
     *  key: an add-on's answer that was kept may have run out meanwhile, its files not gone). */
    private fun merged(old: JSONObject?, next: JSONObject): JSONObject {
        val before = old?.optJSONArray("streams") ?: return next
        val now = next.optJSONArray("streams") ?: org.json.JSONArray()
        val have = (0 until now.length()).mapNotNull { now.optJSONObject(it)?.optString("key")?.takeIf { k -> k.isNotEmpty() } }.toSet()
        // (The same file from another add-on is the same file: by its torrent and name, or its name and exact size.)
        fun same(o: JSONObject) = o.optString("filename").lowercase().takeIf { it.isNotEmpty() }?.let { n ->
            o.optString("infoHash").lowercase().takeIf { it.isNotEmpty() }?.let { "$it|$n" }
                ?: if (o.optBoolean("sizeExact")) "$n|${o.optLong("size")}" else null
        }
        val files = (0 until now.length()).mapNotNull { now.optJSONObject(it)?.let(::same) }.toSet()
        val all = org.json.JSONArray()
        for (i in 0 until now.length()) all.put(now.get(i))
        for (i in 0 until before.length()) before.optJSONObject(i)?.let { o ->
            if (o.optString("key").let { it.isEmpty() || it !in have } && same(o)?.let { it in files } != true) all.put(o)
        }
        return JSONObject(next.toString()).put("streams", all)
    }

    /** While this home's add-ons are still answering: asked again (held until one more has), and what came
     *  is told to the room (when its files changed), picked from again (the host, until Start) and matched
     *  again (a TV that had nothing gets the party's file when it comes). */
    private fun keepGathering(c: Check, gen: Int, type: String, tid: String, code: String) {
        val json = c.json ?: return
        val token = json.optString("linksToken").takeIf { it.isNotEmpty() } ?: return
        if (c.pending <= 0) return
        Thread({
            val next = runCatching { WatchActivity.partyAgain(type, tid, token, c.pending) }.getOrNull()
            runOnUiThread {
                if (gen != checkGen || check !== c || isDestroyed) return@runOnUiThread
                if (next == null || next.has("error")) {
                    // (Not the end, a few times in a row: asked again in a moment; then it stops.)
                    if (++c.againFailed < AGAIN_TRIES)
                        handler.postDelayed({ if (gen == checkGen && check === c) keepGathering(c, gen, type, tid, code) }, AGAIN_AFTER_FAIL_MS)
                    return@runOnUiThread
                }
                c.againFailed = 0
                c.json = merged(c.json, next)
                // (A party already started with this TV's player open: the player gathers for itself; the room
                // keeps up quietly, so it's right when the player closes.)
                if (Party.state?.snap?.open == true && NowPlaying.current != null) return@runOnUiThread keepGathering(c, gen, type, tid, code)
                WatchActivity.partyKeep(type, tid, c.json!!)
                c.copies = runCatching { PartyCheck.copies(code, next) }.getOrNull() ?: c.copies
                c.files = runCatching { PartyCheck.files(code, next) }.getOrNull() ?: c.files
                c.sources = PartyCheck.candidates(next).size
                val st = Party.state
                // (Never over a player's own status: only while the room is shown, or nothing plays.)
                if (st != null && checkKey(st) == c.key && (resumed || NowPlaying.current == null)) {
                    c.copies?.let { Party.copies(tid, it) }
                    if (st.host) decide(st, c)
                    // (Matched again against the same version: the new files may hold it.)
                    c.found = null
                    match(st, c)
                }
                if (!isFinishing) render()
                keepGathering(c, gen, type, tid, code)
            }
        }, "party-gather").start()
    }

    private fun startForEveryone() {
        val st = Party.state ?: return
        val snap = st.snap ?: return
        // (The version this TV just picked: its own command may not have come back from the relay yet.)
        val pick = decided?.takeIf { it.first == snap.title.optString("id") }?.second ?: snap.pick
        startingFor = snap.title.optString("id")
        Party.command(snap.title, pick, false, snap.pos, Party.relayNow() ?: 0, open = true)
        openPlayer(snap.title)
    }

    /** A member's TV (here) opens what the host started; once per start. */
    private fun openIfStarted() {
        val st = Party.state ?: return
        val snap = st.snap ?: return
        if (st.host || !resumed || st.ended != null || !(snap.open || snap.playing)) return
        // (Leave asked "Press OK again": not carried into the film meanwhile; opened once that lapses.)
        if (android.os.SystemClock.elapsedRealtime() < confirmUntil) return
        // (Opened once this TV's check found it; not when its Nightcap has nothing for it.)
        val mine = check?.takeIf { it.key == checkKey(st) }
        if (mine?.empty == true || mine?.found?.copy == PartyMatch.Copy.NONE) return
        if (snap.pick != null && (mine == null || (mine.found == null && !mine.failed))) return
        val key = "${snap.title.optString("id")}"
        if (openedFor == key) return
        openPlayer(snap.title)
    }

    private fun openPlayer(title: JSONObject) {
        // (A second OK while the first is opening: one player.)
        val now = android.os.SystemClock.elapsedRealtime()
        if (now - openedAt < 3_000) return
        openedAt = now
        openedFor = title.optString("id")
        val type = title.optString("type").ifEmpty { if (openedFor!!.contains(':')) "series" else "movie" }
        val link = Party.state?.let { st -> check?.takeIf { it.key == checkKey(st) }?.found?.link }
        startActivity(WatchActivity.intent(this, type, openedFor!!, title.optString("name"),
            title.optString("episode").takeIf { it.isNotEmpty() && it != "null" }, title.optString("art").takeIf { it.isNotEmpty() && it != "null" },
            party = true, partyLink = link))
    }

    // ---------- Building blocks (the app's own styles) ----------

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun text(s: String, sp: Float, face: Typeface?, color: Int) = TextView(this).apply {
        text = s
        setTextSize(TypedValue.COMPLEX_UNIT_SP, sp)
        setTextColor(getColor(color))
        face?.let { typeface = it }
    }

    private fun eyebrow(s: String) = text(s, 8f, null, R.color.muted).apply {
        letterSpacing = 0.18f
        typeface = Typeface.create(typeface, Typeface.BOLD)
    }

    private fun pill(label: String, sp: Float) = text(label, sp, null, R.color.text).apply {
        gravity = Gravity.CENTER
        isFocusable = true
        setPadding(dp(18), 0, dp(18), 0)
        setBackgroundResource(R.drawable.pill_bg)
        setTextColor(getColorStateList(R.color.nav_item_fg))
        typeface = Typeface.create(typeface, Typeface.BOLD)
    }

    private fun chip(label: String, bg: Int, color: Int) = TextView(this).apply {
        text = label
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 8.5f)
        letterSpacing = 0.06f
        setTextColor(color)
        typeface = Typeface.create(typeface, Typeface.BOLD)
        setBackgroundResource(bg)
        setPadding(dp(8), dp(3), dp(8), dp(3))
    }

    companion object {
        private const val EXTRA_MODE = "mode"
        /** A version the room hasn't sent back after this long is sent again. */
        private const val RESEND_MS = 10_000L
        /** A failed ask again (the check's) is asked again after this. */
        private const val AGAIN_AFTER_FAIL_MS = 5_000L
        private const val AGAIN_TRIES = 3
        private const val JOIN_HINT = "It joins when you enter the last digit"
        /** The host picked a title (again): its room checks afresh rather than reuse an old check. */
        private var freshPick = false
        /** (The host) the room's choices for a title, kept across its screens: the party's language (null:
         *  the one most homes have) and "Use my copy instead". */
        private var chosenFor: String? = null
        private var partyLanguage: String? = null
        private var hostsOwn = false

        /** Why a party couldn't start, in words. */
        fun startProblemWords(problem: Party.Problem?): String = when (problem) {
            Party.Problem.BUSY -> "Watch parties are busy. Try again in a minute."
            Party.Problem.TOO_MANY -> "Too many parties were started here this hour. Try again later."
            Party.Problem.SERVER -> "The party server had a problem. Try again in a minute."
            Party.Problem.NO_PARTIES -> "Watch parties aren't set up on this Nightcap server."
            Party.Problem.UNREACHABLE -> "Can't reach the party relay. Make sure it's running, then try again."
            else -> "You're offline. Check your internet, then try again."
        }

        fun join(context: Context): Intent = Intent(context, PartyActivity::class.java).putExtra(EXTRA_MODE, "join")
        fun room(context: Context): Intent = Intent(context, PartyActivity::class.java).putExtra(EXTRA_MODE, "room")
            // (One room on screen: a second pick, or one from the player above it, comes back to it.)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)

        /** "Watch together" on a title: a new party with this title picked (this TV the host), or, when
         *  this TV already hosts one, this title picked in it. Then the party room. */
        fun watchTogether(context: Context, type: String, id: String, name: String, episode: String?, art: String?,
                          poster: String? = null, facts: String? = null, pos: Long = 0, onOpen: () -> Unit = {}) {
            // (An episode picked in the player: the show's poster from the title it came from.)
            val samePoster = Party.state?.snap?.title?.takeIf { it.optString("id").substringBefore(':') == id.substringBefore(':') }
                ?.optString("poster")?.takeIf { it.isNotEmpty() && it != "null" }
            val title = JSONObject().put("kind", "vod").put("id", id).put("type", type).put("name", name)
                .put("episode", episode).put("art", art).put("poster", poster ?: samePoster).put("facts", facts)
            val pickIn = {
                freshPick = true
                Party.command(title, null, false, pos, Party.relayNow() ?: 0, open = false)
                context.startActivity(room(context))
                onOpen()
            }
            val st = Party.state
            // (Not into a live channel's party: nobody changes what it's on; another is a new party.)
            if (st != null && st.ended == null && st.host && !LiveParty.isLive(st.snap?.title)) return pickIn()
            // (Where focus goes back to once the popups below close: what the viewer pressed.)
            val anchor = (context as? android.app.Activity)?.currentFocus
            // (In someone else's party: never left without asking.)
            if (st != null && st.ended == null) {
                (context as? android.app.Activity)?.let { a ->
                    Sheet.show(a, anchor, "You're in a watch party", "Leave it first to start your own.", listOf(
                        Sheet.Action(R.drawable.ic_nav_party, "Open the party") { a.startActivity(room(a)) },
                        Sheet.Action(R.drawable.ic_act_close, "Close") {},
                    ))
                }
                return
            }
            // (A wait the viewer sees and can call off: Cancel, or the answer; Back doesn't leave it running.)
            val waiting = (context as? android.app.Activity)?.let { a ->
                // (Cancel counts the moment it's pressed: an answer landing while the card fades is for nobody.)
                Sheet.show(a, anchor, "Starting the party", "Getting a code for your friends…", listOf(
                    Sheet.Action(R.drawable.ic_act_close, "Cancel") { Party.cancelStart() }.apply { now = true },
                ), busy = true, backCloses = false)
            }
            Party.start { result ->
                waiting?.invoke()
                // (Left, or another screen in front now, e.g. a film started meanwhile.)
                val gone = (context as? android.app.Activity)?.let { it.isFinishing || it.isDestroyed || NightcapApp.resumed !== it } == true
                result.onSuccess {
                    // (The screen it was started from was left meanwhile: no party pops up out of nowhere.)
                    if (gone) { Party.end(); Party.forget() } else pickIn()
                }.onFailure { e ->
                    val problem = (e as? Party.PartyError)?.problem
                    if (problem == Party.Problem.CANCELLED) return@onFailure
                    val words = startProblemWords(problem)
                    val a = (context as? android.app.Activity)?.takeIf { !gone }
                    // (Its screen gone meanwhile: a note for the next one, never a question out of nowhere.)
                    if (a == null) return@onFailure Notice.later("Couldn't start the party. $words")
                    // (Not set up here: nothing to try again.)
                    val again = if (problem == Party.Problem.NO_PARTIES) emptyList()
                        else listOf(Sheet.Action(R.drawable.ic_party_retry, "Try again") {
                            watchTogether(context, type, id, name, episode, art, poster, facts, pos, onOpen)
                        })
                    Sheet.show(a, anchor, "Couldn't start the party", words, again + Sheet.Action(R.drawable.ic_act_close, "Close") {}, lines = 3)
                }
            }
        }
    }
}
