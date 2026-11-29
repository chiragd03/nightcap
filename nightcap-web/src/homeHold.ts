// Whether a fresh Home waits while the pointer is in Home's rows (so nothing moves under it). Not a first
// Home still being set up (only a placeholder), and not the one asked for as Home is opened again with the
// Home saved out of date (back from the player after an episode finished, say): that one is shown as it comes,
// as the Android TV shows a Home asked for after a change made elsewhere (6eaea43), so Continue watching
// isn't left with what was just finished until the pointer leaves.
export const holds = (o: { browsing: boolean; building: boolean; asItComes: boolean }) => o.browsing && !o.building && !o.asItComes
