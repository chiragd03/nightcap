// What the server's Live TV extension file is (GET /app/extensions/livetv.js, from the extensions bundle's
// web/livetv.js): an ES module whose `handler` opens the streams that come with a recipe (livetvHandler.ts).
// Built from src/private/handler.ts by scripts/build-extension.mjs; never part of the apps' own builds.

/** The module /app/extensions/livetv.js gives: [handler] opens a stream with a recipe, or gives null. */
export type LiveTvExtension = { handler: import('./livetvHandler').StreamHandler | null }
