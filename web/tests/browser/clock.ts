/** How many times a page gets the clock of the engine for each picture. The engine frame changes
 * its size first: from then on, a browser slows down a frame that it does not draw. A change of
 * the tab does the same. */
export async function clocksPerPicture(page: Window): Promise<number> {
  const frame = page.document.getElementById("engine");
  for (const width of ["3px", "4px", "5px", "6px", "7px"]) {
    frame?.style.setProperty("width", width);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  frame?.removeAttribute("style");
  let clocks = 0;
  let pictures = 0;
  const count = ({ data }: MessageEvent) => {
    if (data?.type === "telemetry") clocks += 1;
  };
  page.addEventListener("message", count);
  const end = performance.now() + 1000;
  while (performance.now() < end) {
    await new Promise((resolve) => page.requestAnimationFrame(resolve));
    pictures += 1;
  }
  page.removeEventListener("message", count);
  return clocks / Math.min(pictures, 60);
}
