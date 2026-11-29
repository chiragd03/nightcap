import { useEffect } from 'react'
import { fit, titleJson, type Title } from '../party/live'
import { useWatchTogether } from './WatchTogether'

// Watch together on a live channel's player (the TV's LivePlayerActivity.startParty): a party of its own on
// the channel, with Watch together's sheets (in another party, starting, couldn't start). Loaded only when
// it's pressed. [started]: the party began, this browser its host.

export default function LiveTogether({ title, notify, started }: { title: Title; notify: (words: string) => void; started: () => void }) {
  const together = useWatchTogether(notify)
  useEffect(() => {
    const t = fit(title)
    if (!t) return notify("This channel can't be shared")
    void together.go(titleJson(t), started)
  }, [])
  return together.sheet
}
