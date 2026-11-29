export const mobileCodexRelay = "https://t3-123-57-64-231.sslip.io";

export function mobileCodexRouteLabel(address: string): string | null {
  try {
    const url = new URL(address);
    if (url.origin === mobileCodexRelay) return "阿里云";
    if (url.protocol === "https:" && url.hostname.endsWith(".ts.net")) return "Tailscale";
  } catch {}
  return null;
}
