import type { SessionConfigOption } from "@agentclientprotocol/sdk"
import type { ModelRef, PermissionMode } from "@orbit/client/promise"
import { plain } from "@orbit/util/plain"
import { builtinCommands, type Catalog } from "./catalog"

export const DEFAULT_VARIANT_VALUE = "default"

export type ConfigOptionModel = {
  id: string
  name: string
  variants?: ReadonlyArray<string>
}

export type ConfigOptionProvider = {
  id: string
  name: string
  models: ReadonlyArray<ConfigOptionModel>
}

export type ConfigOptionMode = {
  id: string
  name: string
  description?: string
}

export type ModelSelection = {
  model: { providerID: string; modelID: string }
  variant?: string
}

/** A session's model and mode. Unset fields follow the catalog defaults. */
export type Selection = {
  readonly model?: ModelRef
  readonly modeID?: string
  /** The permission mode in force and the modes a selection would take now, as the server reads them. */
  readonly permission?: PermissionSelection
}

export type PermissionSelection = {
  readonly mode: PermissionMode
  readonly available: ReadonlyArray<PermissionMode>
}

// What the editor shows for each permission mode, in Orbit's own words.
const permissionModeNames: Record<PermissionMode, string> = {
  default: "Ask before changes",
  "accept-edits": "Accept file edits",
  plan: "Plan (read only)",
  bypass: "Skip every prompt",
  "dont-ask": "Refuse what would ask",
  auto: "Auto",
}

export function currentModel(catalog: Catalog, selection: Selection) {
  return selection.model ?? catalog.defaultModel
}

export function configOptions(catalog: Catalog, selection: Selection) {
  const model = currentModel(catalog, selection)
  return buildConfigOptions({
    providers: catalog.providers,
    currentModel: { providerID: model.providerID, modelID: model.id },
    currentVariant: model.variant,
    modes: catalog.modes,
    currentModeId: selection.modeID ?? catalog.defaultModeID,
    permission: selection.permission,
  })
}

export function availableCommands(catalog: Catalog) {
  return [
    // A command's name and words, and a model's or mode's, come from configuration, a plugin or an MCP server: each is
    // one line with no control or format character, as the terminal UI draws it (class 9).
    ...catalog.commands.map((command) => ({
      name: plain(command.name),
      description: plain(command.description ?? ""),
    })),
    ...Array.from(builtinCommands, ([name, command]) => ({ name, description: command.description })),
  ]
}

export function buildConfigOptions(input: {
  providers: readonly ConfigOptionProvider[]
  currentModel: ModelSelection["model"]
  currentVariant?: string
  modes?: readonly ConfigOptionMode[]
  currentModeId?: string
  permission?: PermissionSelection
}): SessionConfigOption[] {
  const variants =
    input.providers
      .find((provider) => provider.id === input.currentModel.providerID)
      ?.models.find((model) => model.id === input.currentModel.modelID)?.variants ?? []
  const effort =
    variants.length > 0 ? buildEffortSelectOption({ variants, currentVariant: input.currentVariant }) : undefined
  return [
    buildModelSelectOption({ providers: input.providers, currentModel: input.currentModel }),
    ...(effort ? [effort] : []),
    ...(input.modes && input.currentModeId
      ? [buildModeSelectOption({ modes: input.modes, currentModeId: input.currentModeId })]
      : []),
    ...(input.permission ? [buildPermissionModeSelectOption(input.permission)] : []),
  ]
}

/**
 * The session's permission mode: the mode in force and the modes the server would take now. Bypass is listed only when
 * the session already has it available, since an editor never makes it available (it sends no `allow_bypass`).
 */
export function buildPermissionModeSelectOption(input: PermissionSelection): SessionConfigOption {
  return {
    id: "permission_mode",
    name: "Permissions",
    type: "select",
    currentValue: input.mode,
    options: [...new Set([input.mode, ...input.available])].map((mode) => ({
      value: mode,
      name: permissionModeNames[mode],
    })),
  }
}

export function buildModelSelectOption(input: {
  providers: readonly ConfigOptionProvider[]
  currentModel: ModelSelection["model"]
}): SessionConfigOption {
  return {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: `${input.currentModel.providerID}/${input.currentModel.modelID}`,
    options: input.providers.flatMap((provider) =>
      provider.models
        .toSorted((a, b) => a.name.localeCompare(b.name))
        .map((model) => ({
          value: `${provider.id}/${model.id}`,
          name: `${plain(provider.name)}/${plain(model.name)}`,
        })),
    ),
  }
}

export function buildEffortSelectOption(input: {
  variants: readonly string[]
  currentVariant?: string
}): SessionConfigOption {
  return {
    id: "effort",
    name: "Effort",
    description: "Available effort levels for this model",
    category: "thought_level",
    type: "select",
    currentValue: selectVariant(input.currentVariant, input.variants),
    options: [...new Set([...input.variants, DEFAULT_VARIANT_VALUE])].map((variant) => ({
      value: variant,
      name: formatVariantName(variant),
    })),
  }
}

export function buildModeSelectOption(input: {
  modes: readonly ConfigOptionMode[]
  currentModeId: string
}): SessionConfigOption {
  return {
    id: "mode",
    name: "Session Mode",
    category: "mode",
    type: "select",
    currentValue: input.currentModeId,
    options: input.modes.map((mode) => ({
      value: mode.id,
      name: plain(mode.name),
      ...(mode.description ? { description: plain(mode.description) } : {}),
    })),
  }
}

export function parseModelSelection(modelId: string, providers: readonly ConfigOptionProvider[]): ModelSelection {
  const provider = providers.find((item) => modelId.startsWith(`${item.id}/`))
  if (!provider) {
    const separator = modelId.indexOf("/")
    if (separator === -1) return { model: { providerID: modelId, modelID: "" } }
    return { model: { providerID: modelId.slice(0, separator), modelID: modelId.slice(separator + 1) } }
  }
  const modelID = modelId.slice(provider.id.length + 1)
  if (provider.models.some((model) => model.id === modelID)) return { model: { providerID: provider.id, modelID } }
  const separator = modelID.lastIndexOf("/")
  const baseModelID = separator === -1 ? modelID : modelID.slice(0, separator)
  const variant = separator === -1 ? undefined : modelID.slice(separator + 1)
  const model = provider.models.find((item) => item.id === baseModelID)
  if (model && variant && model.variants?.includes(variant)) {
    return { model: { providerID: provider.id, modelID: baseModelID }, variant }
  }
  return { model: { providerID: provider.id, modelID } }
}

export function formatVariantName(variant: string) {
  return variant
    .split(/[_-]/)
    .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1) : part))
    .join(" ")
}

function selectVariant(variant: string | undefined, variants: readonly string[]) {
  if (!variant || variant === DEFAULT_VARIANT_VALUE) return DEFAULT_VARIANT_VALUE
  if (variant && variants.includes(variant)) return variant
  if (variants.includes(DEFAULT_VARIANT_VALUE)) return DEFAULT_VARIANT_VALUE
  return variants[0] ?? DEFAULT_VARIANT_VALUE
}

export * as ACPConfigOption from "./config-option"
