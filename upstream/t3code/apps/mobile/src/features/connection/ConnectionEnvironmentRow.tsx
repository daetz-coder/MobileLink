import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { msg, useGT, useMessages } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { ActiveRouteLabel } from "./ActiveRouteLabel";
import { ConnectionTraceId } from "./ConnectionTraceId";
import { hasSavedBearerRoute, hostFreezeNotice } from "@t3tools/client-runtime/connection";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { View } from "react-native";
import { Menu } from "../../components/ui/Menu";
import { SymbolView } from "../../components/ui/AppSymbol";
import { m as resolveMessage } from "../../i18n/messages";

import { AppText as Text } from "../../components/ui/AppText";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { cn } from "../../lib/cn";
import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";
import { serverEnvironment } from "../../state/server";
import { environmentPresentations } from "../../state/presentation";
import { ConnectionDiagnosisDetails, useConnectionDiagnosis } from "./ConnectionDiagnosisDetails";
import { ConnectionStatusDot } from "./ConnectionStatusDot";
import { environmentStatusText } from "./environmentStatusText";
import type { MessageResolver } from "../../i18n/messages";

function connectionStatusLabel(
  environment: ConnectedEnvironmentSummary,
  resolve: MessageResolver,
): string | null {
  if (!environment.isEnabled && environment.connectionState !== "unsupported") {
    return resolve(msg("Off", { $context: "environment is switched off" }));
  }
  return environmentStatusText(
    {
      phase: environment.connectionState,
      error: environment.connectionError,
      ...(environment.i18nConnectionError === undefined
        ? {}
        : { i18nError: environment.i18nConnectionError }),
      traceId: environment.connectionErrorTraceId,
    },
    resolve,
  );
}

type UpdateEnvironment = (
  environmentId: EnvironmentId,
  updates: { readonly label: string; readonly displayUrl: string },
) => Promise<AtomCommandResult<unknown, unknown>>;

export function useRenameEnvironment(onUpdate: UpdateEnvironment) {
  const gt = useGT();
  return (environment: ConnectedEnvironmentSummary) => {
    const save = async (value: string) => {
      const label = value.trim();
      if (!label || label === environment.environmentLabel) return;
      const result = await onUpdate(environment.environmentId, {
        label,
        displayUrl: environment.displayUrl,
      });
      if (AsyncResult.isSuccess(result)) {
        return;
      }
      const error = Cause.squash(result.cause);
      Dialog.alert(
        gt("Could not update environment"),
        error instanceof Error
          ? (errorDisplayMessage(error, resolveMessage) ?? error.message)
          : gt("The environment could not be updated."),
      );
    };

    Dialog.prompt({
      title: gt("Rename"),
      initialValue: environment.environmentLabel,
      confirmText: gt("Save"),
      onConfirm: (value) => void save(value),
    });
  };
}

export function ConnectionEnvironmentRow(props: {
  readonly environment: ConnectedEnvironmentSummary;

  readonly onReconnect: (environmentId: EnvironmentId) => void;
  readonly onRemove: (environmentId: EnvironmentId) => void;
  readonly onSetEnabled: (environmentId: EnvironmentId, enabled: boolean) => void;
  readonly onUpdate: UpdateEnvironment;
}) {
  const gt = useGT();
  const m = useMessages();
  const rename = useRenameEnvironment(props.onUpdate);
  const serverConfig = useAtomValue(
    serverEnvironment.configValueAtom(props.environment.environmentId),
  );
  const unsupported = props.environment.connectionState === "unsupported";
  const presentation = useAtomValue(
    environmentPresentations.presentationAtom(props.environment.environmentId),
  );
  const canRetry = presentation !== null && hasSavedBearerRoute(presentation.entry);
  const { diagnosis, state: connectionState } = useConnectionDiagnosis(
    props.environment.environmentId,
    presentation,
  );
  const enabled = props.environment.isEnabled && !unsupported;
  const statusLabel = connectionStatusLabel(props.environment, m);
  const statusTraceId = enabled ? props.environment.connectionErrorTraceId : null;
  const hasConnectionFailure = enabled && props.environment.connectionError !== null;
  const freeze = enabled
    ? hostFreezeNotice(props.environment.environmentLabel, serverConfig?.lastEventLoopStall, m)
    : null;
  const isRetrying =
    enabled &&
    (props.environment.connectionState === "connecting" ||
      props.environment.connectionState === "reconnecting");
  return (
    <View className="bg-grouped-card">
      <View className="flex-row items-center gap-3 px-4 py-3.5">
        <View className="min-w-0 flex-1 gap-1">
          <View className="flex-row items-center gap-1.5">
            <ConnectionStatusDot
              state={enabled || unsupported ? props.environment.connectionState : "available"}
              pulse={isRetrying}
              size={8}
            />
            <EnvironmentMachineSymbol
              kind={resolveEnvironmentMachineKind(serverConfig)}
              size={14}
              tintColorClassName="accent-foreground-muted"
            />
            <Text
              className="min-w-0 flex-shrink text-base font-t3-bold leading-snug text-foreground"
              numberOfLines={2}
            >
              {props.environment.environmentLabel}
            </Text>
          </View>
          {props.environment.connectionState === "connected" && (
            <ActiveRouteLabel environmentId={props.environment.environmentId} />
          )}
          {!props.environment.isRelayManaged && props.environment.displayUrl.trim() ? (
            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
              {props.environment.displayUrl}
            </Text>
          ) : null}
          {diagnosis ? (
            <>
              <Text className="text-xs text-danger-foreground">{diagnosis.headline}</Text>
              {connectionState.attempt > 0 ? (
                <Text className="text-xs text-foreground-muted">
                  {gt("Retrying · attempt {attempt}", { attempt: connectionState.attempt })}
                </Text>
              ) : null}
            </>
          ) : statusLabel ? (
            <Text
              className={cn(
                "text-xs",
                hasConnectionFailure ? "text-danger-foreground" : "text-foreground-muted",
              )}
              selectable
            >
              {statusLabel}
              {statusTraceId ? (
                <ConnectionTraceId
                  traceId={statusTraceId}
                  tone={hasConnectionFailure ? "danger" : "muted"}
                  activation="longPress"
                />
              ) : null}
            </Text>
          ) : null}
          {freeze ? (
            <Text className="text-xs text-warning-foreground">
              {`${freeze.title}. ${freeze.description}`}
            </Text>
          ) : null}
        </View>

        <View className="shrink-0 items-center self-start gap-1">
          <ThemedSwitch
            accessibilityLabel={gt("Enable {environment}", {
              environment: props.environment.environmentLabel,
            })}
            disabled={unsupported && !canRetry}
            onValueChange={(next) => props.onSetEnabled(props.environment.environmentId, next)}
            value={enabled}
          />
          <Menu
            title={gt("More actions")}
            actions={[
              ...(!props.environment.isRelayManaged ? [{ id: "rename", title: gt("Rename") }] : []),
              {
                id: "reconnect",
                title: gt("Reconnect environment"),
                attributes: { disabled: !enabled },
              },
              { id: "remove", title: gt("Remove environment"), attributes: { destructive: true } },
            ]}
            onPressAction={({ nativeEvent }) => {
              if (nativeEvent.event === "rename") rename(props.environment);
              if (nativeEvent.event === "reconnect" && enabled)
                props.onReconnect(props.environment.environmentId);
              if (nativeEvent.event === "remove") props.onRemove(props.environment.environmentId);
            }}
          >
            <View
              accessible
              accessibilityRole="button"
              accessibilityLabel={gt("More actions")}
              className="size-12 items-center justify-center"
            >
              <SymbolView name="ellipsis" size={19} tintColorClassName="accent-foreground" />
            </View>
          </Menu>
        </View>
      </View>
      {diagnosis || props.environment.isRelayManaged ? (
        <View className="gap-2 px-4 pb-3">
          {diagnosis ? (
            <ConnectionDiagnosisDetails
              hostLabel={props.environment.environmentLabel}
              diagnosis={diagnosis}
            />
          ) : null}
          {props.environment.isRelayManaged ? (
            <Text className="text-sm text-foreground-muted">
              {gt("Managed by {product}. Tunnel details update automatically.", {
                product: "T3 Connect",
              })}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
