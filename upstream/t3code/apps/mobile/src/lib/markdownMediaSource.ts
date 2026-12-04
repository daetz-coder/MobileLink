import { classifyMarkdownImageSource } from "@t3tools/client-runtime/markdown-images";
import {
  resolveMediaSource,
  type ResolveMediaSourceInput,
} from "@t3tools/client-runtime/media-source";

import {
  AuthOrchestrationReadScope,
  sessionGrantsScope,
  type AssetResource,
  type AuthSessionState,
  type EnvironmentId,
} from "@t3tools/contracts";

// The Mac bridge authorizes each thread media URL on the host, without granting filesystem access.
export function canRequestThreadMedia(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  session: AuthSessionState | null,
) {
  return (
    environmentId?.startsWith("mobilecodex-") === true &&
    resource?._tag === "media-file" &&
    session !== null &&
    sessionGrantsScope(session, AuthOrchestrationReadScope)
  );
}

export function resolveMobileMarkdownMediaSource(href: string, input: ResolveMediaSourceInput) {
  const media = resolveMediaSource(href, input);
  if (media?.access !== "unavailable" || !input.workspaceRoot) return media;
  const source = classifyMarkdownImageSource(href, input.workspaceRoot);
  if (source._tag !== "WorkspaceFile") return media;
  return {
    ...media,
    access: "environment" as const,
    resource: {
      _tag: "draft-workspace-file" as const,
      cwd: input.workspaceRoot,
      path: source.path,
    },
  };
}
