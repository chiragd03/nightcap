import { useEffect, useState, useSyncExternalStore } from 'react'
import { beforeSignOut, device, onIdentityChange } from '../api'
import { useNavigate } from 'react-router-dom'
import { clearNotice, pendingNotice, pendingRoom, signedOutBy, takeNotice, takeRoom, watchNotice } from '../appNotice'
import { playerOpen } from '../appUpdate'
import { writing } from '../waking'
import { useNotice } from './Notice'

// (A notice still waiting to be said isn't said to whoever signs in next.)
// (Signing out here; this browser signed out in another tab; or its key dropped.)
beforeSignOut(() => { clearNotice(); return Promise.resolve() })
onIdentityChange(() => { if (!device.get()) clearNotice() })
if (typeof window !== 'undefined') addEventListener('storage', e => { if (e.storageArea === localStorage && signedOutBy(e)) clearNotice() })

// The app's own notice (appNotice.ts), said in the corner once the tab is shown, whatever page is open.
export default function AppNotice() {
  const text = useSyncExternalStore(watchNotice, pendingNotice)
  const [shown, setShown] = useState(() => document.visibilityState === 'visible')
  useEffect(() => {
    const seen = () => setShown(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', seen)
    return () => document.removeEventListener('visibilitychange', seen)
  }, [])
  const [node, show] = useNotice()
  useEffect(() => {
    if (!text || !shown) return
    takeNotice()
    show(text)
  }, [text, shown, show])
  // The watch party's host started: its room opens (as on a TV), unless a player is on screen or the
  // viewer is in the middle of something; then they're told.
  const room = useSyncExternalStore(watchNotice, pendingRoom)
  const navigate = useNavigate()
  useEffect(() => {
    if (!room || !shown) return
    takeRoom()
    const busy = playerOpen() || writing() > 0 || !!document.querySelector('[role="dialog"], [role="menu"], form.pin')
    if (busy) show(room)
    else navigate('/party')
  }, [room, shown, show, navigate])
  return node
}
