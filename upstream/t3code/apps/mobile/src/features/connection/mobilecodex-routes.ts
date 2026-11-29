import { msg } from "gt-react-native";
import type { MessageResolver } from "../../i18n/messages";

export const mobileCodexRelay = "https://t3-123-57-64-231.sslip.io";

export function mobileCodexRouteLabel(address: string, messages: MessageResolver): string | null {
  try {
    const url = new URL(address);
    if (url.origin === mobileCodexRelay) return messages(msg("Alibaba Cloud"));
    if (url.protocol === "https:" && url.hostname.endsWith(".ts.net")) return "Tailscale";
  } catch {}
  return null;
}
