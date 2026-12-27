import type { AgentFormProps } from "./profile-model";
import { useEditorProfile } from "./use-editor-profile";
import { useEditorSession, type EditorAccount } from "./use-editor-session";
import { useEditorMode } from "./use-editor-mode";
import { useGenerationJobs } from "./use-generation-jobs";

export type EditorWorkspace = ReturnType<typeof useEditorWorkspace>;

/** One workspace per mounted form. Workflow hooks read these values and own their own commands. */
export function useEditorWorkspace(props: AgentFormProps, account: EditorAccount) {
  const profile = useEditorProfile(props);
  const session = useEditorSession(props, account);
  const mode = useEditorMode(props, session, profile.dirty);
  const jobs = useGenerationJobs(session);
  return { props, profile, session, mode, jobs };
}
