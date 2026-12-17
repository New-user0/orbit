import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { Worktree } from "@orbit/schema/worktree"

describe("Worktree.adopt", () => {
  const event = {
    projectID: "repository",
    directory: "/repo",
    previous: "previous",
    adopted: ["directory-root", "directory-nested"],
  }

  test("adopts explicitly superseded directory projects", () => {
    expect(Worktree.adopt({ id: "ses_any", projectID: "directory-root", directory: "/repo" }, event)).toEqual({
      projectID: "repository",
      subpath: undefined,
    })
    expect(
      Worktree.adopt({ id: "ses_any", projectID: "directory-nested", directory: "/repo/packages/app" }, event),
    ).toEqual({
      projectID: "repository",
      subpath: "packages/app",
    })
  })

  test("preserves existing previous-project and global adoption", () => {
    expect(Worktree.adopt({ id: "ses_any", projectID: "previous", directory: "/repo/packages/app" }, event)).toEqual({
      projectID: "repository",
      subpath: "packages/app",
    })
    expect(Worktree.adopt({ id: "ses_any", projectID: "global", directory: "/repo/packages/app" }, event)).toEqual({
      projectID: "repository",
      subpath: "packages/app",
    })
  })

  test("leaves unrelated projects, sibling directories, and workspaces unchanged", () => {
    expect(Worktree.adopt({ id: "ses_any", projectID: "other", directory: "/repo/vendor" }, event)).toBeUndefined()
    expect(Worktree.adopt({ id: "ses_any", projectID: "global", directory: "/repo-other" }, event)).toBeUndefined()
    expect(Worktree.adopt({ id: "ses_any", projectID: "repository", directory: "/repo" }, event)).toBeUndefined()
    expect(
      Worktree.adopt({ id: "ses_any", projectID: "directory-root", directory: "/repo", workspaceID: "remote" }, event),
    ).toBeUndefined()
  })

  test("normalizes Windows directory separators", () => {
    expect(
      Worktree.adopt(
        { id: "ses_any", projectID: "directory-nested", directory: "C:\\repo\\packages\\app" },
        { ...event, directory: "C:\\repo" },
      ),
    ).toEqual({ projectID: "repository", subpath: "packages/app" })
    expect(
      Worktree.adopt(
        { id: "ses_any", projectID: "directory-nested", directory: "c:/Repo/packages/App" },
        { ...event, directory: "C:\\repo" },
      ),
    ).toEqual({ projectID: "repository", subpath: "packages/App" })
  })

  test("normalizes aliases and rejects paths that leave the repository", () => {
    expect(
      Worktree.adopt({ id: "ses_any", projectID: "directory-nested", directory: "/repo/alias/../packages/app" }, event),
    ).toEqual({
      projectID: "repository",
      subpath: "packages/app",
    })
    expect(Worktree.adopt({ id: "ses_any", projectID: "global", directory: "/repo/../other" }, event)).toBeUndefined()
    expect(
      Worktree.adopt({ id: "ses_any", projectID: "global", directory: "/app" }, { ...event, directory: "/" }),
    ).toEqual({
      projectID: "repository",
      subpath: "app",
    })
  })

  // Class 3 and 4 (side fix of foundations-14 part 1): the server decides which sessions a resolve moves by the repository
  // of each session's real folder, and names them in the event. A client moves exactly those, whatever their folder's
  // spelling, and no session the event leaves out, so client and server agree. Mutation: falling through to the folder
  // rule when the event names its sessions fails every expectation here.
  test("moves exactly the sessions an event names", () => {
    const named = {
      ...event,
      sessions: [
        { id: "ses_listed", path: "packages/app" },
        { id: "ses_root", path: "" },
      ],
    }
    expect(Worktree.adopt({ id: "ses_listed", projectID: "other", directory: "c:/outside/link" }, named)).toEqual({
      projectID: "repository",
      subpath: "packages/app",
    })
    expect(Worktree.adopt({ id: "ses_root", projectID: "previous", directory: "/repo" }, named)).toEqual({
      projectID: "repository",
      subpath: undefined,
    })
    expect(
      Worktree.adopt({ id: "ses_left", projectID: "previous", directory: "/repo/packages/app" }, named),
    ).toBeUndefined()
    expect(
      Worktree.adopt({ id: "ses_left", projectID: "global", directory: "/repo" }, { ...named, sessions: [] }),
    ).toBeUndefined()
  })

  test("decodes existing durable events without adopted project IDs", () => {
    expect(
      Schema.decodeUnknownSync(Worktree.Event.Resolved.data)({
        projectID: "repository",
        directory: "/repo",
        previous: "global",
      }),
    ).toEqual({ projectID: "repository", directory: "/repo", previous: "global" })
  })
})
