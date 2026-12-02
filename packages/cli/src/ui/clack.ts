import {
  autocomplete,
  cancel,
  confirm,
  intro,
  isCancel,
  log,
  multiselect,
  outro,
  password,
  select,
  spinner,
  text,
  type CommonOptions,
  type SelectOptions,
} from "@clack/prompts"
import { body, plain, progress } from "@orbit/flow/plain"

// Every prompt, picker and status line the CLI draws with Clack goes through this module, under Clack's own names. What
// they show comes from the server, a config file, an integration or the store (session titles, MCP server and
// integration names, credential labels, form fields, the output of an authentication command, error messages), so each
// string is written out here rather than at each call site (class 9): a title, a label, a hint, a prompt's message and
// placeholder, a validation message and a spinner line pass `plain`, a log message passes `body`, which keeps its line
// breaks, and the text a prompt starts with passes `progress`, so the person submits what they see. Only the fields
// below reach Clack, and no other file of the CLI imports it except the integration picker, which draws its own rows
// (`test/clack.test.ts` pins both).
export {
  escapedAutocomplete as autocomplete,
  escapedCancel as cancel,
  escapedConfirm as confirm,
  escapedIntro as intro,
  isCancel,
  escapedLog as log,
  escapedMultiselect as multiselect,
  escapedOutro as outro,
  escapedPassword as password,
  escapedSelect as select,
  escapedSpinner as spinner,
  escapedText as text,
}

export type Option<Value> = { value: Value; label?: string; hint?: string }
type Validate = (value: string | undefined) => string | Error | undefined

const escapedIntro = (title: string, options: CommonOptions = {}) => intro(plain(title), options)
const escapedOutro = (message: string, options: CommonOptions = {}) => outro(plain(message), options)
const escapedCancel = (message: string, options: CommonOptions = {}) => cancel(plain(message), options)

const escapedLog = {
  message: (message: string, options: CommonOptions = {}) => log.message(body(message), options),
  info: (message: string, options: CommonOptions = {}) => log.info(body(message), options),
  success: (message: string, options: CommonOptions = {}) => log.success(body(message), options),
  step: (message: string, options: CommonOptions = {}) => log.step(body(message), options),
  warn: (message: string, options: CommonOptions = {}) => log.warn(body(message), options),
  error: (message: string, options: CommonOptions = {}) => log.error(body(message), options),
}

function escapedSpinner(options: CommonOptions = {}) {
  const drawn = spinner(streams(options))
  return {
    start: (message: string) => drawn.start(plain(message)),
    stop: (message: string, code?: number) => drawn.stop(plain(message), code),
  }
}

function escapedSelect<Value>(
  input: CommonOptions & { message: string; options: Option<Value>[]; initialValue?: Value },
) {
  return select<Value>({
    ...streams(input),
    message: plain(input.message),
    options: input.options.map(choice),
    initialValue: input.initialValue,
  })
}

function escapedMultiselect<Value>(
  input: CommonOptions & { message: string; options: Option<Value>[]; initialValues?: Value[]; required?: boolean },
) {
  return multiselect<Value>({
    ...streams(input),
    message: plain(input.message),
    options: input.options.map(choice),
    initialValues: input.initialValues,
    required: input.required,
  })
}

function escapedAutocomplete<Value>(
  input: CommonOptions & { message: string; options: Option<Value>[]; maxItems?: number },
) {
  return autocomplete<Value>({
    ...streams(input),
    message: plain(input.message),
    options: input.options.map(choice),
    maxItems: input.maxItems,
  })
}

function escapedConfirm(input: CommonOptions & { message: string; initialValue?: boolean }) {
  return confirm({ ...streams(input), message: plain(input.message), initialValue: input.initialValue })
}

function escapedText(
  input: CommonOptions & { message: string; placeholder?: string; initialValue?: string; validate?: Validate },
) {
  return text({
    ...streams(input),
    message: plain(input.message),
    placeholder: input.placeholder === undefined ? undefined : plain(input.placeholder),
    initialValue: input.initialValue === undefined ? undefined : progress(input.initialValue),
    validate: checked(input.validate),
  })
}

function escapedPassword(input: CommonOptions & { message: string; validate?: Validate }) {
  return password({ ...streams(input), message: plain(input.message), validate: checked(input.validate) })
}

function streams(options: CommonOptions) {
  return { input: options.input, output: options.output, signal: options.signal }
}

function choice<Value>(option: Option<Value>) {
  // Clack draws the value when there is no label. Its own option type is conditional on `Value`, which a generic cannot
  // resolve, so the object, which has every field of either branch, is named as one.
  return {
    value: option.value,
    label: plain(option.label ?? String(option.value)),
    hint: option.hint === undefined ? undefined : plain(option.hint),
  } as SelectOptions<Value>["options"][number]
}

function checked(validate?: Validate) {
  if (!validate) return undefined
  return (value: string | undefined) => {
    const result = validate(value)
    if (result === undefined) return undefined
    return plain(result instanceof Error ? result.message : result)
  }
}
