import { useGT } from "gt-react-native";
import { useState } from "react";
import { getNetworkStateAsync } from "expo-network";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { useSavedRemoteConnection } from "../../state/use-remote-environment-registry";

export function EnvironmentConnectionCheck({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const connection = useSavedRemoteConnection(environmentId);
  const [checking, setChecking] = useState(false);
  async function diagnose() {
    if (!connection?.httpBaseUrl || checking) return;
    setChecking(true);
    const heading = gt("Connection check");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    const run = async () => {
      const network = await getNetworkStateAsync().catch(() => null);
      if (network?.isConnected === false) {
        Dialog.alert(heading, gt("This phone is offline."));
        return;
      }
      if (!connection.bearerToken) {
        const response = await fetch(new URL("/.well-known/t3/environment", connection.httpBaseUrl).href, {
          signal: controller.signal,
          redirect: "error",
        });
        const data = await response.json().catch(() => null);
        Dialog.alert(heading, response.ok && data?.environmentId === environmentId ?
          gt("The Mac is reachable. Reconnect this environment to check access to conversations.") :
          gt("This route did not return a MobileLink connection check."));
        return;
      }
      const response = await fetch(new URL("/api/mobilecodex/connection-check", connection.httpBaseUrl).href, {
        headers: { Authorization: "Bearer " + connection.bearerToken },
        signal: controller.signal,
        redirect: "error",
      });
      const data = await response.json().catch(() => null);
      if (response.ok && data?.catalog === true) {
        Dialog.alert(heading, gt("The Mac responded and its conversation list is available."));
      } else if (response.status === 401 || response.status === 403) {
        Dialog.alert(heading, gt("The Mac rejected this device's credentials."));
      } else if (response.status === 503 && data?.catalog === false) {
        Dialog.alert(heading, gt("The Mac responded, but could not read its conversation list."));
      } else {
        Dialog.alert(heading, gt("This route did not return a MobileLink connection check."));
      }
    };
    await run().catch(() => {
      Dialog.alert(heading, gt("This route could not reach the Mac. Try another saved route."));
    }).finally(() => {
      clearTimeout(timer);
      setChecking(false);
    });
  }
  if (!connection?.httpBaseUrl) return null;
  return <ListActionRow icon="wifi" label={checking ? gt("Checking connection…") : gt("Check connection")}
    onPress={() => void diagnose()} />;
}
