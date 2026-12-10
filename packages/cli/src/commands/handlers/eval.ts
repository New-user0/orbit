import { json, plain, progress } from "@orbit/flow/plain"
import { Effect, Option } from "effect"
import { EOL } from "node:os"
import path from "node:path"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { errorMessage } from "../../util/error"
import { requireTrust, trustedProject, trustRefusal } from "../../util/trust"
import { connect, directory, stopAtShare, trustOptions } from "./flow/execute"

export default Runtime.handler(
  Commands.commands.eval,
  Effect.fn("cli.eval")(function* (input) {
    const { evaluate, loadSuite, openStore, summarize } = yield* Effect.promise(() => import("@orbit/flow"))
    const file = path.resolve(directory(), input.suite)
    const client = yield* connect(input)
    const resume = Option.getOrUndefined(input.resume)
    // A resumed eval goes on from a run that the folder's run store records, models included, and the store is a file
    // that a clone ships, so the folder has to be trusted before the store is opened (classes 1, 5 and 12). The refusal,
    // or a trust request that fails, is reported as `orb run` reports one: under --format json as its JSON error on
    // stdout, and otherwise as text on stderr, with exit status 1 either way.
    const stopped =
      resume === undefined
        ? undefined
        : yield* trustRefusal(client, directory(), { grant: input.trust, strict: "recorded" }).pipe(
            Effect.catch((error) => Effect.succeed(errorMessage(error))),
          )
    if (stopped !== undefined) {
      const { reportRunError } = yield* Effect.promise(() => import("../../run/run"))
      return reportRunError({ format: input.format === "json" ? "json" : "default" }, stopped)
    }
    // Before the suite is loaded, so that a refusal that says no work was done comes before any code of the file runs.
    // It holds the folder that holds the file to the trust the file needs as well, which can be another project's than
    // the folder of the run.
    const trust = yield* trustOptions(file, "suite", input.format)
    yield* requireTrust(client, directory(), { grant: input.trust, ...trust })
    const project = yield* trustedProject(client, directory())
    const suite = yield* Effect.tryPromise({ try: () => loadSuite(file), catch: (cause) => cause })
    // A resumed eval compares the models it started with.
    const recorded = resume
      ? yield* Effect.tryPromise({
          try: async () => {
            const store = await openStore(directory(), project?.directory ?? directory())
            const run = store.run(resume)
            store.close()
            return run
          },
          catch: (cause) => cause,
        }).pipe(Effect.catch(stopAtShare(input.format)))
      : undefined
    if (resume && !recorded) return yield* Effect.fail(new Error(`No run ${resume} in this repository`))
    const models = recorded
      ? (recorded.input.models as string[])
      : Option.getOrUndefined(input.models)
          ?.split(",")
          .map((model) => model.trim())
          .filter(Boolean)
    // The eval opens the folder's run store, which can lead to a share, so its refusal is reported as the readers do.
    const result = yield* Effect.tryPromise({
      try: () =>
        evaluate({
          client,
          suite,
          file,
          directory: directory(),
          trusted: project !== undefined,
          project,
          models,
          concurrency: Option.getOrUndefined(input.concurrency),
          permissions: input.auto ? "auto" : "reject",
          resume,
          log: (line) => process.stderr.write(`${progress(line)}${EOL}`),
        }),
      catch: (cause) => cause,
    }).pipe(Effect.catch(stopAtShare(input.format)))
    if (!result.scores) {
      process.exitCode = 1
      return yield* Effect.fail(new Error(`Eval ${result.id} did not finish: ${plain(result.error ?? result.status)}`))
    }
    const summary = summarize(result.scores)
    // The scores name the tasks of the suite, and a resumed eval takes its models from the run store: text from files.
    if (input.format === "json")
      return process.stdout.write(json({ run: result.id, summary, scores: result.scores }) + EOL)
    const tasks = [...new Set(result.scores.map((score) => score.task))]
    // The task IDs are text from the suite. A resumed eval takes its models, and what the tasks that it reuses spent,
    // from the run store. Both are files in the repository that a clone brings along, and the amounts are read with
    // `Number`, which leaves no text in them.
    const table = [
      ["model", "passed", "rate", "input", "output", "cost", "time"],
      ...summary.map((row) => [
        plain(row.model),
        `${row.passed}/${row.total}`,
        `${Math.round((row.passed / row.total) * 100)}%`,
        String(Number(row.input)),
        String(Number(row.output)),
        `$${Number(row.cost).toFixed(4)}`,
        `${row.seconds}s`,
      ]),
    ]
    const tasksTable = [
      ["task", ...summary.map((row) => plain(row.model))],
      ...tasks.map((task) => [
        plain(task),
        ...summary.map((row) => {
          const score = result.scores?.find((item) => item.model === row.model && item.task === task)
          return score?.passed ? `✓${score.iterations > 1 ? ` (${score.iterations} tries)` : ""}` : "✗"
        }),
      ]),
    ]
    process.stdout.write(
      [format(table), "", format(tasksTable), "", `Details: orb flow show ${result.id}`].join(EOL) + EOL,
    )
  }),
)

function format(rows: string[][]) {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)))
  return rows
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths[column]))
        .join("  ")
        .trimEnd(),
    )
    .join(EOL)
}
