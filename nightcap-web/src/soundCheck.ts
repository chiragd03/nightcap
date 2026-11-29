// When the player checks a file has sound (Chromium plays an MKV's picture even when it can't decode its
// sound): once per file, at its first real playing after its start (in a watch party, its start is its held
// first picture, so that's after it). A reconnect mid-film plays the same file again: not checked again.

export class SoundCheck {
  private pending = false
  /** A file just had its start (its first playing, or a party's held first picture): its check is due. */
  started() { this.pending = true }
  /** At a real playing: whether to check the sound now (once a start). */
  due(): boolean {
    if (!this.pending) return false
    this.pending = false
    return true
  }
}
