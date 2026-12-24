export type StopAction = "idle" | "stop" | "cut";

export function syncStop(button: HTMLButtonElement, action: StopAction, mobile = false): void {
  const cut = action === "cut";
  const label = cut ? "Cut tail" : "Stop playback";
  button.disabled = action === "idle";
  button.dataset.stop = action;
  button.textContent = mobile ? (cut ? "cut" : "■") : cut ? "■ cut" : "■ stop";
  button.title = `${label} (Alt+.)`;
  button.setAttribute("aria-label", label);
}
