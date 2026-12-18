import { createEffect, createSignal, untrack } from "solid-js"
import { useConfig } from "../config"
import { BypassDeclined, useExit } from "../context/exit"
import { usePermission } from "../context/permission"
import { useTheme } from "../context/theme"
import { useTrust } from "../context/trust"
import { useDialog } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { useToast } from "../ui/toast"

const DialogBypassKey = Symbol("DialogBypass")

/**
 * The warning before a start in bypass permissions mode. "No, exit" comes first, so the focus starts there and an Enter
 * that was not meant for the warning never accepts it.
 */
export function DialogBypass(props: { onAccept: () => Promise<void>; onDecline: () => void }) {
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const [pending, setPending] = createSignal(false)

  dialog.setCentered(true)

  // Locked from Yes until the warning closes, which `onAccept` does once the answer is recorded.
  const accept = () => {
    setPending(true)
    void props.onAccept()
  }

  return (
    <DialogSelect
      title="Bypass permissions mode"
      renderFilter={false}
      locked={pending()}
      header={
        <box flexDirection="column" gap={1}>
          <text fg={theme.text.feedback.warning.base} wrapMode="word">
            In bypass permissions mode Orbit runs tools without asking you first, including commands that change or
            delete files and reach the network.
          </text>
          <text fg={theme.text.muted} wrapMode="word">
            Use it only where whatever goes wrong can be undone, such as a container or a disposable machine with
            limited network access. Your deny rules still apply.
          </text>
        </box>
      }
      options={[
        { title: "No, exit", value: "decline" },
        { title: "Yes, I accept", value: "accept" },
      ]}
      onSelect={(option) => (option.value === "accept" ? void accept() : props.onDecline())}
    />
  )
}

/**
 * What a start shows while the read that decides whether the bypass warning shows has failed or timed out: nothing the
 * launch asks for is sent until a read succeeds (class 7). "Retry" reads again; "Exit" ends the terminal UI with
 * status 1, and closing it ends it with status 0, as for the warning.
 */
export function DialogModeUnread(props: { onRetry: () => void; onExit: () => void }) {
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")

  dialog.setCentered(true)

  return (
    <DialogSelect
      title="Permission mode"
      renderFilter={false}
      header={
        <text fg={theme.text.muted} wrapMode="word">
          Orbit could not read the permission mode this start works in, so nothing is sent until it can.
        </text>
      }
      options={[
        { title: "Retry", value: "retry" },
        { title: "Exit", value: "exit" },
      ]}
      onSelect={(option) => (option.value === "retry" ? props.onRetry() : props.onExit())}
    />
  )
}

/**
 * Shows the bypass warning once per start, when the launch, the configured start mode or the first session calls for it
 * and the person has not accepted it before, or `DialogModeUnread` while the read that decides it failed. The question
 * about the folder in view comes first, and nothing the launch asks for is sent until the warning is accepted (§2a.4).
 * "Yes" records the acceptance in the person's own cli.json, so the next start does not ask; "No, exit" ends the
 * terminal UI with status 1, and closing the warning ends it with status 0. `ready` says that the route shows the
 * folder the launch works in: a launch that opens a session warns from that session once it is loaded, never from the
 * home screen it passes through, whose folder may be another.
 */
export function useBypassWarning(ready: () => boolean) {
  const permission = usePermission()
  const trust = useTrust()
  const dialog = useDialog()
  const exit = useExit()
  const config = useConfig()
  const toast = useToast()

  // The start is decided only once the folder in view has been read and its question answered (`trusts`).
  createEffect(() => permission.modeState.trusts({ trusted: trust.asked()?.trusted, asking: trust.asking() }))
  createEffect(() => {
    const warning = permission.modeState.warning()
    if ((warning !== "ask" && warning !== "failed") || !ready()) return
    // Until the folder in view is read and its question answered, that question is the one to show.
    if (trust.asked() === undefined || trust.pending() !== undefined || dialog.stack.length > 0) return
    const answer = { given: false }
    if (warning === "failed")
      return untrack(() =>
        dialog.replace(
          () => (
            <DialogModeUnread
              onRetry={() => {
                answer.given = true
                // The read is under way before the dialog closes, so that closing it does not open it again.
                permission.modeState.retry()
                dialog.clear()
              }}
              onExit={() => {
                answer.given = true
                exit(new BypassDeclined(1))
              }}
            />
          ),
          () => {
            if (!answer.given) exit(new BypassDeclined(0))
          },
          { key: DialogBypassKey },
        ),
      )
    untrack(() =>
      dialog.replace(
        () => (
          <DialogBypass
            onAccept={async () => {
              answer.given = true
              // A write that fails is shown and leaves the launch to go on: the person accepted, and with nothing
              // written the next start asks again.
              await config
                .update((draft) => {
                  draft.session = { ...draft.session, bypass_accepted: true }
                })
                .catch(toast.error)
              // Settled before the warning closes, so that closing it does not open it again.
              permission.modeState.accept()
              dialog.clear()
            }}
            onDecline={() => {
              answer.given = true
              exit(new BypassDeclined(1))
            }}
          />
        ),
        () => {
          if (!answer.given) exit(new BypassDeclined(0))
        },
        { key: DialogBypassKey },
      ),
    )
  })
}
