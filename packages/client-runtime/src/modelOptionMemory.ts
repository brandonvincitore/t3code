import { type ModelCapabilities, ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { createModelSelection, normalizeSelectionOptions } from "@t3tools/shared/model";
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

/** Mobile drafts hold a single active pick. Keep the other instances' choices on that draft. */
export const ConversationOptions = Schema.Record(
  ProviderInstanceId,
  Schema.Array(ProviderOptionSelection),
);
export type ConversationOptions = typeof ConversationOptions.Type;

/** A moved draft can keep its model and effort, but none of the old machine's instance choices. */
export function draftForAnotherEnvironment<
  T extends {
    readonly modelSelection?: ModelSelection;
    readonly conversationOptions?: ConversationOptions;
  },
>({ modelSelection, conversationOptions: _options, ...rest }: T) {
  return {
    ...rest,
    ...(modelSelection ? { modelSelection: modelSelectionForMemory(modelSelection) } : {}),
  };
}

/** Resolve a carried pick against this project's conversation default without changing effort. */
export function withConversationDefault(
  selection: ModelSelection | null | undefined,
  projectDefault: ModelSelection | null | undefined,
) {
  return selection && projectDefault
    ? withStoredModelOptions(selection, projectDefault, undefined, false)
    : (selection ?? null);
}

export function pickDraftModel(input: {
  readonly selection: ModelSelection;
  readonly driver: string;
  readonly capabilities: ModelCapabilities | null;
  readonly draftSelection: ModelSelection | null | undefined;
  readonly stored: ModelSelection | null;
  readonly conversationOptions: ConversationOptions | undefined;
}) {
  const { selection, draftSelection, stored, conversationOptions: previous } = input;
  const reflection = draftSelection?.options?.find(isConversationOption);
  const conversationOptions: ConversationOptions | undefined =
    draftSelection && reflection
      ? { ...previous, [draftSelection.instanceId]: [reflection] }
      : previous;
  const pick = withStoredModelOptions(
    selection,
    stored,
    conversationOptions?.[selection.instanceId],
  );
  return {
    modelSelection: normalizeSelectionOptions(pick, input.driver, input.capabilities),
    ...(conversationOptions ? { conversationOptions } : {}),
  };
}

/** Effort belongs to a model. Reflection follows the instance, with an unsent choice first. */
export function withStoredModelOptions(
  selection: ModelSelection,
  stored: ModelSelection | null,
  draftOptions?: ModelSelection["options"],
  sameModel = selection.model === stored?.model,
): ModelSelection {
  const storedOptions = stored?.instanceId === selection.instanceId ? stored.options : undefined;
  const options = selection.options?.length
    ? selection.options
    : sameModel
      ? storedOptions
      : undefined;
  const reflection =
    draftOptions?.find(isConversationOption) ??
    selection.options?.find(isConversationOption) ??
    storedOptions?.find(isConversationOption);
  if (!reflection || options?.includes(reflection)) {
    return options === selection.options || !options ? selection : { ...selection, options };
  }
  return { ...selection, options: [...(modelOptionsForMemory(options) ?? []), reflection] };
}
