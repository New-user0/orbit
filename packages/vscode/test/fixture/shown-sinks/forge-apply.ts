import { inform } from "../../../src/ui"

// A function of ui.ts applied through `Reflect`, whose untyped overload takes any list.
export function raw(text: string) {
  // oxlint-disable-next-line no-restricted-globals -- The probe is the reflection the guard must find.
  Reflect.apply(inform, undefined, [text])
}
