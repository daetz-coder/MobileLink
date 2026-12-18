// Only fixed stage names and elapsed time. Never include environment or conversation data.
const started = performance.now();
const waiting = new Set<() => void>();
let launching = false;
let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

export function beginLaunch() {
  if (stages.has("interactive") || launching) return;
  launching = true;
  // Headless Android launches may never mount the splash coordinator.
  fallbackTimer = setTimeout(endLaunch, 8000);
}
export function afterLaunch(work: () => void) {
  if (launching) waiting.add(work);
  else work();
  return () => waiting.delete(work);
}
function endLaunch() {
  if (!launching) return;
  launching = false;
  clearTimeout(fallbackTimer);
  fallbackTimer = undefined;
  for (const work of waiting) {
    waiting.delete(work);
    try {
      work();
    } catch {
      console.warn("[MobileLink launch] deferred startup task failed");
    }
  }
}
const stages = new Set<string>();
export function markLaunch(
  stage:
    | "app"
    | "navigation"
    | "shell-read"
    | "shell-decode"
    | "shell-loaded"
    | "home-rows"
    | "interactive"
    | "connected"
    | "live",
) {
  if (stages.has(stage)) return;
  stages.add(stage);
  if (stage === "interactive" && launching) requestAnimationFrame(endLaunch);
  console.info("[MobileLink launch]", stage, Math.round(performance.now() - started));
}
