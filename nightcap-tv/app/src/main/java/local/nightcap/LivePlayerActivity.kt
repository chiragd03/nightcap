package local.nightcap

import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.widget.HorizontalScrollView
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.hls.HlsManifest
import androidx.media3.ui.PlayerView
import coil.load
import org.json.JSONArray
import java.util.concurrent.Executors

/**
 * Watching a channel. While it plays, any key first only brings up its name, the buttons in the
 * middle (Pause, an event's Sources, My channels; Pause focused) and the row's channels at the
 * bottom, so nothing changes unseen. Down goes from the buttons to the row (Left/Right along it, OK
 * watches one, held: My channels), Up back. While it starts the middle shows a turning light; when
 * there's nothing to watch (not on yet, off air) it says so there, with the row up and no buttons.
 * A remote's own play/pause and channel keys work at once. Each channel's streams are tried best first; one that doesn't start within a while counts
 * as failed, and when none plays the server is told (only while the TV's internet works, so a
 * dropped connection never hides a channel).
 *
 * A watch party on a channel (nightcap-party/PROTOCOL.md, "A live channel's party"): Watch together
 * starts one here (this TV the host) and shows its code; a friend's TV opens here in party mode from
 * Join party. Everyone plays the host's links and keeps to the party's moment (LiveSync); nobody
 * changes channel, only the host the source; Pause pauses only this TV. A friend's TV follows: it
 * never asks its own server for the channel nor tells it what played.
 */
@OptIn(UnstableApi::class)
class LivePlayerActivity : TvActivity() {
    private lateinit var view: PlayerView
    private lateinit var info: View
    private lateinit var strip: View
    private lateinit var stripItems: LinearLayout
    private lateinit var stripScroll: HorizontalScrollView
    private var player: ExoPlayer? = null
    private val handler = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()
    private var channels: MutableList<Channel> = mutableListOf()
    private var index = 0
    private var picked = 0
    private var rowTitle = ""
    private var streams: List<LiveStream> = emptyList()
    /** The item playing: the card's own, or, for an event's card, the channel picked. */
    private var member: String? = null
    /** Each profile's last channel of each event, so an event opens on it again. */
    private val picks by lazy { getSharedPreferences("live_channel_picks", MODE_PRIVATE) }
    private var stream = 0
    /** Whether any of this channel's streams could actually be tried (a recipe stream with no handler
     *  can't): if none could, it isn't reported as a failure, so it isn't hidden. */
    private var attempted = false
    private var asProgressive = false
    private var expiresAt = Long.MAX_VALUE
    private var renewed = false
    /** Which play this is: an answer for one we've moved on from is dropped. */
    private var generation = 0
    private var seconds = 0
    private var longPressed = false
    private lateinit var panel: View
    private lateinit var panelItems: LinearLayout
    private lateinit var actPause: View
    private lateinit var actChannel: View
    private lateinit var actStar: View
    /** Whether the row (not the buttons) has the keys. */
    private var inRow = false
    /** Whether the name and buttons are up (keys act on them) or hidden (a key only brings them up). */
    private var shown = false
    private var paused = false
    /** A key whose press only brought the buttons up: its release (and its repeats) do nothing. */
    private var swallowed = -1

    // ---------- Watch party ----------
    private enum class Role { HOST, FRIEND }
    /** In a watch party on this channel: this TV hosts it, or follows a friend's. Null outside one. */
    private var role: Role? = null
    val inParty get() = role != null
    /** This player has been in a party (it says the party's end itself, not the app). */
    var hadParty = false
        private set
    /** A friend's TV whose party has ended: it plays on, on its own, still without its server (the channel
     *  is the host's server's). */
    private var endedFollower = false
    /** Asks nothing of this TV's server about the channel and tells it nothing: a friend's TV. */
    private val follower get() = role == Role.FRIEND || endedFollower
    /** In a party, or a friend's TV after one: no channel row, no channel keys. */
    private val rowOff get() = inParty || endedFollower
    private val speed = LiveSpeed()
    private lateinit var partyViews: LivePartyViews
    private lateinit var actParty: View
    /** The channel as the party shares it: the host's last command (a friend's TV), or what this TV sent (the host's). */
    private var shared: LiveParty.Title? = null
    /** The party's moment (null: the host's stream names none; everyone plays near the live edge), on
     *  screen at relay time [anchorAt]; [anchorN]: the room's number of the command it came in. */
    private var anchor: LiveSync.Moment? = null
    private var anchorAt = 0L
    private var anchorN = 0L
    private val gaps = ArrayList<Long>()
    private var settleUntil = 0L
    /** What this TV last told the party about itself. */
    private var word: LiveParty.Word? = null
    /** (The host) the moment last read on screen and when (relay time): a jump between two is a reset. */
    private var lastRead: Pair<LiveSync.Moment, Long>? = null
    /** (The host) a command is owed: the relay's clock wasn't known yet. */
    private var shareDue = false
    /** Moved to the party's moment since this stream started (or came back after falling behind). */
    private var aligned = false
    private var alignAfterRecovery = false
    private var joiningShown = false
    private var bufferingSince = 0L
    /** Back with nothing on screen: a second Back until then leaves the party. */
    private var backArmedUntil = 0L
    private var backArmedAt = 0L
    /** Who was in the party and here, last seen (for "Maya joined", "Test is away"). */
    private var seen: Map<String, Pair<String, Boolean>>? = null
    private var hostHereSeen = true
    private val partyWatcher = { partyChanged() }

    /** What the middle of the screen is for: the picture, a stream starting, or nothing to watch. */
    private enum class Stage { LOADING, PLAYING, NOTHING }
    private var stage = Stage.LOADING
    /** The buttons are only there while something plays. */
    private val buttonsOn get() = stage == Stage.PLAYING
    private val spin by lazy {
        android.animation.ObjectAnimator.ofFloat(findViewById(R.id.stageSpinner), View.ROTATION, 0f, 360f).apply {
            duration = 900
            repeatCount = android.animation.ValueAnimator.INFINITE
            interpolator = android.view.animation.LinearInterpolator()
        }
    }

    private val hideInfo = Runnable { if (!paused && stage != Stage.NOTHING && panel.visibility != View.VISIBLE) hideControls() }
    private val tooSlow = Runnable { nextStream() }
    /** The channel's stream played this time (so a failure after is a drop, tried again once). */
    private var played = false
    private var reconnected = false
    /** The server was asked again for the channel's streams after none of them played (once a play). */
    private var reasked = false
    /** (The host) playing its own shared links again: one that won't play now isn't the channel's fault. */
    private var replaying = false
    private val calm = Runnable { reconnected = false }
    private val tick = object : Runnable {
        override fun run() {
            if (player?.isPlaying == true) {
                seconds++
                if (seconds >= REPORT_EVERY_S) report()
            }
            handler.postDelayed(this, 1_000)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_live_player)
        window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        view = findViewById(R.id.livePlayer)
        view.useController = false
        info = findViewById(R.id.liveInfo)
        strip = findViewById(R.id.liveStrip)
        stripItems = findViewById(R.id.stripItems)
        stripScroll = findViewById(R.id.stripScroll)
        panel = findViewById(R.id.panel)
        panelItems = findViewById(R.id.panelItems)
        actPause = findViewById(R.id.actPause)
        actChannel = findViewById(R.id.actChannel)
        actStar = findViewById(R.id.actStar)
        actParty = findViewById(R.id.actParty)
        actPause.setOnClickListener { togglePause() }
        actChannel.setOnClickListener { openChannels() }
        actStar.setOnClickListener { toggleFavourite(index) }
        actParty.setOnClickListener { if (inParty) openPartyPanel() else startParty() }
        partyViews = LivePartyViews(this, findViewById(android.R.id.content))
        // (Pause has the focus when the controls next come up.)
        partyViews.onCodeHidden = { actPause.requestFocus() }
        // Focused: its disc lifts and a soft light comes up round it.
        listOf(actPause, actChannel, actStar, actParty).forEach { b ->
            b.setOnFocusChangeListener { v, has ->
                val scale = if (has) 1.14f else 1f
                v.findViewWithTag<View>("disc").animate().scaleX(scale).scaleY(scale).setDuration(240).setInterpolator(Motion.ease).start()
                v.findViewWithTag<View>("halo").animate().alpha(if (has) 1f else 0f).setDuration(240).start()
            }
        }
        Party.watch(partyWatcher)
        if (intent.getBooleanExtra(EXTRA_PARTY, false)) {
            // The party's channel, from its host's command (a friend's TV; the host's, reopened).
            val st = Party.state
            val t = LiveParty.parse(st?.snap?.title)
            if (st == null || st.ended != null || t == null) return finish()
            channels = mutableListOf(hostChannel?.takeIf { st.host && it.id == t.id } ?: channelOf(t))
            index = 0
            role = if (st.host) Role.HOST else Role.FRIEND
            hadParty = true
            speed.fixed = true
            shared = t
            member = t.src
            st.snap?.let { anchorN = it.n; anchor = LiveParty.anchorOf(it.pos, it.seq); anchorAt = it.at }
            seen = st.members.associate { it.id to (it.name to it.here) }
            hostHereSeen = st.hostHere
        } else {
            val list = JSONArray(intent.getStringExtra(EXTRA_CHANNELS) ?: "[]")
            channels = (0 until list.length()).map { Channel.from(list.getJSONObject(it)) }.toMutableList()
            index = intent.getIntExtra(EXTRA_INDEX, 0).coerceIn(0, (channels.size - 1).coerceAtLeast(0))
            rowTitle = intent.getStringExtra(EXTRA_ROW).orEmpty()
        }
        if (channels.isEmpty()) return finish()
        buildStrip()
    }

    override fun onStart() {
        super.onStart()
        if (channels.isEmpty()) return
        player = LiveActivity.player(this, speed).also { p ->
            view.player = p
            p.addListener(object : Player.Listener {
                override fun onPlaybackStateChanged(state: Int) {
                    if (state == Player.STATE_READY && stage == Stage.LOADING) {
                        handler.removeCallbacks(tooSlow)
                        played = true
                        // (Its one retry comes back only after a while playing well: a stream that keeps
                        // dropping moves on to the next.)
                        handler.removeCallbacks(calm)
                        handler.postDelayed(calm, CALM_MS)
                        findViewById<TextView>(R.id.infoState).text = if (paused) "PAUSED" else "LIVE"
                        setStage(Stage.PLAYING)
                        partyReady()
                    } else if (state == Player.STATE_READY && alignAfterRecovery) {
                        // (Back after falling out of the stream's window: to the party's moment, not the live edge.)
                        alignAfterRecovery = false
                        alignNow()
                    }
                }

                override fun onPlayerError(error: PlaybackException) = failedNow(error)

                override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) = showPaused()
            })
        }
        when (role) {
            Role.FRIEND -> {
                shared?.let { follow(it) }
                // (Only when first joining: back from another screen, it just tunes in again.)
                if (!joiningShown) {
                    joiningShown = true
                    val st = Party.state
                    shared?.let { t -> if (st != null) partyViews.showJoining(hostName(), t, st) { Party.leave(); finish() } }
                }
            }
            Role.HOST -> hostTune()
            null -> if (endedFollower) shared?.let { follow(it) } else play(index)
        }
        handler.post(tick)
        if (inParty) handler.post(partyTick)
    }

    override fun onStop() {
        super.onStop()
        // (Still in the party, but not watching: its seat says so; back, it says what it is again.)
        say(LiveParty.Word.AWAY)
        report()
        handler.removeCallbacksAndMessages(null)
        player?.release()
        player = null
    }

    override fun onResume() {
        super.onResume()
        NowPlaying.current = asPlayer
    }

    override fun onDestroy() {
        if (NowPlaying.current === asPlayer) NowPlaying.current = null
        Party.unwatch(partyWatcher)
        if (::partyViews.isInitialized) partyViews.release()
        handler.removeCallbacksAndMessages(null)
        io.shutdown()
        super.onDestroy()
    }

    /** For Play on TV (see NowPlaying). */
    private val asPlayer = object : NowPlaying.Player {
        override fun pauseForQuestion() = (player?.isPlaying == true).also { if (it) player?.pause() }
        override fun carryOn() { player?.play() }
        override fun close() = finish()
    }

    // ---------- Playing ----------

    private fun play(i: Int, pick: String? = null) {
        report()
        index = (i + channels.size) % channels.size
        pick(index)                  // the strip stays on the one playing, however it was changed
        val ch = channels[index]
        member = pick ?: memberOf(ch)
        paused = false
        played = false
        reconnected = false
        reasked = false
        replaying = false
        stage = Stage.LOADING            // (before showInfo, so it doesn't read the last one's state)
        handler.removeCallbacks(tooSlow)
        player?.stop()
        val gen = ++generation
        // (Not on yet, until its start time: then it's tried.)
        if (ch.upcoming && (ch.startsAt ?: Long.MAX_VALUE) > System.currentTimeMillis()) {
            showInfo(ch, "SOON")
            setStage(Stage.NOTHING, "Starts", ch.startsAt?.let { Live.timeText(this, it) } ?: "Later",
                "It isn't on yet. Pick another from the row below.")
            return
        }
        showInfo(ch, "STARTING")
        setStage(Stage.LOADING, "Tuning in")
        val id = member ?: ch.id
        io.execute {
            val got = runCatching { Live.play(id) }
            handler.post {
                if (gen != generation || player == null) return@post
                got.onSuccess { p ->
                    streams = p.streams
                    expiresAt = p.expiresAt
                    renewed = false
                    stream = 0
                    asProgressive = false
                    attempted = false
                    startStream()
                }.onFailure {
                    Log.w(TAG, "Couldn't get the channel's streams", it)
                    handler.removeCallbacks(tooSlow)
                    // (In a party there's no row: offline, it comes back by itself; else Can't play here.)
                    if (inParty) return@post troubleInParty(false)
                    if (it is Live.Gone) return@post gone()
                    findViewById<TextView>(R.id.infoState).text = "NOT PLAYING"
                    setStage(Stage.NOTHING, "Can't connect", "Server not reachable",
                        "Try again in a moment, or pick another from the row below.")
                }
            }
        }
    }

    private fun startStream() {
        val p = player ?: return
        val s = streams.getOrNull(stream) ?: return noneWorked()
        // A recipe stream with no handler installed can't play here: move on, don't count it a failure.
        if (!LiveActivity.setStream(p, this, s, asProgressive)) return nextStream()
        attempted = true
        p.prepare()
        p.playWhenReady = true
        handler.removeCallbacks(tooSlow)
        handler.postDelayed(tooSlow, START_WITHIN_MS)
    }

    private fun failedNow(error: PlaybackException) {
        handler.removeCallbacks(calm)
        // Paused too long, it fell out of what the stream keeps: on again from now.
        if (error.errorCode == PlaybackException.ERROR_CODE_BEHIND_LIVE_WINDOW) {
            player?.run { seekToDefaultPosition(); prepare() }
            // (In a party: once it plays again, to the party's moment.)
            if (inParty) alignAfterRecovery = true
            return
        }
        // The failure code, and the cause's class name only (never its message or any address), so a
        // custom source's error can be told apart (e.g. a timeout vs a 404 vs the source's own type).
        Log.w(TAG, "A live stream failed (${error.errorCodeName}${error.cause?.let { " / ${it.javaClass.simpleName}" } ?: ""})")
        val gone = (error.cause as? HttpDataSource.InvalidResponseCodeException)?.responseCode == 410
        // The playback links expired (they last hours): fresh ones, once, then on as before.
        // (Not a friend's TV: its links are the host's, and its own server isn't asked about the channel.)
        if (!follower && (gone || System.currentTimeMillis() > expiresAt - 60_000) && !renewed) {
            renewed = true
            // (Not on to the next while fresh ones are asked for.)
            handler.removeCallbacks(tooSlow)
            val id = member ?: channels[index].id
            val gen = generation
            io.execute {
                val got = runCatching { Live.play(id) }.getOrNull()
                handler.post {
                    if (gen != generation) return@post
                    if (got == null) return@post nextStream()
                    streams = got.streams
                    expiresAt = got.expiresAt
                    // (Fresh links: from the first again; the server's, not the party's shared ones.)
                    stream = 0
                    replaying = false
                    asProgressive = false
                    attempted = false
                    // (Loading again, so its start is seen: the 15 s limit ends, and a host shares them.)
                    if (stage == Stage.PLAYING) setStage(Stage.LOADING, "Reconnecting")
                    startStream()
                }
            }
            return
        }
        // (In a party, this TV's internet gone: not on to the next link, which the party may not be on; the
        // offline screen, and the party's link again once it's back.)
        if (offlineInParty()) return
        // It was playing and dropped (a short outage at the source): the same stream again, once, before
        // the next (the 15 s start limit still guards it).
        if (played && !reconnected) {
            reconnected = true
            setStage(Stage.LOADING, "Reconnecting")
            return startStream()
        }
        // Said to be HLS but isn't (or the other way round): once more the other way.
        val parsing = error.errorCode in PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED..PlaybackException.ERROR_CODE_PARSING_MANIFEST_UNSUPPORTED
        if (parsing && !asProgressive) {
            asProgressive = true
            if (stage == Stage.PLAYING) setStage(Stage.LOADING, "Reconnecting")
            return startStream()
        }
        nextStream()
    }

    private fun nextStream() {
        if (offlineInParty()) return
        if (stage == Stage.PLAYING) setStage(Stage.LOADING, "Tuning in")     // it stopped: the next stream
        stream++
        asProgressive = false
        startStream()
    }

    /** None of the channel's streams played. */
    private fun noneWorked() {
        handler.removeCallbacks(tooSlow)
        player?.stop()
        val ch = channels[index]
        // (Its addresses may have expired, or the list been read again meanwhile: the server once more,
        // before it's said not to play. In a party, Try again does this.)
        if (!inParty && !follower && attempted && !reasked) return askAgain()
        if (inParty) return troubleInParty(attempted && !played && online() && !follower && !replaying)
        findViewById<TextView>(R.id.infoState).text = "NOT PLAYING"
        setStage(Stage.NOTHING, "Off air", if (attempted) "Not playing right now" else "Can't play on this TV",
            if (endedFollower) "Press Back to leave." else "Pick another from the row below.")
        // Only a real play failure (a stream was tried and the TV is online) hides the channel.
        val id = member ?: ch.id
        // (Not one that played here and then dropped: that's the source's outage, not a dead channel.)
        if (attempted && !played && online() && !follower) io.execute { Live.failed(id) }
    }

    /** None of the channel's streams played: the server asked once more for them, from the first. */
    private fun askAgain() {
        reasked = true
        val id = member ?: channels[index].id
        val gen = generation
        setStage(Stage.LOADING, "Tuning in")
        io.execute {
            val got = runCatching { Live.play(id) }
            handler.post {
                if (gen != generation || player == null) return@post
                val p = got.getOrNull()
                if (got.exceptionOrNull() is Live.Gone) return@post gone()
                // (The same addresses again: they won't play now either.)
                if (p == null || p.streams.isEmpty() || p.streams.map { it.url } == streams.map { it.url }) return@post noneWorked()
                streams = p.streams
                expiresAt = p.expiresAt
                renewed = false
                stream = 0
                asProgressive = false
                attempted = false
                startStream()
            }
        }
    }

    /** The channel isn't on any more: it ended, or its list changed. */
    private fun gone() {
        handler.removeCallbacks(tooSlow)
        player?.stop()
        findViewById<TextView>(R.id.infoState).text = "NOT PLAYING"
        setStage(Stage.NOTHING, "Not on any more", "It has ended, or its list changed",
            "Pick another from the row below.")
    }

    /** In a party with this TV offline: the offline screen (true). */
    private fun offlineInParty(): Boolean {
        if (!inParty || !offline()) return false
        handler.removeCallbacks(tooSlow)
        player?.stop()
        troubleInParty(false)
        return true
    }

    /** Whether the TV's internet works now (a failure then is the channel's, not the connection's). */
    /** Whether the TV has a network with internet at all (not whether it passed the system's check, which
     *  a TV that can't reach that check never does): only without one is it offline in a party. */
    private fun connected(): Boolean {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return false
        val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }

    /** Has this TV passed the system's internet check in this player: then losing it is being offline. */
    private var everValidated = false

    /** Offline in a party: no network with internet; or, on a TV that passes the system's check, failing it
     *  now (the Wi-Fi up, the internet beyond it down). */
    private fun offline(): Boolean {
        if (!connected()) return true
        if (online()) { everValidated = true; return false }
        return everValidated
    }

    private fun online(): Boolean {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return false
        val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
    }

    /** Tells the server how long this channel played since it was last told. */
    private fun report() {
        val s = seconds
        seconds = 0
        if (s < MIN_REPORT_S || channels.isEmpty() || follower) return
        val id = member ?: channels[index].id
        io.takeIf { !it.isShutdown }?.execute { Live.watched(id, s) }
    }

    // ---------- What's on screen ----------

    /** The middle of the screen for [s]: nothing over the picture, a turning light while it starts,
     *  or (nothing to watch) what's up, with the row up and its keys. */
    private fun setStage(s: Stage, eyebrow: String = "", title: String = "", sub: String = "") {
        stage = s
        val box = findViewById<View>(R.id.liveStage)
        box.animate().cancel()
        if (s == Stage.PLAYING) {
            spin.cancel()
            box.animate().alpha(0f).setDuration(250).withEndAction { if (stage == Stage.PLAYING) box.visibility = View.GONE }.start()
        } else {
            findViewById<View>(R.id.stageSpinner).visibility = if (s == Stage.LOADING) View.VISIBLE else View.GONE
            if (s == Stage.LOADING) spin.start() else spin.cancel()
            findViewById<TextView>(R.id.stageEyebrow).text = eyebrow
            findViewById<TextView>(R.id.stageTitle).apply { text = title; visibility = if (title.isEmpty()) View.GONE else View.VISIBLE }
            findViewById<TextView>(R.id.stageSub).apply { text = sub; visibility = if (sub.isEmpty()) View.GONE else View.VISIBLE }
            channels.getOrNull(index)?.let { Live.glow(findViewById(R.id.stageGlow), it.hue, 0x38, 230f, 0.5f, 0.5f, cornerDp = 0f) }
            box.translationY = if (s == Stage.LOADING) 0f else -40 * resources.displayMetrics.density
            box.visibility = View.VISIBLE
            box.animate().alpha(1f).setDuration(250).start()
        }
        when {
            s == Stage.NOTHING -> showControls()          // nothing to watch: the row, with its keys
            shown -> showControls()                       // the buttons come (or go) with it
            s == Stage.PLAYING -> laterHide()             // just started: the name for a while
        }
    }

    private fun showInfo(ch: Channel, state: String) {
        findViewById<TextView>(R.id.infoName).text = ch.name
        // A household's own item: its own line ("Demo League"), and for an event the source playing;
        // a channel: its kind, languages, countries.
        val playing = ch.channels.takeIf { it.size > 1 }?.firstOrNull { it.id == member }?.name
        findViewById<TextView>(R.id.infoMeta).text =
            if (ch.state != null) listOfNotNull(ch.about?.takeIf { it.isNotBlank() }, playing).joinToString("  ·  ") else ch.meta
        findViewById<TextView>(R.id.infoState).text = state
        val mono = findViewById<TextView>(R.id.infoMono)
        val logo = findViewById<ImageView>(R.id.infoLogo)
        mono.text = ch.mono
        mono.visibility = if (ch.logo == null) View.VISIBLE else View.GONE
        logo.setImageDrawable(null)
        ch.logo?.let { logo.load(it) { listener(onError = { _, _ -> mono.visibility = View.VISIBLE }) } }
        Live.glow(findViewById(R.id.infoTint), ch.hue, 0x5C, 60f)
        showButtons()
        showFavourite(ch)
        showPaused()
        info.animate().cancel()
        info.animate().alpha(1f).setDuration(200).start()
        // (The party's notes go lower while the name is up, so they never cover it.)
        if (::partyViews.isInitialized) partyViews.notesLow(true)
    }

    private fun showFavourite(ch: Channel) {
        findViewById<ImageView>(R.id.actStarIcon).apply {
            setImageResource(if (ch.favourite) R.drawable.ic_star else R.drawable.ic_star_outline)
            // The filled star keeps its own gold, focused or not.
            imageTintList = if (ch.favourite) null else getColorStateList(R.color.live_action_fg)
        }
        findViewById<TextView>(R.id.actStarLabel).text = if (ch.favourite) "In My channels" else "My channels"
    }

    /** The name and row up, and the buttons while something plays (they have the keys, Pause first;
     *  else the row has them). Hidden again after a while, not while paused or nothing plays. */
    private fun showControls() {
        if (rowOff) return showPartyControls()
        if (!shown || strip.visibility != View.VISIBLE) {
            pick(index)
            strip.visibility = View.VISIBLE
            strip.animate().cancel()
            strip.animate().alpha(1f).setDuration(220).start()
        }
        shown = true
        handler.removeCallbacks(hideInfo)
        info.animate().cancel()
        info.animate().alpha(1f).setDuration(200).start()
        findViewById<View>(R.id.liveCenter).visibility = if (buttonsOn) View.VISIBLE else View.GONE
        when {
            !buttonsOn -> if (!inRow) { toRow(true); rowForced = true }
            // The row only had the keys because there were no buttons (it was starting): back to them.
            rowForced -> { rowForced = false; toRow(false) }
            !inRow && findViewById<LinearLayout>(R.id.liveActions).focusedChild == null -> firstButton()?.requestFocus()
        }
        showRowKeys()
        if (stage != Stage.NOTHING && !paused) laterHide()
    }

    private fun firstButton() = listOf(actPause, actChannel, actStar, actParty).firstOrNull { it.visibility == View.VISIBLE }

    /** Back to the picture: the buttons and row go; the name too, unless a stream is starting. */
    private fun hideControls() {
        if (stage == Stage.NOTHING) return
        shown = false
        if (inRow) {
            inRow = false
            rowForced = false
            findViewById<LinearLayout>(R.id.liveActions).descendantFocusability = ViewGroup.FOCUS_AFTER_DESCENDANTS
        }
        handler.removeCallbacks(hideInfo)
        findViewById<View>(R.id.liveCenter).visibility = View.GONE
        if (stage == Stage.PLAYING) {
            info.animate().cancel()
            info.animate().alpha(0f).setDuration(400).start()
            partyViews.notesLow(false)
        }
        strip.animate().cancel()
        strip.animate().alpha(0f).setDuration(400).withEndAction { if (!shown) strip.visibility = View.GONE }.start()
        partyViews.strip(null, false)
        unarmBack()
    }

    private fun laterHide() {
        handler.removeCallbacks(hideInfo)
        handler.postDelayed(hideInfo, INFO_FOR_MS)
    }

    /** The row has the keys (Down from the buttons), or the buttons again (Up; only while there are any). */
    private fun toRow(on: Boolean) {
        if (!on && !buttonsOn) return
        if (on && rowOff) return
        inRow = on
        val actions = findViewById<LinearLayout>(R.id.liveActions)
        if (on) {
            lastButton = actions.focusedChild
            actions.descendantFocusability = ViewGroup.FOCUS_BLOCK_DESCENDANTS
            currentFocus?.clearFocus()
        } else {
            actions.descendantFocusability = ViewGroup.FOCUS_AFTER_DESCENDANTS
            (lastButton?.takeIf { it.visibility == View.VISIBLE } ?: firstButton())?.requestFocus()
        }
        pick(index)
        showRowKeys()
    }

    /** What the keys do in the row, while it has them. */
    private fun showRowKeys() {
        findViewById<TextView>(R.id.stripKeys).apply {
            text = "◀▶  Look along the row      OK  Watch" + if (buttonsOn) "      ▲  Back to the buttons" else ""
            visibility = if (inRow) View.VISIBLE else View.INVISIBLE
        }
    }

    private var lastButton: View? = null
    /** The row has the keys only because there were no buttons then (not because Down was pressed). */
    private var rowForced = false

    // ---------- Pause ----------

    private fun togglePause() {
        val p = player ?: return
        if (!buttonsOn) return
        if (inParty) return partyPause(p)
        if (p.playWhenReady) p.pause() else p.play()
        showControls()
    }

    private fun showPaused() {
        paused = player?.playWhenReady == false && buttonsOn
        findViewById<TextView>(R.id.actPauseLabel).text = if (paused) "Play" else "Pause"
        findViewById<ImageView>(R.id.actPauseIcon).setImageResource(if (paused) R.drawable.ic_play else R.drawable.ic_pause)
        if (paused) {
            findViewById<TextView>(R.id.infoState).text = "PAUSED"
            handler.removeCallbacks(hideInfo)
        } else if (buttonsOn) {
            findViewById<TextView>(R.id.infoState).text = "LIVE"
            if (shown) laterHide()
        }
    }

    // ---------- Watch party ----------

    /** The buttons for now: outside a party Pause, an event's Sources, My channels and Watch together; in
     *  one the host's Pause, Sources and Party (with its count), a friend's Pause and Party; a friend's TV
     *  after its party, Pause alone. */
    private fun showButtons() {
        val ch = channels.getOrNull(index) ?: return
        actChannel.visibility = if (ch.channels.size > 1 && !follower) View.VISIBLE else View.GONE
        actStar.visibility = if (rowOff) View.GONE else View.VISIBLE
        // (Watch together only where this server has a relay to start parties on; Party while in one.)
        actParty.visibility = if (endedFollower || (!inParty && !Party.canHost())) View.GONE else View.VISIBLE
        findViewById<TextView>(R.id.actPartyLabel).text = if (inParty) "Party" else "Watch together"
        val count = findViewById<TextView>(R.id.actPartyCount)
        count.visibility = if (inParty) View.VISIBLE else View.GONE
        count.text = maxOf(1, Party.state?.members?.size ?: 1).toString()
        // (A button that went away had the focus: the first one has it now.)
        if (currentFocus?.let { it.visibility != View.VISIBLE } == true) firstButton()?.requestFocus()
    }

    /** The name and buttons up, with no channel row (a party, or a friend's TV after one): in a party the
     *  strip of faces sits where the row was. */
    private fun showPartyControls() {
        shown = true
        handler.removeCallbacks(hideInfo)
        info.animate().cancel()
        info.animate().alpha(1f).setDuration(200).start()
        findViewById<View>(R.id.liveCenter).visibility = if (buttonsOn) View.VISIBLE else View.GONE
        if (buttonsOn && findViewById<LinearLayout>(R.id.liveActions).focusedChild == null) firstButton()?.requestFocus()
        partyViews.strip(Party.state, inParty)
        partyViews.notesLow(true)
        if (stage != Stage.NOTHING && !paused) laterHide()
    }

    private fun hostName(): String = Party.state?.members?.firstOrNull { it.host }?.name?.ifBlank { null } ?: "The host"
    private fun me(): Party.Member? = Party.state?.let { st -> st.members.firstOrNull { it.id == st.me } }

    /** Watch together: a party on this channel, this TV its host; then its code over the channel. */
    private fun startParty() {
        val st = Party.state
        if (st != null && st.ended == null) {
            Sheet.show(this, actParty, "You're in a watch party", "Leave it first to start your own.",
                listOf(Sheet.Action(R.drawable.ic_act_close, "Close") {}))
            return
        }
        if (titleNow() == null) return Notice.show(this, "This channel can't be shared")
        // (A wait the viewer sees and can call off.)
        val waiting = Sheet.show(this, actParty, "Starting the party", "Getting a code for your friends…", listOf(
            Sheet.Action(R.drawable.ic_act_close, "Cancel") { Party.cancelStart() }.apply { now = true },
        ), busy = true, backCloses = false)
        Party.start { result ->
            waiting()
            // (The player was left meanwhile: no party pops up out of nowhere.)
            if (isFinishing || isDestroyed || player == null) { result.onSuccess { Party.end(); Party.forget() }; return@start }
            result.onSuccess { code -> becomeHost(code) }.onFailure { e ->
                val problem = (e as? Party.PartyError)?.problem
                if (problem == Party.Problem.CANCELLED) return@onFailure
                val again = if (problem == Party.Problem.NO_PARTIES) emptyList()
                    else listOf(Sheet.Action(R.drawable.ic_party_retry, "Try again") { startParty() })
                Sheet.show(this, actParty, "Couldn't start the party", PartyActivity.startProblemWords(problem),
                    again + Sheet.Action(R.drawable.ic_act_close, "Close") {}, lines = 3)
            }
        }
    }

    private fun becomeHost(code: String) {
        role = Role.HOST
        hadParty = true
        endedFollower = false
        speed.fixed = true
        hostChannel = channels.getOrNull(index)
        anchor = null
        shared = null
        word = null
        lastRead = null
        Party.state?.let { st -> seen = st.members.associate { it.id to (it.name to it.here) }; hostHereSeen = true }
        hideControls()
        showButtons()
        share(fresh = true)
        say(LiveParty.Word.IN)
        handler.removeCallbacks(partyTick)
        handler.post(partyTick)
        partyViews.showCode(code)
    }

    /** The channel as this TV (the host's) shares it now: the source playing, its streams and the one
     *  playing, made to fit the relay's limit; null when it can't be shared. */
    private fun titleNow(): LiveParty.Title? {
        val ch = channels.getOrNull(index) ?: return null
        if (streams.isEmpty()) return null
        val links = streams.map { LiveParty.Link(it.url, it.hls, it.recipe?.toString()) }
        val meta = findViewById<TextView>(R.id.infoMeta).text.toString()
        return LiveParty.fit(LiveParty.Title(ch.id, ch.name, meta, ch.logo, ch.mono, ch.hue, member ?: ch.id, links,
            stream.coerceIn(0, links.size - 1)))
    }

    /** (The host) sends the party its channel and moment: [fresh], the moment on this TV's screen (a new
     *  link or source, a reset); else the same timeline named afresh (the minute's refresh). */
    private fun share(fresh: Boolean) {
        if (role != Role.HOST) return
        val now = Party.relayNow() ?: run { shareDue = true; return }
        val t = titleNow() ?: return
        val r = read()
        val own = r?.let { LiveSync.momentAt(it.pos, it.windowStart, it.segs) }
        // (The minute's refresh that can't place the party's moment here now: the last one stands.)
        val m = if (fresh || anchor == null) own else LiveParty.refreshed(anchor!!, anchorAt, now, r?.segs.orEmpty()) ?: own ?: return
        val (pos, seq) = LiveParty.posOf(m)
        Party.command(t.toJson(), null, true, pos, now, open = true, seq = seq)
        shared = t
        anchor = m
        anchorAt = now
        shareDue = false
        lastRead = null
        if (fresh) { gaps.clear(); settleUntil = 0L }
    }

    /** What the player shows now: its position, the clock stamp of its time 0 (null without stamps), its
     *  HLS segments (none for other streams) and how far it can go. Null when it has no live window. */
    private class Read(val pos: Long, val windowStart: Long?, val segs: List<LiveSync.Seg>, val durationMs: Long) {
        /** The player's time it can move to: up to a second before the newest it has. */
        val seekable: LongRange? get() = if (durationMs > 1_000) 0L..(durationMs - 1_000) else null
        /** The segments' usual length (0 without segments). */
        val segMs: Long get() = if (segs.isEmpty()) 0 else segs.map { it.durMs }.sorted()[segs.size / 2]
    }

    private fun read(): Read? {
        val p = player ?: return null
        val tl = p.currentTimeline
        if (tl.isEmpty) return null
        val w = tl.getWindow(p.currentMediaItemIndex, Timeline.Window())
        if (!w.isLive) return null
        val segs = (p.currentManifest as? HlsManifest)?.mediaPlaylist?.let { pl ->
            pl.segments.mapIndexed { i, s -> LiveSync.Seg(pl.mediaSequence + i, s.relativeStartTimeUs / 1000, s.durationUs / 1000) }
        }.orEmpty()
        return Read(p.currentPosition, w.windowStartTimeMs.takeIf { it != C.TIME_UNSET }, segs, w.durationMs)
    }

    /** The party's channel from the shared links, the one the host plays first, the others after it if
     *  that one won't play here: a friend's TV (never its own server), or the host's playing its own
     *  shared links again. */
    private fun follow(t: LiveParty.Title) {
        val p = player ?: return
        member = t.src
        partyViews.hideCenter(keep = "joining")
        generation++
        handler.removeCallbacks(tooSlow)
        p.stop()
        streams = LiveParty.order(t.links.size, t.link).map { t.links[it] }
            .map { LiveStream(it.url, it.hls, it.recipe?.let { r -> runCatching { org.json.JSONObject(r) }.getOrNull() }) }
        stream = 0
        replaying = role == Role.HOST
        // (The host keeps its links' real expiry, so they're renewed as outside a party.)
        if (role != Role.HOST) expiresAt = Long.MAX_VALUE
        renewed = false
        asProgressive = false
        attempted = false
        played = false
        reconnected = false
        aligned = false
        paused = false
        partyViews.sticky(null)
        stage = Stage.LOADING
        showInfo(channels[index], "STARTING")
        setStage(Stage.LOADING, "Tuning in")
        if (inParty) say(LiveParty.Word.TUNING)
        startStream()
    }

    /** A stream has started playing here (a party's): the host shares it when it's a new one; every TV
     *  moves to the party's moment. */
    private fun partyReady() {
        if (!inParty) return
        // (Learnt while it plays: whether this TV passes the system's internet check.)
        if (online()) everValidated = true
        if (partyViews.centerKind != "joining") partyViews.hideCenter()
        gaps.clear()
        val now = streams.getOrNull(stream)?.url
        if (role == Role.HOST && (anchor == null && shared == null || shared?.playing?.url != now)) {
            share(fresh = true)
            aligned = true
            say(LiveParty.Word.IN)
            return
        }
        alignNow()
    }

    /** Straight to the party's moment (a stream just started, Play after a pause, back after falling out
     *  of the stream's window); then the joining screen goes. */
    private fun alignNow() {
        val p = player ?: return
        aligned = true
        val now = Party.relayNow()
        val a = anchor
        if (a != null && now != null && !(follower && stream > 0)) {
            val r = read()
            val target = r?.let { LiveSync.target(a, anchorAt, now, it.windowStart, it.segs) }
            val range = r?.seekable
            if (target != null && range != null) {
                p.setPlaybackParameters(PlaybackParameters(1f))
                p.seekTo(target.coerceIn(range.first, range.last))
                settleUntil = android.os.SystemClock.elapsedRealtime() + LiveSync.SETTLE_MS
                gaps.clear()
                lastRead = null
            }
        }
        if (partyViews.centerKind == "joining") handler.postDelayed({ joined() }, 700)
        say(if (follower && stream > 0) LiveParty.Word.OFF else LiveParty.Word.IN)
    }

    /** The joining screen goes once the channel plays at the party's moment. */
    private fun joined() {
        if (partyViews.centerKind != "joining") return
        partyViews.hideCenter()
        val st = Party.state ?: return
        val others = st.members.filter { it.id != st.me }.sortedBy { if (it.host) 0 else 1 }.map { it.name }
        if (others.isNotEmpty()) partyViews.note(me(), "You're in · watching with ${LiveParty.names(others)}")
    }

    /** Every couple of seconds in a party: the host's duties, then this TV to the party's moment, and what
     *  it says of itself when that changed. */
    private val partyTick = object : Runnable {
        override fun run() {
            if (!inParty) return
            check()
            handler.postDelayed(this, CHECK_MS)
        }
    }

    private fun check() {
        val p = player ?: return
        val now = Party.relayNow() ?: return
        if (role == Role.HOST && shareDue && stage == Stage.PLAYING) share(fresh = true)
        if (stage != Stage.PLAYING) return
        val t = android.os.SystemClock.elapsedRealtime()
        if (!p.playWhenReady) {
            // (The host paused: the party's moment is still named afresh, so it doesn't go stale for the others.)
            if (role == Role.HOST && anchor != null && LiveSync.anchorDue(anchorAt, now)) share(fresh = false)
            return say(LiveParty.Word.PAUSED)
        }
        // (Waiting for its stream for a while: its connection.)
        if (p.playbackState == Player.STATE_BUFFERING) {
            // (A stall moves the picture less than the clock: not a reset of the broadcast.)
            lastRead = null
            if (bufferingSince == 0L) bufferingSince = t
            if (t - bufferingSince > 3_000) say(LiveParty.Word.SLOW)
            return
        }
        bufferingSince = 0L
        val r = read()
        if (role == Role.HOST) {
            val m = r?.let { LiveSync.momentAt(it.pos, it.windowStart, it.segs) }
            val last = lastRead
            lastRead = m?.let { it to now }
            // (The broadcast restarted under it (an ad break, the stream restarted): a new moment from this
            // screen. Not just after a seek of its own, which jumps too.)
            if (m != null && last != null && t >= settleUntil && now - last.second <= 3 * CHECK_MS &&
                LiveSync.isReset(last.first, m, now - last.second, r!!.segMs))
                return share(fresh = true)
            if (anchor != null && LiveSync.anchorDue(anchorAt, now)) share(fresh = false)
        }
        // (Its own link, not the party's: the numbers aren't the party's; it plays near the live edge.)
        if (follower && stream > 0) return say(LiveParty.Word.OFF)
        val a = anchor ?: return say(LiveParty.Word.IN)
        if (r == null) return say(LiveParty.Word.IN)
        val target = LiveSync.target(a, anchorAt, now, r.windowStart, r.segs) ?: return say(LiveParty.Word.OFF)
        gaps += r.pos - target
        while (gaps.size > 3) gaps.removeAt(0)
        val act = LiveSync.decide(gaps, target, r.seekable, true, t < settleUntil)
        when (act) {
            is LiveSync.Action.Rate -> if (p.playbackParameters.speed != act.rate) p.setPlaybackParameters(PlaybackParameters(act.rate))
            is LiveSync.Action.Seek -> {
                p.setPlaybackParameters(PlaybackParameters(1f))
                p.seekTo(act.to)
                settleUntil = t + LiveSync.SETTLE_MS
                gaps.clear()
                lastRead = null
            }
            LiveSync.Action.Nothing -> return
            else -> if (p.playbackParameters.speed != 1f) p.setPlaybackParameters(PlaybackParameters(1f))
        }
        say(LiveParty.wordFor(act))
    }

    /** Tells the party this TV's word, only when it changed (the relay's budget). */
    private fun say(w: LiveParty.Word) {
        if (!inParty || w == word) return
        word = w
        Party.status(LiveParty.status(w))
    }

    /** Pause pauses only this TV; Play goes back to everyone, at the party's moment. */
    private fun partyPause(p: ExoPlayer) {
        if (p.playWhenReady) {
            p.pause()
            p.setPlaybackParameters(PlaybackParameters(1f))
            partyViews.sticky("Paused just for you · Play takes you back to everyone")
            say(LiveParty.Word.PAUSED)
        } else {
            partyViews.sticky(null)
            p.play()
            alignNow()
            partyViews.note(me(), "Back with everyone", 3_000)
        }
        showControls()
    }

    /** None of the channel's streams play on this TV, in a party: this TV offline (it comes back by
     *  itself), else Can't play here. [report]: the host's own server is told, as outside a party. */
    private fun troubleInParty(report: Boolean) {
        val st = Party.state ?: return
        // (Its name and look for the screen: what the party shares, else the channel as this TV has it.)
        val t = shared ?: channels.getOrNull(index)?.let { LiveParty.Title(it.id, it.name, "", it.logo, it.mono, it.hue, it.id, emptyList(), 0) } ?: return
        hideControls()
        stage = Stage.NOTHING
        spin.cancel()
        findViewById<View>(R.id.liveStage).visibility = View.GONE
        if (report) member?.let { id -> io.execute { Live.failed(id) } }
        // (The host's new pick won't play: back to the source the party is on, which played.)
        val was = shared
        if (role == Role.HOST && was != null && member != was.src) {
            val names = channels.getOrNull(index)?.channels.orEmpty()
            val bad = names.firstOrNull { it.id == member }?.name ?: "That source"
            val back = names.firstOrNull { it.id == was.src }?.name
            partyViews.note(null, "$bad won't play · back to ${back ?: "the last one"}", 5_000)
            return follow(was)
        }
        val leave = { if (role == Role.HOST) Party.end() else Party.leave(); finish() }
        if (offline()) {
            say(LiveParty.Word.TUNING)
            partyViews.showOffline(hostName(), st, leave)
            handler.removeCallbacks(backOnline)
            handler.postDelayed(backOnline, 5_000)
        } else {
            say(LiveParty.Word.CANT)
            partyViews.showCantPlay(hostName(), t, st, { tryAgain() }, leave)
        }
    }

    private val backOnline = object : Runnable {
        override fun run() {
            if (!inParty || partyViews.centerKind != "offline") return
            if (!offline()) backAgain() else handler.postDelayed(this, 5_000)
        }
    }

    /** Try again on Can't play here: the host asks its server afresh (the shared links didn't play; new
     *  ones are shared, and the others tune in to them); a friend's TV the shared links again. */
    private fun tryAgain() {
        partyViews.hideCenter()
        if (role == Role.HOST) { say(LiveParty.Word.TUNING); play(index, member) } else shared?.let { follow(it) }
    }

    /** Online again: the party's links again. */
    private fun backAgain() {
        partyViews.hideCenter()
        if (role == Role.HOST) hostTune() else shared?.let { follow(it) }
    }

    /** (The host) its source again: the links it shared, so the party's link stays the same (a new ask
     *  of its server could give new addresses, and every friend's TV would tune in again); its server
     *  only for a source not shared yet. */
    private fun hostTune() {
        val t = shared
        if (t != null && t.src == member) follow(t) else play(index, member)
    }

    /** The Party panel, top right (the controls go: it's the one thing on screen). */
    private fun openPartyPanel() {
        val st = Party.state ?: return
        hideControls()
        partyViews.showPanel(st) {
            partyViews.hidePanel()
            if (st.host) Party.end() else Party.leave()
        }
    }

    /** Keys a party takes first: its screens and cards, Back with nothing on screen (a second Back leaves
     *  the party), the row's keys (none in a party). Null: the player's own handling. */
    private fun partyKey(event: KeyEvent): Boolean? {
        val code = event.keyCode
        val down = event.action == KeyEvent.ACTION_DOWN
        val back = code == KeyEvent.KEYCODE_BACK
        if (partyViews.centerShown) {
            if (back) {
                if (!down) when (partyViews.centerKind) {
                    "joining" -> { Party.leave(); finish() }
                    else -> partyViews.pressLeave()
                }
                return true
            }
            return super.dispatchKeyEvent(event)
        }
        if (partyViews.codeShown) {
            // (It has only Hide: OK and Back hide it, wherever the focus is; the arrows go nowhere, so
            // nothing hidden behind it is ever pressed.)
            return when (code) {
                KeyEvent.KEYCODE_BACK, KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                    if (!down) partyViews.codeKey()
                    true
                }
                KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN, KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT -> true
                else -> null
            }
        }
        if (partyViews.panelShown) {
            if (back) { if (!down) partyViews.hidePanel(); return true }
            return super.dispatchKeyEvent(event)
        }
        if (!inParty || panel.visibility == View.VISIBLE) return null
        // (Any other key: the hint goes, and the party carries on.)
        if (!back) {
            if (down && backArmedUntil != 0L) unarmBack()
            if (code == KeyEvent.KEYCODE_DPAD_DOWN && shown) return true
            return null
        }
        if (down) return true
        val t = android.os.SystemClock.elapsedRealtime()
        if (t < backArmedUntil) {
            if (t - backArmedAt < Party.CONFIRM_GAP_MS) return true
            if (role == Role.HOST) Party.end() else Party.leave()
            finish()
            return true
        }
        if (!shown) {
            showControls()
            backArmedUntil = t + 4_000
            backArmedAt = t
            partyViews.hint(true)
            handler.removeCallbacks(unarm)
            handler.postDelayed(unarm, 4_000)
            return true
        }
        hideControls()
        return true
    }

    private val unarm = Runnable { unarmBack() }

    private fun unarmBack() {
        backArmedUntil = 0L
        if (::partyViews.isInitialized) partyViews.hint(false)
    }

    /** The party changed: its end, who came and went, the host's command (a new source, a new moment). */
    private fun partyChanged() {
        // (Not in a party: Watch together follows the server's settings, which may have just changed.)
        if (!inParty) return showButtons()
        val st = Party.state
        if (st == null || st.ended != null) return partyOver(st)
        events(st)
        st.snap?.let(::takeSnap)
        findViewById<TextView>(R.id.actPartyCount).text = maxOf(1, st.members.size).toString()
        if (shown) partyViews.strip(st, true)
        if (partyViews.panelShown) partyViews.refreshPanel(st)
    }

    private fun events(st: Party.State) {
        val now = st.members.associate { it.id to (it.name to it.here) }
        val before = seen
        seen = now
        if (before != null) {
            st.members.filter { it.id != st.me && before[it.id] == null }.forEach { partyViews.note(it, "${it.name} joined") }
            before.filterKeys { id -> st.members.none { it.id == id } }.forEach { (_, v) -> partyViews.note(null, "${v.first} left") }
        }
        // The host away and back (a friend's TV): the party carries on without it.
        if (!st.host && st.hostHere != hostHereSeen) {
            hostHereSeen = st.hostHere
            val h = st.members.firstOrNull { it.host }
            if (st.hostHere) partyViews.note(h, "${hostName()} is back")
            else partyViews.note(h, "${hostName()} is away · The party carries on", 6_000)
        }
    }

    /** The host's command: a friend's TV follows a new link or source at once; a new moment is just
     *  kept (the next check moves to it). */
    private fun takeSnap(snap: Party.Snap) {
        if (snap.n <= anchorN) return
        anchorN = snap.n
        val t = LiveParty.parse(snap.title) ?: return
        if (role != Role.FRIEND) return
        val before = shared
        shared = t
        anchor = LiveParty.anchorOf(snap.pos, snap.seq)
        anchorAt = snap.at
        gaps.clear()
        if (t.meta != before?.meta) {
            channels[index] = channelOf(t)
            findViewById<TextView>(R.id.infoMeta).text = t.meta
        }
        if (before == null || before.playing.url != t.playing.url || before.src != t.src) {
            if (before != null && before.src != t.src)
                partyViews.note(Party.state?.members?.firstOrNull { it.host }, "${hostName()} changed the source · your TV did too")
            if (player != null && partyViews.centerKind != "offline") follow(t)
        }
    }

    /** The party is over for this TV (ended, or left): it plays on, on its own. The host's player is as
     *  outside a party again; a friend's keeps the channel, and Back leaves. */
    private fun partyOver(st: Party.State?) {
        val wasHost = role == Role.HOST
        val hostName = hostName()
        val host = st?.members?.firstOrNull { it.host }
        role = null
        endedFollower = !wasHost
        speed.fixed = false
        player?.setPlaybackParameters(PlaybackParameters(1f))
        handler.removeCallbacks(partyTick)
        handler.removeCallbacks(backOnline)
        word = null
        unarmBack()
        partyViews.hidePanel()
        partyViews.hideCode()
        partyViews.sticky(null)
        partyViews.strip(null, false)
        when (st?.ended) {
            null, "left" -> {}
            "host" -> if (!wasHost) partyViews.note(host, "$hostName ended the party · You keep watching")
            else -> partyViews.note(null, "The watch party has ended · You keep watching")
        }
        val kind = partyViews.centerKind
        if (kind == "joining") return finish()
        if (kind != null) {
            partyViews.hideCenter()
            if (!wasHost) return finish()
            // (The host's TV couldn't play it: as outside a party.)
            setStage(Stage.NOTHING, "Off air", "Can't play on this TV", "Pick another from the row below.")
        }
        if (st?.ended != null) Party.forget()
        showButtons()
        if (shown) { hideControls(); showControls() }
    }

    // ---------- An event's channels ----------

    /** The event's channels in a panel popped up from its Channel button, the one playing ticked. */
    private fun openChannels() {
        val ch = channels.getOrNull(index) ?: return
        if (ch.channels.size < 2 || follower) return
        panelItems.removeAllViews()
        var chosen: View? = null
        ch.channels.forEach { m ->
            val v = layoutInflater.inflate(R.layout.panel_item, panelItems, false)
            v.findViewById<TextView>(R.id.tick).text = if (m.id == member) "✓" else ""
            v.findViewById<TextView>(R.id.label).text = m.name
            v.setOnClickListener {
                closeChannels()
                if (m.id == member) return@setOnClickListener
                picks.edit().putString(pickKey(ch), m.id).apply()
                play(index, m.id)
            }
            if (m.id == member) chosen = v
            panelItems.addView(v)
        }
        handler.removeCallbacks(hideInfo)
        // Just above the button, left edges lined up.
        val root = panel.parent as View
        val at = IntArray(2).also { actChannel.getLocationInWindow(it) }
        val from = IntArray(2).also { root.getLocationInWindow(it) }
        val dp = resources.displayMetrics.density
        (panel.layoutParams as android.widget.FrameLayout.LayoutParams).apply {
            leftMargin = (at[0] - from[0]).coerceAtMost(root.width - (300 * dp).toInt() - (24 * dp).toInt())
            bottomMargin = root.height - (at[1] - from[1]) + (10 * dp).toInt()
            topMargin = (28 * dp).toInt()
        }
        panel.requestLayout()
        panel.alpha = 0f
        panel.visibility = View.VISIBLE
        panel.animate().alpha(1f).setDuration(180).start()
        findViewById<android.widget.ScrollView>(R.id.panelScroll).scrollTo(0, 0)
        (chosen ?: panelItems.getChildAt(0))?.requestFocus()
    }

    private fun closeChannels() {
        panel.visibility = View.GONE
        actChannel.requestFocus()
        laterHide()
    }

    /** The channel an event's card opens on: this profile's last pick, else its first. */
    private fun memberOf(ch: Channel): String {
        if (ch.channels.size < 2) return ch.id
        val last = picks.getString(pickKey(ch), null)
        return ch.channels.firstOrNull { it.id == last }?.id ?: ch.channels[0].id
    }

    private fun pickKey(ch: Channel) = "${Profiles.current()?.id}:${ch.id}"

    private fun buildStrip() {
        findViewById<TextView>(R.id.stripTitle).text = rowTitle
        val dp = resources.displayMetrics.density
        stripItems.removeAllViews()
        channels.forEach { ch ->
            val tileView = Live.inflate(stripItems)
            tileView.isFocusable = false
            tileView.layoutParams = LinearLayout.LayoutParams((118 * dp).toInt(), LinearLayout.LayoutParams.WRAP_CONTENT)
                .apply { marginEnd = (10 * dp).toInt() }
            tileView.findViewById<View>(R.id.channelTile).layoutParams.height = (66 * dp).toInt()
            Live.bind(tileView, ch)
            tileView.findViewById<ImageView>(R.id.channelLogo).setPadding((24 * dp).toInt(), (15 * dp).toInt(), (24 * dp).toInt(), (15 * dp).toInt())
            tileView.findViewById<TextView>(R.id.channelMono).textSize = 21f
            stripItems.addView(tileView)
        }
    }

    private fun pick(i: Int) {
        picked = (i + channels.size) % channels.size
        val dp = resources.displayMetrics.density
        for (n in 0 until stripItems.childCount) {
            val v = stripItems.getChildAt(n)
            val on = n == picked
            v.isSelected = on
            // The row has the keys: the picked one lifts; else the one playing just stands out.
            Motion.focus(v, on && inRow, 1.1f)
            v.findViewById<TextView>(R.id.channelName).setTextColor(getColor(if (on) R.color.text else R.color.muted))
            v.alpha = if (on) 1f else 0.55f
        }
        findViewById<TextView>(R.id.stripTitle).text = "$rowTitle  ·  ${picked + 1} of ${channels.size}"
        val v = stripItems.getChildAt(picked) ?: return
        val scroll = {
            val x = (v.left - 120 * dp).toInt().coerceAtLeast(0)
            // Hidden: straight there (a glide only runs while it's drawn).
            if (shown) stripScroll.smoothScrollTo(x, 0) else stripScroll.scrollTo(x, 0)
        }
        // Not laid out yet (the strip's first showing): once it is.
        if (v.isLaidOut) stripScroll.post { scroll() }
        else v.addOnLayoutChangeListener(object : View.OnLayoutChangeListener {
            override fun onLayoutChange(view: View, l: Int, t: Int, r: Int, b: Int, ol: Int, ot: Int, or: Int, ob: Int) {
                view.removeOnLayoutChangeListener(this)
                stripScroll.post { scroll() }
            }
        })
    }

    private fun toggleFavourite(i: Int) {
        val ch = channels[i]
        val on = !ch.favourite
        io.execute {
            val ok = Live.favourite(ch.id, on)
            handler.post {
                if (isDestroyed) return@post
                if (ok) {
                    channels[i] = ch.copy(favourite = on)
                    if (i == index) showFavourite(channels[i])
                    Motion.refresh(actStar)
                    stripItems.getChildAt(i)?.let { Live.bind(it, channels[i]) }
                }
                Notice.show(this, if (!ok) "Couldn't save that. Try again." else if (on) "Added to My channels" else "Taken out of My channels")
            }
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        // Play on TV is asking something over the picture: its keys are its own.
        if (Sheet.open) return super.dispatchKeyEvent(event)
        val down = event.action == KeyEvent.ACTION_DOWN
        val first = down && event.repeatCount == 0
        val code = event.keyCode
        if (code == swallowed) {
            if (!down) swallowed = -1
            return true
        }
        partyKey(event)?.let { return it }
        when (code) {
            // The remote's own keys say what they do: at once.
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_MEDIA_PLAY, KeyEvent.KEYCODE_MEDIA_PAUSE -> {
                if (first) {
                    val p = player
                    if (p != null && (code == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE || p.playWhenReady != (code == KeyEvent.KEYCODE_MEDIA_PLAY))) togglePause()
                    else showControls()
                }
                return true
            }
            KeyEvent.KEYCODE_CHANNEL_UP, KeyEvent.KEYCODE_CHANNEL_DOWN -> {
                // (Nobody changes channel in a party; a friend's TV after one has only this one.)
                if (rowOff) return true
                // (An open channel panel was the last one's: it goes.)
                if (first && panel.visibility == View.VISIBLE) closeChannels()
                if (first) play(index + if (code == KeyEvent.KEYCODE_CHANNEL_UP) 1 else -1)
                return true
            }
        }
        if (panel.visibility == View.VISIBLE) {
            if (code == KeyEvent.KEYCODE_BACK) {
                if (!down) closeChannels()
                return true
            }
            return super.dispatchKeyEvent(event)
        }
        if (!shown || (rowOff && stage == Stage.NOTHING)) {
            if (code == KeyEvent.KEYCODE_BACK) return super.dispatchKeyEvent(event)
            // Hidden: a key only brings up the name, buttons and row, so nothing changes unseen.
            if (first) {
                swallowed = code
                showControls()
            }
            return true
        }
        if (stage != Stage.NOTHING && !paused) laterHide()
        if (inRow) return rowKey(event)
        when (code) {
            KeyEvent.KEYCODE_DPAD_DOWN -> {
                if (first) { toRow(true); rowForced = false }
                return true
            }
            KeyEvent.KEYCODE_DPAD_UP -> return true
            KeyEvent.KEYCODE_BACK -> {
                if (!down) hideControls()
                return true
            }
        }
        return super.dispatchKeyEvent(event)
    }

    /** Keys while the row has them: Left/Right along it, OK watches one (held: My channels), Up and
     *  Back to the buttons (no buttons: Back hides the row, or leaves when there's nothing to watch). */
    private fun rowKey(event: KeyEvent): Boolean {
        val down = event.action == KeyEvent.ACTION_DOWN
        when (event.keyCode) {
            KeyEvent.KEYCODE_DPAD_UP -> if (down && event.repeatCount == 0) toRow(false)
            KeyEvent.KEYCODE_BACK -> {
                if (stage == Stage.NOTHING) return super.dispatchKeyEvent(event)
                if (!down) { if (buttonsOn) toRow(false) else hideControls() }
            }
            KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT -> {
                if (down) {
                    rowForced = false        // looking along it now: stay there when it starts
                    pick(picked + if (event.keyCode == KeyEvent.KEYCODE_DPAD_RIGHT) 1 else -1)
                }
            }
            KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                if (down) {
                    if (event.repeatCount == 0) longPressed = false
                    else if (!longPressed && event.isLongPress) {
                        longPressed = true
                        val at = picked
                        handler.removeCallbacks(hideInfo)
                        Live.myChannelsSheet(this, stripItems.getChildAt(at), channels[at]) { toggleFavourite(at) }
                    }
                } else if (longPressed) {
                    if (stage != Stage.NOTHING) laterHide()     // (the menu had the keys)
                } else if (picked != index || stage == Stage.NOTHING) {
                    // (The same one, not playing: OK tries it again.)
                    play(picked)             // (the strip follows it: play() puts it on the one playing)
                }
            }
        }
        return true
    }

    companion object {
        private const val TAG = "Nightcap"
        private const val EXTRA_CHANNELS = "channels"
        private const val EXTRA_INDEX = "index"
        private const val EXTRA_ROW = "row"
        private const val EXTRA_PARTY = "party"
        /** How often a TV in a party checks it's at the party's moment. */
        private const val CHECK_MS = 2_000L
        /** (A TV's party) the channel the host started it on, with its event's sources: a host's player
         *  reopened from the side menu has them again. */
        private var hostChannel: Channel? = null
        /** A stream that hasn't started by then counts as failed: the next one is tried. */
        private const val START_WITHIN_MS = 15_000L
        private const val CALM_MS = 30_000L
        private const val INFO_FOR_MS = 4_000L
        private const val REPORT_EVERY_S = 60
        private const val MIN_REPORT_S = 5

        fun intent(context: Context, channels: List<Channel>, index: Int, row: String): Intent =
            Intent(context, LivePlayerActivity::class.java)
                .putExtra(EXTRA_CHANNELS, JSONArray(channels.map { it.toJson() }).toString())
                .putExtra(EXTRA_INDEX, index).putExtra(EXTRA_ROW, row)

        /** The party's channel, in party mode (a friend's TV; or the host's, back from another screen). */
        fun partyIntent(context: Context): Intent = Intent(context, LivePlayerActivity::class.java).putExtra(EXTRA_PARTY, true)

        /** A channel as a party shares it (a friend's TV has only this of it). */
        private fun channelOf(t: LiveParty.Title) = Channel(t.id, t.name, t.logo, t.mono, t.hue, "", "", emptyList(), emptyList(),
            favourite = false, state = "live", about = t.meta.ifBlank { null })
    }
}
