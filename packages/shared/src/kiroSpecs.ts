import type { ProjectEntry } from "@t3tools/contracts/project";

export type KiroSpecDocumentId = "bugfix" | "requirements" | "design" | "tasks";

export interface KiroSpecDocument {
  readonly id: KiroSpecDocumentId;
  readonly fileName: `${KiroSpecDocumentId}.md`;
  readonly label: string;
  readonly path: string;
}

export interface KiroSpec {
  readonly name: string;
  readonly path: string;
  readonly kind: "bugfix" | "feature";
  readonly documents: readonly KiroSpecDocument[];
}

const DOCUMENTS = [
  { id: "bugfix", label: "Bugfix" },
  { id: "requirements", label: "Requirements" },
  { id: "design", label: "Design" },
  { id: "tasks", label: "Tasks" },
] as const satisfies ReadonlyArray<Pick<KiroSpecDocument, "id" | "label">>;

const SPECS_PATH = ".kiro/specs";

function directChildName(path: string, parentPath: string): string | null {
  const prefix = `${parentPath}/`;
  if (!path.startsWith(prefix)) return null;
  const remainder = path.slice(prefix.length);
  return remainder.length > 0 && !remainder.includes("/") ? remainder : null;
}

export function discoverKiroSpecFolders(entries: readonly ProjectEntry[]): readonly string[] {
  return entries
    .flatMap((entry) => {
      const name = entry.kind === "directory" ? directChildName(entry.path, SPECS_PATH) : null;
      return name === null ? [] : [name];
    })
    .sort((a, b) => a.localeCompare(b));
}

export function discoverKiroSpecDocuments(
  entries: readonly ProjectEntry[],
  specName: string,
): readonly KiroSpecDocument[] {
  const specPath = `${SPECS_PATH}/${specName}`;
  const files = new Set(
    entries.flatMap((entry) => {
      const name = entry.kind === "file" ? directChildName(entry.path, specPath) : null;
      return name === null ? [] : [name];
    }),
  );
  return DOCUMENTS.flatMap(({ id, label }) => {
    const fileName = `${id}.md` as const;
    return files.has(fileName) ? [{ id, fileName, label, path: `${specPath}/${fileName}` }] : [];
  });
}

export function kiroSpecKind(documents: readonly KiroSpecDocument[]): KiroSpec["kind"] {
  return documents.some((document) => document.id === "bugfix") ? "bugfix" : "feature";
}

interface KiroTask {
  readonly offset: number;
  readonly title: string;
  readonly checked: boolean;
}

export function parseKiroTasks(markdown: string) {
  const items: KiroTask[] = [];
  let checked = 0;
  let fence: string | undefined;
  for (const line of markdown.matchAll(/[^\r\n]+/g)) {
    const marker = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line[0]);
    if (marker) {
      const run = marker[1]!;
      if (!fence) fence = run;
      else if (run.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
      continue;
    }
    if (fence) continue;
    const match = /^([ \t]*[-*+][ \t]+\[)([ xX])\][ \t]+(\S.*)$/.exec(line[0]);
    if (!match) continue;
    const done = match[2] !== " ";
    if (done) checked++;
    items.push({
      offset: line.index + match[1]!.length,
      title: match[3]!.trimEnd(),
      checked: done,
    });
  }
  return { checked, total: items.length, items };
}

export function toggleKiroTask(markdown: string, task: KiroTask) {
  return (
    markdown.slice(0, task.offset) + (task.checked ? " " : "x") + markdown.slice(task.offset + 1)
  );
}

export function buildKiroSpecContinuePrompt(
  specName: string,
  kind: KiroSpec["kind"],
  document: KiroSpecDocument,
): string {
  const specPath = `${SPECS_PATH}/${specName}`;
  return [
    `Continue the existing Kiro ${kind} spec “${specName}” from its ${document.label.toLowerCase()} artifact.`,
    `Read the available documents in ${specPath}/ and continue the native workflow from there.`,
    "Keep the existing spec artifacts and update them only when the workflow calls for it.",
  ].join("\n");
}
