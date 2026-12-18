/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRenderTimed } from "../../fixture/render"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"
import { emptyThemeSource } from "../../fixture/fixture"
import { ThemeProvider } from "../../../src/context/theme"
import { ConfigProvider } from "../../../src/config"
import { DiffViewerFileTree } from "../../../src/feature-plugins/system/diff-viewer-file-tree"
import { TestTuiContexts } from "../../fixture/tui-environment"

// sweep-m6-a-tui-pickers (class 9): a repository chooses its directory names, so the tree's directory row and the
// list layout's parent line draw them written out. Mutations, one per site: drop `plainPath` on the directory row's
// name (tree), drop `plainPath` on the parent line's directory (list). The plain directory is the control.
test.each(["tree", "list"] as const)("a hostile directory name is drawn written out in the %s layout", async (layout) => {
  const app = await testRenderTimed(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <DiffViewerFileTree
              width={60}
              layout={layout}
              files={[{ file: "d\u001b]0;y\u0007ir/x.txt" }, { file: "plain/y.txt" }]}
              loading={false}
              error={undefined}
            />
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 70, height: 20 },
  )
  try {
    const frame = await app.waitForFrame((frame) => frame.includes("Files") && frame.includes("plain"))
    expect(frame.split("\n").join("")).not.toMatch(/\p{C}/u)
    expect(frame).toContain("d\\x1b]0;y\\x07ir")
    expect(frame).toContain("plain")
  } finally {
    app.renderer.destroy()
  }
})
