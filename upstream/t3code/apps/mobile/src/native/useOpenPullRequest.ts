import { tryOpenWebLink } from "../lib/openExternalUrl";
type Context = { readonly environmentId: string; readonly projectId: string };
export function useOpenPullRequest(_options?: {
  readonly replace?: boolean;
  readonly context?: Context;
}) {
  return (url: string) => tryOpenWebLink(url, "pull-request");
}
export function useNavigateToPullRequest(_options?: { readonly replace?: boolean }) {
  return (url: string, _context: Context | null) => tryOpenWebLink(url, "pull-request");
}
