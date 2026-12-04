import { useAtomValue } from "@effect/atom-react";
import {
  connectionRouteId,
  connectionRouteLabelText,
  connectionRoutes,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { AppText } from "../../components/ui/AppText";
import { environmentCatalog } from "../../connection/catalog";
import { environmentSession } from "../../state/session";
import { mobileCodexRouteLabel } from "./mobilecodex-routes";

export function ActiveRouteLabel({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const prepared = useAtomValue(environmentSession.preparedConnectionValueAtom(environmentId));
  const entry = useAtomValue(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  if (prepared._tag !== "Some") return null;
  const connection = prepared.value;
  const activeId = connectionRouteId(connection.target);
  const route =
    entry && connectionRoutes(entry).find((item) => connectionRouteId(item.target) === activeId);
  const label =
    mobileCodexRouteLabel(connection.httpBaseUrl, messages) ??
    (route && connectionRouteLabelText(route, messages));
  return label ? (
    <AppText numberOfLines={1} className="shrink text-xs text-foreground-muted">
      {gt("Via {route}", { route: label })}
    </AppText>
  ) : null;
}
