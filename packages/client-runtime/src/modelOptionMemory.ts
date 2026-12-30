import { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { createModelSelection } from "@t3tools/shared/model";
import * as Schema from "effect/Schema";

/** The options last set for each model, by provider instance and model slug. */
export const ModelOptionMemory = Schema.Record(
  Schema.String,
  Schema.Record(Schema.String, Schema.Array(ProviderOptionSelection)),
);
export type ModelOptionMemory = typeof ModelOptionMemory.Type;

// Kiro reflection belongs to a conversation. Instance IDs can also repeat across environments.
const isConversationOption = (option: ProviderOptionSelection) => option.id === "memoryReflection";

export function modelOptionsForMemory(options: ModelSelection["options"]) {
  if (!options?.some(isConversationOption)) return options;
  const remembered = options.filter((option) => !isConversationOption(option));
  return remembered.length ? remembered : undefined;
}

export function modelSelectionForMemory(selection: ModelSelection): ModelSelection {
  const options = modelOptionsForMemory(selection.options);
  return options === selection.options
    ? selection
    : createModelSelection(selection.instanceId, selection.model, options);
}

/** Older clients saved reflection alongside effort. Only the current conversation can supply it. */
export function restoreModelOptions(
  remembered: ModelSelection["options"],
  current?: ModelSelection["options"],
) {
  const options = modelOptionsForMemory(remembered);
  if (!options?.length) return current;
  const reflection = current?.find(isConversationOption);
  return reflection ? [...options, reflection] : options;
}

export function rememberModelOptions(
  memory: ModelOptionMemory,
  { instanceId, model, options }: ModelSelection,
): ModelOptionMemory {
  const remembered = modelOptionsForMemory(options);
  if (!remembered?.length) return memory;
  return { ...memory, [instanceId]: { ...memory[instanceId], [model]: remembered } };
}

export function withRememberedModelOptions<T extends ModelSelection>(
  memory: ModelOptionMemory,
  selection: T,
): T {
  const remembered = restoreModelOptions(
    memory[selection.instanceId]?.[selection.model],
    selection.options,
  );
  return remembered === undefined ||
    remembered === selection.options ||
    JSON.stringify(remembered) === JSON.stringify(selection.options ?? [])
    ? selection
    : { ...selection, options: remembered };
}

/** Returning to the thread's model keeps its reflection choice even when effort was remembered. */
export function withStoredModelOptions(
  selection: ModelSelection,
  stored: ModelSelection,
): ModelSelection {
  if (selection.instanceId !== stored.instanceId || selection.model !== stored.model) {
    return selection;
  }
  if (!selection.options?.length) return stored;
  if (selection.options.some(isConversationOption)) return selection;
  const options = restoreModelOptions(selection.options, stored.options);
  return options && options !== selection.options ? { ...selection, options } : selection;
}
