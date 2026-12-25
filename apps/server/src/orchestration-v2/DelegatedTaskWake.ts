import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

const DELEGATED_RESULT_INLINE_BYTES = 16_000;

export function delegatedCompletionWakeDetail(
  taskIds: ReadonlyArray<string>,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
  t3McpAvailable = true,
): string {
  let remainingBytes = DELEGATED_RESULT_INLINE_BYTES;
  return taskIds
    .map((taskId) => {
      const task = tasks.find((candidate) => candidate.id === taskId);
      // A follow-up gets a fresh task id; the child thread links it to the task delegate_task returned.
      const thread = task?.childThreadId == null ? "" : ` in child thread ${task.childThreadId}`;
      const label = `Delegated task ${taskId}${task?.title == null ? "" : ` (${task.title})`}${thread}${task === undefined ? " reached a terminal state" : ` [${task.status}]`}`;
      if (task?.result != null) {
        const detail = `${label}:\n${task.result}`;
        const bytes = Buffer.byteLength(detail);
        if (bytes <= remainingBytes) {
          remainingBytes -= bytes;
          return detail;
        }
      }
      return t3McpAvailable
        ? `${label}. Use task_status with taskId ${taskId} to read the result.`
        : `${label}.`;
    })
    .join("\n\n");
}

export function delegatedQuestionSituation(taskId: string, stillWorking: boolean): string {
  return stillWorking
    ? `Delegated task ${taskId} asked a question and is still working.`
    : `Delegated task ${taskId} is blocked on a question and cannot continue until it is answered.`;
}

export const delegatedWakeTextForProvider = Effect.fnUntraced(function* (
  message: OrchestrationV2ConversationMessage,
  t3McpAvailable: boolean,
  projections: ProjectionStoreV2Shape,
) {
  if (t3McpAvailable || message.createdBy !== "agent" || message.creationSource !== "server") {
    return message.text;
  }
  if (message.delegatedCompletion !== undefined) {
    const { taskIds } = message.delegatedCompletion;
    const { subagents } = yield* projections.getThreadRecords(message.threadId, ["subagents"], {
      subagentIds: taskIds,
    });
    return delegatedCompletionWakeDetail(taskIds, subagents, false);
  }
  const source = message.notification?.source;
  const prefix = `message:delegated-task-question:${message.threadId}:`;
  if (
    source?.kind !== "delegated_task" ||
    source.childThreadId === undefined ||
    source.taskIds.length !== 1 ||
    !message.id.startsWith(prefix)
  )
    return message.text;
  const taskId = source.taskIds[0]!;
  const situation = delegatedQuestionSituation(
    taskId,
    message.text.startsWith(delegatedQuestionSituation(taskId, true)),
  );
  return `${situation} Child thread: ${source.childThreadId}. Request: ${message.id.slice(prefix.length)}.`;
});
