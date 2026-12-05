import { Plugin } from "@orbit/plugin"

// The reference's default posture, for the clients-ux-18 tests: the build agent asks before an edit, with the ask that
// stands for "nobody decided this" (the posture mark), so a permission mode may lift it as the reference's modes do.
// Orbit's own build agent allows edits, so without it nothing in default mode would ask.
export default Plugin.define({
  id: "test.posture",
  async setup(ctx) {
    await ctx.agent.transform((editor) =>
      editor.update("build", (agent) => {
        agent.permissions.push({
          action: "Edit",
          resource: "*",
          effect: "ask",
          origin: { source: "builtin", mark: "posture" },
        })
      }),
    )
  },
})
