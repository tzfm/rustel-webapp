/** Whether the hidden engine frame of a page leaves the keyboard to the page. */
export function leavesKeyboard(page: Window): boolean {
  const frame = page.document.getElementById("engine") as HTMLIFrameElement;
  if (frame.tabIndex !== -1) return false;
  // A click on the button of the frame gives it the keyboard. Then the frame tells the page.
  frame.focus();
  const { origin } = new URL(frame.src);
  const data = { type: "audioGesture", state: "running" };
  page.dispatchEvent(new MessageEvent("message", { data, origin, source: frame.contentWindow }));
  return page.document.activeElement !== frame;
}
