import { Config } from "@orbit/core/config"
import { InstructionDiscovery } from "@orbit/core/instruction-discovery"
import { InstructionNotes } from "@orbit/core/instruction-notes"
import { Location } from "@orbit/core/location"
import { LocationServiceMap } from "@orbit/core/location-service-map"
import { MemoryListing } from "@orbit/core/memory/listing"
import { Plugin } from "@orbit/core/plugin"
import { ProjectTrust } from "@orbit/core/project-trust"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { InvalidRequestError, ServiceUnavailableError } from "@orbit/protocol/errors"
import { AbsolutePath } from "@orbit/schema/schema"
import { FSUtil } from "@orbit/util/fs-util"
import { Cause, Context, Effect } from "effect"
import { HttpServerRequest } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Api } from "../api"
import { requestRef } from "../location"
import { requireTrusted } from "./trust-error"

export const LocationHandler = HttpApiBuilder.group(Api, "server.location", (handlers) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    const workspaces = yield* WorkspaceTrust.Service
    const fs = yield* FSUtil.Service
    // The folder a trust question or grant names. One that is not a folder on the disk, such as a session's folder that
    // was removed, has no files to decide it by, and is refused, as opening a Location there fails (class 7).
    const folderRef = Effect.fnUntraced(function* () {
      const ref = yield* requestRef(fs, yield* HttpServerRequest.HttpServerRequest)
      if (!(yield* fs.isDir(ref.directory)))
        return yield* new InvalidRequestError({
          message: "Invalid location.directory: not a folder",
          field: "location.directory",
        })
      return ref
    })
    // Whether each Location the server has started is trusted, asked before a grant or a revoke changes the store. One that
    // is still starting reads the store as it starts, and is not waited for: its start can be waiting on a read that the
    // caller holds.
    const held = Effect.fnUntraced(function* () {
      return yield* Effect.forEach(
        locations.started?.() ?? [],
        (ref) =>
          locations.contextEffect(ref).pipe(
            Effect.flatMap((services) => Context.get(services, ProjectTrust.Service).trusted()),
            Effect.map((trusted) => ({ ref, trusted })),
            Effect.scoped,
          ),
        { concurrency: "unbounded" },
      )
    })
    // Brings the Locations the server had started before a grant or a revoke up to it before the answer, so a client that lists
    // or acts right after it sees each folder as it now stands (class 3). One whose own decision moved reads its config
    // again and waits for the plugins available locally, which give the folder's providers, agents and commands; a
    // package that still has to be installed applies later and does not hold the answer. Every one reads its instruction
    // files again, since an import in one folder waits for another folder's trust: the next request carries an import
    // the grant opened.
    const settle = (before: ReadonlyArray<{ readonly ref: Location.Ref; readonly trusted: boolean }>) =>
      Effect.forEach(
        before,
        (item) =>
          locations.contextEffect(item.ref).pipe(
            Effect.flatMap((services) =>
              Effect.gen(function* () {
                if ((yield* Context.get(services, ProjectTrust.Service).trusted()) !== item.trusted) {
                  yield* Context.get(services, Config.Service).reload?.() ?? Effect.void
                  yield* Context.get(services, Plugin.Service).refresh()
                }
                yield* Context.get(services, InstructionDiscovery.Service).rescan()
              }),
            ),
            Effect.scoped,
          ),
        { discard: true, concurrency: "unbounded" },
      )
    return handlers
      .handle(
        "location.get",
        Effect.fn(function* () {
          const location = yield* Location.Service
          return new Location.Info({
            directory: location.directory,
            project: location.project,
          })
        }),
      )
      .handle("location.reload", () =>
        LocationServiceMap.reload().pipe(
          Effect.provideService(LocationServiceMap.Service, locations),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.fail(new ServiceUnavailableError({ message: Cause.pretty(cause), service: "location" })),
          ),
        ),
      )
      .handle(
        "instruction.note.targets",
        Effect.fn(function* () {
          const notes = yield* InstructionNotes.Service
          return { data: yield* notes.targets() }
        }),
      )
      .handle(
        "instruction.note.add",
        Effect.fn(function* (ctx) {
          // A note changes an instruction file, and a folder nobody trusted stays as it is (class 12).
          yield* requireTrusted()
          const notes = yield* InstructionNotes.Service
          return {
            data: yield* notes.add(ctx.payload).pipe(
              Effect.catchTags({
                "InstructionNotes.TargetError": (error) =>
                  Effect.fail(new InvalidRequestError({ message: error.message, kind: error.reason, field: "scope" })),
                "InstructionNotes.WriteError": (error) =>
                  Effect.fail(new ServiceUnavailableError({ message: error.message, service: "instructions" })),
              }),
            ),
          }
        }),
      )
      .handle(
        "memory.list",
        Effect.fn(function* () {
          // The listing reads the folder's instruction files and agents, so a folder nobody trusted is refused first (class 1).
          yield* requireTrusted()
          const memory = yield* MemoryListing.Service
          return { data: yield* memory.list() }
        }),
      )
      .handle(
        "memory.ensure",
        Effect.fn(function* (ctx) {
          // Making a file or folder changes the folder, and a folder nobody trusted stays as it is (class 12).
          yield* requireTrusted()
          const memory = yield* MemoryListing.Service
          return {
            data: yield* memory.ensure(ctx.payload.target).pipe(
              Effect.catchTags({
                "MemoryListing.TargetError": (error) =>
                  Effect.fail(new InvalidRequestError({ message: error.message, kind: error.reason, field: "target" })),
                "MemoryListing.WriteError": (error) =>
                  Effect.fail(new ServiceUnavailableError({ message: error.message, service: "memory" })),
              }),
            ),
          }
        }),
      )
      // A trust question opens no Location. Opening one resolves the folder's project, which adds the folder to the
      // projects the Open dialog lists and starts git in it once it is trusted, and a folder enters that list only when a
      // client opens it. So the folder is decided from its files alone (`ProjectTrust.decidedBy`), as the Location's
      // own decision would be, and the question leaves nothing behind (class 3).
      .handle(
        "location.trust.get",
        Effect.fn(function* () {
          const ref = yield* folderRef()
          return { ...(yield* workspaces.status(yield* ProjectTrust.decidedBy(fs, ref.directory))), withheld: [] }
        }),
      )
      .handle(
        "location.trust.update",
        Effect.fn(function* (ctx) {
          const ref = yield* folderRef()
          const before = yield* held()
          // Only the grant is recorded, for the folder the question names (`decidedBy`); a Location open there is brought
          // up to it with every other one. The API does not know which client asked, so a grant says only that it came
          // through here.
          const folder = yield* ProjectTrust.decidedBy(fs, ref.directory)
          const state = ctx.payload.trust
            ? yield* workspaces.grant(folder, { persist: ctx.payload.persist ?? true, via: "api" })
            : yield* workspaces.revoke(folder)
          yield* settle(before)
          return { ...state, withheld: [] }
        }),
      )
      .handle("trust.list", () => workspaces.list())
      .handle(
        "trust.revoke",
        Effect.fn(function* (ctx) {
          // A grant is matched by name, and the server's own folder or drive is no base for a name that is not fully
          // absolute, so such a name is refused before any grant is matched (class 3).
          if (!FSUtil.fullyAbsolute(ctx.payload.directory))
            return yield* new InvalidRequestError({
              message: "directory must be an absolute path",
              field: "directory",
            })
          // The grant is named here by folder, not by Location, so which held Locations it covered shows only by their
          // answer before and after it.
          const before = yield* held()
          const ended = yield* workspaces.forget(ctx.payload.directory)
          if (ended.length > 0) yield* settle(before)
          return ended.map((item) => AbsolutePath.make(item))
        }),
      )
  }),
)
