package local.nightcap

import android.app.Activity
import android.app.Application
import android.os.Bundle
import coil.ImageLoader
import coil.ImageLoaderFactory
import coil.disk.DiskCache
import coil.memory.MemoryCache

class NightcapApp : Application(), ImageLoaderFactory {
    override fun onCreate() {
        super.onCreate()
        Server.init(this)
        Profiles.init(this)
        Party.init(this)
        // A friend in a party who isn't on its screen (browsing Home, say) is taken to it when the host
        // starts, and told when the party ends.
        Party.watch(::partyChanged)
        // Just restarted after the player crashed: reopen it over the screen Android brings back.
        var rescue = PlayerRescue.pending(this)
        registerActivityLifecycleCallbacks(object : ActivityLifecycleCallbacks {
            override fun onActivityResumed(activity: Activity) {
                front = activity.javaClass
                resumedRef = java.lang.ref.WeakReference(activity)
                rescue?.let { if (activity !is WatchActivity) activity.startActivity(it) }
                rescue = null
                // A note left for later ("Couldn't play this link"): on whichever screen comes up next
                // (not over a player).
                if (activity !is WatchActivity && activity !is PlayerActivity && activity !is LivePlayerActivity)
                    Notice.showPending(activity)
                Inbox.resumed(activity)
            }
            override fun onActivityCreated(activity: Activity, state: Bundle?) = Unit
            override fun onActivityStarted(activity: Activity) { visible++ }
            override fun onActivityPaused(activity: Activity) {
                if (resumedRef?.get() === activity) resumedRef = null
            }
            override fun onActivityStopped(activity: Activity) { visible-- }
            override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit
            override fun onActivityDestroyed(activity: Activity) = Unit
        })
    }

    /** The title last seen started (open) in the party, and the end last told. */
    private var openSeen: String? = null
    private var endTold: String? = null

    private fun partyChanged() {
        val st = Party.state ?: return
        val a = resumed
        // (A player playing on its own isn't the party's: its viewer is told, not taken away.)
        val ended = st.ended
        // (A party's player says the end itself, in its own toast: not said twice.)
        val onPartyScreen = a is PartyActivity || (a is WatchActivity && (a.withParty || (ended != null && a.hadParty))) ||
            (a is LivePlayerActivity && (a.inParty || (ended != null && a.hadParty)))
        if (ended != null) {
            openSeen = null
            val key = "${st.code}|$ended"
            // (Not told on the TV that ended or left it itself.)
            if (endTold != key && ended != "left" && !(ended == "host" && st.host)) {
                endTold = key
                val words = when (ended) {
                    "host" -> "The host ended the watch party."
                    "unreachable" -> "Couldn't reach the watch party."
                    else -> "The watch party has ended."
                }
                if (a == null) Notice.later(words) else if (!onPartyScreen) Notice.show(a, words)
            }
            return
        }
        val snap = st.snap
        val started = snap?.takeIf { it.open }?.title?.optString("id")
        if (started == null) { openSeen = null; return }
        if (openSeen == started) return
        openSeen = started
        if (st.host || onPartyScreen) return
        // (Watching something else in any of Nightcap's players, or Nightcap not in front: told, not taken
        // away from it.)
        val hostName = st.members.firstOrNull { it.host }?.name ?: "The host"
        val words = "$hostName started the watch party. Open Party in the side menu to join in."
        when {
            a == null -> Notice.later(words)
            a is WatchActivity || a is PlayerActivity || a is LivePlayerActivity -> Notice.show(a, words)
            else -> a.startActivity(PartyActivity.room(a))
        }
    }

    companion object {
        /** The Nightcap screen last in front (it stays set while the TV sleeps). */
        @Volatile var front: Class<*>? = null

        private var resumedRef: java.lang.ref.WeakReference<Activity>? = null

        /** Nightcap screens on screen (started), in front or under a TV panel (its settings, voice search). */
        @Volatile var visible = 0

        /** The Nightcap screen in front right now, if Nightcap is. */
        val resumed: Activity? get() = resumedRef?.get()
    }

    // Posters are cached on disk so a cold start draws the last screen without the network.
    override fun newImageLoader(): ImageLoader = ImageLoader.Builder(this)
        .okHttpClient(Feed.http)
        .crossfade(false)
        .allowRgb565(true)
        .respectCacheHeaders(false)
        .memoryCache { MemoryCache.Builder(this).maxSizePercent(0.2).build() }
        .diskCache { DiskCache.Builder().directory(cacheDir.resolve("images")).maxSizeBytes(200L * 1024 * 1024).build() }
        .build()
}
