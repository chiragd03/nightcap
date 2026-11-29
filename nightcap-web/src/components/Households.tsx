import { useEffect, useState } from 'react'
import * as api from '../api'
import Icon from './Icon'
import './Households.css'

// "Households on this browser": each household this browser has joined, the one this tab uses marked; a
// click switches to another (as a sign-in change: a watch party is left first), × leaves one (asked first:
// its key stops working there). [join]: "Join another household" too.

/** A household's name as listed ("Household joined earlier": one joined before they were kept by name). */
export const householdName = (h: { name: string | null }) => h.name ?? 'Household joined earlier'

export default function Households({ join = false, hideAlone = true }: { join?: boolean; hideAlone?: boolean }) {
  const [list, setList] = useState(api.myHouseholds)
  const [asking, setAsking] = useState<string>()
  const [busy, setBusy] = useState(false)
  useEffect(() => api.onIdentityChange(() => setList(api.myHouseholds())), [])
  if (hideAlone && list.length < 2 && !join) return null
  if (!list.length && !join) return null

  const run = (job: Promise<unknown>, then: () => void) => {
    setBusy(true)
    job.then(() => { setBusy(false); setAsking(undefined); setList(api.myHouseholds()); then() }, () => setBusy(false))
  }
  const pick = (h: (typeof list)[number]) => {
    if (h.active || busy) return
    // (Its profile, if one was chosen there: Home; else Who's watching.)
    run(api.switchHousehold(h.id), () => api.reloadAt(h.profile ? '/' : '/profiles'))
  }
  const gone = asking ? list.find(h => h.id === asking) : undefined
  return (
    <section className="hh" aria-label="Households on this browser">
      <span className="eyebrow hh-title">Households on this browser</span>
      {gone ? (
        <div className="hh-ask" role="dialog" aria-label={`Leave ${householdName(gone)}?`}>
          <span>Leave {householdName(gone)}? This browser's sign-in there stops working; the household's admin can invite it again.</span>
          <button className="hh-btn danger" disabled={busy} onClick={() => run(api.leaveHousehold(gone.id), () => { if (gone.active) api.reloadAt('/') })}>Leave</button>
          <button className="hh-btn" disabled={busy} onClick={() => setAsking(undefined)}>Keep</button>
        </div>
      ) : (
        <div className="hh-list">
          {list.map(h => (
            <span key={h.id} className={`hh-item${h.active ? ' on' : ''}`}>
              <button className="hh-pick" disabled={busy} aria-current={h.active ? 'true' : undefined} onClick={() => pick(h)}>
                <Icon name="nav_home" size={16} /> {householdName(h)}{h.active ? <small>This tab</small> : null}
              </button>
              <button className="hh-x" disabled={busy} aria-label={`Leave ${householdName(h)}`} onClick={() => setAsking(h.id)}><Icon name="act_close" size={14} /></button>
            </span>
          ))}
          {join && list.some(h => h.active) && (
            <button className="hh-pick hh-add" disabled={busy} onClick={() => run(api.joinAnother(), () => api.reloadAt('/'))}>
              <Icon name="add" size={16} /> Join another household
            </button>
          )}
        </div>
      )}
    </section>
  )
}
