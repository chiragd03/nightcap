import { describe, expect, it } from 'vitest'
import { clearNotice, noticeLater, pendingNotice, signedOutBy, takeNotice, watchNotice } from './appNotice'

describe('the app’s notice', () => {
  it('the latest waits until said; signing out forgets it', () => {
    let told = 0
    const stop = watchNotice(() => { told++ })
    noticeLater('One'); noticeLater('Two')
    expect(pendingNotice()).toBe('Two')
    takeNotice()
    expect(pendingNotice()).toBeNull()
    noticeLater('The host ended the watch party.')
    clearNotice()
    expect(pendingNotice()).toBeNull()
    expect(told).toBe(5)
    stop()
  })
  it('a sign-out in another tab is told by its storage: everything cleared (a sign-in gone: a sign-in change)', () => {
    expect(signedOutBy({ key: null, newValue: null })).toBe(true)
    expect(signedOutBy({ key: 'nightcap.signIns', newValue: '[]' })).toBe(false)
    expect(signedOutBy({ key: 'nightcap.party.saved', newValue: null })).toBe(false)
  })
})
