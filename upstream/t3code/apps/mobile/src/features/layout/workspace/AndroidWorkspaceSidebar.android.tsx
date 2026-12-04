import { WorkspaceListInsets } from "./WorkspaceListInsets";
import { WorkspaceThreadSidebar } from "./WorkspaceThreadSidebar";
import { WorkspaceAppBarScope } from "../../../components/ui/WorkspaceAppBar.android";

/** The Home route in the sidebar column. */
export function AndroidWorkspaceSidebar() {
  return (
    <WorkspaceAppBarScope>
      <WorkspaceListInsets>
        <WorkspaceThreadSidebar />
      </WorkspaceListInsets>
    </WorkspaceAppBarScope>
  );
}
