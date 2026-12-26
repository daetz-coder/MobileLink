import { isHttpsIpAddress } from "@t3tools/shared/hostClassification";
import { msg } from "gt-react-native";
import type { MessageResolver } from "../../i18n/messages";

export function mobileCodexRouteLabel(address: string, messages: MessageResolver): string | null {
  if (isHttpsIpAddress(address)) return messages(msg("IP HTTPS"));
  try {
    const url = new URL(address);
    if (url.protocol === "https:" && url.hostname.endsWith(".ts.net")) return "Tailscale";
  } catch {}
  return null;
}
