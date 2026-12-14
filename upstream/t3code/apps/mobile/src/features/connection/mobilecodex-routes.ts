import { msg } from "gt-react-native";
import type { MessageResolver } from "../../i18n/messages";

const configuredRelay = process.env.EXPO_PUBLIC_MOBILELINK_RELAY_URL?.trim().replace(/\/+$/, "") ?? "";
export const mobileCodexRelay = configuredRelay;

export function mobileCodexRouteLabel(address: string, messages: MessageResolver): string | null {
  try {
    const url = new URL(address);
    if (mobileCodexRelay && url.origin === new URL(mobileCodexRelay).origin) {
      return messages(msg("Cloud relay"));
    }
    if (url.protocol === "https:" && url.hostname.endsWith(".ts.net")) return "Tailscale";
  } catch {}
  return null;
}
