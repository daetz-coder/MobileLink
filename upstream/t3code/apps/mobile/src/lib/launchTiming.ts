// Only fixed stage names and elapsed time. Never include environment or conversation data.
const started = performance.now();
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
  console.info("[MobileLink launch]", stage, Math.round(performance.now() - started));
}
