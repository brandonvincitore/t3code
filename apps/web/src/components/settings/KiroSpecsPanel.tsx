import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  buildKiroSpecContinuePrompt,
  discoverKiroSpecDocuments,
  discoverKiroSpecFolders,
  kiroSpecKind,
  parseKiroTasks,
  toggleKiroTask,
  type KiroSpecDocumentId,
} from "@t3tools/shared/kiroSpecs";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { Checkbox } from "../ui/checkbox";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironmentQuery } from "~/state/query";

export interface KiroSpecsContinueInput {
  readonly projectId: ProjectId;
  readonly specName: string;
  readonly kind: "bugfix" | "feature";
  readonly documentPath: string;
  readonly prompt: string;
}

export function KiroSpecsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly cwd: string;
  readonly onOpenFile?: (relativePath: string) => void;
  readonly onContinue?: (input: KiroSpecsContinueInput) => void;
}) {
  return (
    <KiroSpecsPanelContent
      key={`${props.environmentId}:${props.projectId}:${props.cwd}`}
      {...props}
    />
  );
}

function KiroSpecsPanelContent(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly cwd: string;
  readonly onOpenFile?: (relativePath: string) => void;
  readonly onContinue?: (input: KiroSpecsContinueInput) => void;
}) {
  const gt = useGT();
  const [selectedSpec, setSelectedSpec] = useState<string | null>(null);
  const [selectedDocument, setSelectedDocument] = useState<KiroSpecDocumentId | null>(null);
  const [editPath, setEditPath] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const canWrite = useAtomValue(projectEnvironment.writeFile.permissionAtom(props.environmentId));
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });

  const workspaceQuery = useEnvironmentQuery(
    projectEnvironment.listEntries({
      environmentId: props.environmentId,
      input: { cwd: props.cwd, directoryPath: "" },
    }),
  );
  const kiroDirectory = workspaceQuery.data?.entries.find(
    (entry) => entry.path === ".kiro" && entry.kind === "directory",
  );
  const kiroQuery = useEnvironmentQuery(
    kiroDirectory
      ? projectEnvironment.listEntries({
          environmentId: props.environmentId,
          input: { cwd: props.cwd, directoryPath: ".kiro" },
        })
      : null,
  );
  const specsDirectory = kiroQuery.data?.entries.find(
    (entry) => entry.path === ".kiro/specs" && entry.kind === "directory",
  );
  const specsQuery = useEnvironmentQuery(
    specsDirectory
      ? projectEnvironment.listEntries({
          environmentId: props.environmentId,
          input: { cwd: props.cwd, directoryPath: ".kiro/specs" },
        })
      : null,
  );
  const specs = discoverKiroSpecFolders(specsQuery.data?.entries ?? []);
  const specName = specs.includes(selectedSpec ?? "") ? selectedSpec! : (specs[0] ?? null);
  const specDirectoryPath = specName === null ? null : `.kiro/specs/${specName}`;
  const documentsQuery = useEnvironmentQuery(
    specDirectoryPath
      ? projectEnvironment.listEntries({
          environmentId: props.environmentId,
          input: { cwd: props.cwd, directoryPath: specDirectoryPath },
        })
      : null,
  );
  const documents = discoverKiroSpecDocuments(documentsQuery.data?.entries ?? [], specName ?? "");
  const document = documents.find(({ id }) => id === selectedDocument) ?? documents[0] ?? null;
  const readQuery = useEnvironmentQuery(
    document
      ? projectEnvironment.readFile({
          environmentId: props.environmentId,
          input: { cwd: props.cwd, relativePath: document.path, allowMissing: true },
        })
      : null,
  );
  const taskPath = documents.find((entry) => entry.id === "tasks")?.path;
  const otherTaskQuery = useEnvironmentQuery(
    document?.id !== "tasks" && taskPath
      ? projectEnvironment.readFile({
          environmentId: props.environmentId,
          input: { cwd: props.cwd, relativePath: taskPath, allowMissing: true },
        })
      : null,
  );
  const taskQuery = document?.id === "tasks" ? readQuery : otherTaskQuery;
  const taskMarkdown = editPath === taskPath ? draft : (taskQuery.data?.contents ?? "");
  const taskProgress = parseKiroTasks(taskMarkdown);
  const kind = kiroSpecKind(documents);
  const content = readQuery.data?.exists === false ? null : (readQuery.data?.contents ?? null);
  const isEditing = editPath !== null && editPath === document?.path;

  const startEditing = () => {
    if (!document || content === null || !canWrite) return;
    setDraft(content);
    setEditPath(document.path);
    setSaveError(null);
  };

  const cancelEditing = () => {
    setEditPath(null);
    setSaveError(null);
  };

  const save = async () => {
    if (!document || !canWrite || !isEditing || saving) return;
    setSaving(true);
    setSaveError(null);
    const result = await writeFile({
      environmentId: props.environmentId,
      input: { cwd: props.cwd, relativePath: document.path, contents: draft },
    }).finally(() => setSaving(false));
    if (result._tag === "Success") {
      setEditPath(null);
      readQuery.refresh();
      otherTaskQuery.refresh();
    } else {
      setSaveError(gt`Could not save this spec file. Check workspace write access and try again.`);
    }
  };

  const refresh = () => {
    workspaceQuery.refresh();
    kiroQuery.refresh();
    specsQuery.refresh();
    documentsQuery.refresh();
    otherTaskQuery.refresh();
    readQuery.refresh();
  };

  return (
    <section aria-label={gt`Kiro Specs`} className="flex flex-col gap-3 text-sm">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="font-medium">
            <T>Specs</T>
          </h2>
          <p className="text-xs text-muted-foreground">
            <T>Native Kiro artifacts in this project</T>
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={refresh} disabled={isEditing}>
          <T>Refresh</T>
        </Button>
      </div>

      {workspaceQuery.error || kiroQuery.error || specsQuery.error || documentsQuery.error ? (
        <p role="alert" className="text-muted-foreground">
          <T>Could not list project files.</T>
        </p>
      ) : workspaceQuery.isPending ||
        kiroQuery.isPending ||
        documentsQuery.isPending ||
        (specsDirectory && specsQuery.isPending) ? (
        <p role="status" className="text-muted-foreground">
          <T>
            Looking for <Var>{"`.kiro/specs`"}</Var>…
          </T>
        </p>
      ) : specs.length === 0 ? (
        <p className="text-muted-foreground">
          <T>
            No spec artifacts found under <Var>{"`.kiro/specs/`"}</Var>. Start a Spec, Quick Spec,
            or Bug Fix session in Kiro to create them.
          </T>
        </p>
      ) : (
        <>
          <div className="flex flex-wrap gap-1.5" aria-label={gt`Kiro specs`}>
            {specs.map((name) => (
              <Button
                key={name}
                size="sm"
                variant={name === specName ? "secondary" : "ghost"}
                aria-pressed={name === specName}
                disabled={editPath !== null}
                onClick={() => {
                  setSelectedSpec(name);
                  setSelectedDocument(null);
                }}
              >
                {name}
              </Button>
            ))}
          </div>

          {specDirectoryPath ? (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span>
                {kind === "bugfix"
                  ? gt`Bugfix spec`
                  : gt`Feature spec (including Quick Spec artifacts)`}
              </span>
              <span aria-hidden="true">·</span>
              {taskQuery.error ? (
                <span role="alert">
                  <T>Could not read this spec file.</T>
                </span>
              ) : taskQuery.isPending ? null : taskProgress.total > 0 ? (
                <span>
                  <T>
                    <Var>{taskProgress.checked}</Var> of <Var>{taskProgress.total}</Var> tasks
                    checked
                  </T>
                </span>
              ) : (
                <span>
                  <T>No checklist tasks recorded</T>
                </span>
              )}
            </div>
          ) : null}

          {documents.length === 0 ? (
            <p className="text-muted-foreground">
              <T>This spec folder has no recognized artifacts yet.</T>
            </p>
          ) : (
            <>
              <div className="flex flex-wrap gap-1.5" aria-label={gt`Spec phase and document`}>
                {documents.map((entry) => (
                  <Button
                    key={entry.id}
                    size="sm"
                    variant={entry.id === document?.id ? "secondary" : "ghost"}
                    aria-pressed={entry.id === document?.id}
                    disabled={editPath !== null}
                    onClick={() => setSelectedDocument(entry.id)}
                  >
                    {entry.label}
                  </Button>
                ))}
              </div>

              {document ? (
                <div className="flex flex-col gap-2 rounded-lg border border-border/60 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate font-medium">{document.fileName}</span>
                    <div className="flex shrink-0 gap-1.5">
                      {props.onOpenFile ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => props.onOpenFile?.(document.path)}
                        >
                          <T>Open in Files</T>
                        </Button>
                      ) : null}
                      {isEditing ? (
                        <>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={saving}
                            onClick={cancelEditing}
                          >
                            <T>Cancel</T>
                          </Button>
                          <Button
                            size="sm"
                            disabled={!canWrite || saving}
                            onClick={() => void save()}
                          >
                            {saving ? gt`Saving…` : gt`Save`}
                          </Button>
                        </>
                      ) : (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={
                            !canWrite ||
                            content === null ||
                            readQuery.isPending ||
                            editPath !== null
                          }
                          onClick={startEditing}
                        >
                          <T>Edit</T>
                        </Button>
                      )}
                    </div>
                  </div>
                  {readQuery.isPending ? (
                    <p role="status" className="text-muted-foreground">
                      <T>
                        Reading <Var>{document.fileName}</Var>…
                      </T>
                    </p>
                  ) : readQuery.error ? (
                    <p role="alert" className="text-muted-foreground">
                      <T>Could not read this spec file.</T>
                    </p>
                  ) : content === null ? (
                    <p className="text-muted-foreground">
                      <T>This artifact is not available in the workspace.</T>
                    </p>
                  ) : isEditing ? (
                    <>
                      {document.id === "tasks" && taskProgress.total > 0 ? (
                        <div className="max-h-56 divide-y divide-border/60 overflow-auto">
                          {taskProgress.items.map((task) => (
                            <label
                              key={task.offset}
                              className="flex cursor-pointer items-start gap-2 py-2"
                            >
                              <Checkbox
                                checked={task.checked}
                                disabled={saving || !canWrite}
                                onCheckedChange={() => setDraft(toggleKiroTask(draft, task))}
                              />
                              <span
                                className={
                                  task.checked
                                    ? "min-w-0 break-words text-muted-foreground line-through"
                                    : "min-w-0 break-words"
                                }
                              >
                                {task.title}
                              </span>
                            </label>
                          ))}
                        </div>
                      ) : null}
                      <Textarea
                        disabled={saving || !canWrite}
                        aria-label={gt`Edit ${{ fileName: document.fileName }}`}
                        value={draft}
                        onChange={(event) => setDraft(event.target.value)}
                        rows={12}
                        spellCheck={false}
                      />
                    </>
                  ) : (
                    <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words text-xs text-muted-foreground">
                      {content}
                    </pre>
                  )}
                  {saveError ? (
                    <p role="alert" className="text-destructive">
                      {saveError}
                    </p>
                  ) : null}
                  {props.onContinue && specName && document ? (
                    <div className="flex justify-end border-t border-border/60 pt-2">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={isEditing}
                        onClick={() =>
                          props.onContinue?.({
                            projectId: props.projectId,
                            specName,
                            kind,
                            documentPath: document.path,
                            prompt: buildKiroSpecContinuePrompt(specName, kind, document),
                          })
                        }
                      >
                        <T>Continue in Kiro</T>
                      </Button>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </>
      )}
    </section>
  );
}
