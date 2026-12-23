// The lanes of Tidal. A script has `d1`..`d16` too, so a worker starts with this file.

import type { Binding } from "../binding.ts";
import type { PatLike } from "./notation.ts";

/** The names `d1`..`d16`. */
export const LANES = Array.from({ length: 16 }, (_, at) => `d${at + 1}`);

/** A function that plays the pattern that it gets in the lane `name`. */
export const laneOf =
  ({ Pattern }: Binding, name: string) =>
  (pattern: unknown): unknown => {
    if (pattern instanceof Pattern) return (pattern as PatLike).p(name);
    const wrong = typeof pattern === "function" ? ", not a function" : "";
    throw new TypeError(`tidal: lane ${name} expects a pattern${wrong}`);
  };
