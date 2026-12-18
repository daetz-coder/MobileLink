// Only fixed stage names and elapsed time. Never include environment or conversation data.
const started = performance.now();
const waiting = new Set<() => void>();
let launching = false;

export function beginLaunch() {
  if (stages.has("interactive") || launching) return;
  launching = true;
  // Headless Android launches may never mount the splash coordinator.
  setTimeout(endLaunch, 8000);
}
export function afterLaunch(work: () => void) {
  if (launching) waiting.add(work);
  else work();
  return () => waiting.delete(work);
}
function endLaunch() {
  launching = false;
  for (const work of waiting) work();
  waiting.clear();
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
  if (stage === "interactive") requestAnimationFrame(endLaunch);
  console.info("[MobileLink launch]", stage, Math.round(performance.now() - started));
}
