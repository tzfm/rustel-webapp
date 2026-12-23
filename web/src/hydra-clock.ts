// The clock of a Hydra sketch, for the Worker that runs the score and for the
// page that draws the picture.

/** Each name that sets the clock, with the lowest and the highest number it takes. */
export const HYDRA_CLOCK = {
  /** How fast `time` runs. 1 is real time. */
  speed: [-1000, 1000],
  /** The beats a minute that lists step at. */
  bpm: [0.01, 10000],
  /** The most pictures a second. */
  fps: [1, 240],
  /** The seconds that `time` starts from at each update. */
  time: [-1e9, 1e9],
} as const;
