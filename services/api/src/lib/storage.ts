import { env } from "./env.js";
import { createStorage, type MediaStorage } from "./media.js";

/**
 * The application's photo store, chosen from the environment once at start.
 * Kept apart from media.ts so the image handling there stays free of
 * configuration and can be tested on its own.
 */
export const mediaStorage: MediaStorage = createStorage(env);
